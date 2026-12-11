/**
 * `pgtr diff`: what changed between two databases, images or moments — the schema (pg_dump), the
 * row count of every table, and for named tables (--rows) the rows themselves, matched by primary
 * key. The older side is "a", the newer "b"; nothing is changed on either side.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import postgres from "postgres";

import { withGuest } from "./build.ts";
import { daemon, ensureDaemon, quiesce } from "./client.ts";
import { type ExecResult, guestExec } from "./guest.ts";
import { requireSpace } from "./health.ts";
import { imageOf, restoreSource, urlOf } from "./ops.ts";
import { restore } from "./pitr.ts";
import { readMeta, readRegistry, removeImage } from "./store.ts";
import { fail, localTime, log, onInterrupt, shellQuote } from "./util.ts";

/** One side: a database or image now, or a database (or image) at a moment or a mark. */
export type SideSpec = { name: string; to?: Date; mark?: string };
/** `exec` runs a script inside the guest serving this side, where pg_dump matches its Postgres. */
type Side = { label: string; url: string; exec: (script: string) => Promise<ExecResult>; user: string; db: string };

let guests = 0;

/** Gives `fn` a connection to the side; a moment is restored into a temporary image, deleted after. */
export const withSide = async <T>(project: string, spec: SideSpec, fn: (side: Side) => Promise<T>): Promise<T> => {
  const id = `diff-${process.pid}-${++guests}`;
  if (spec.to || spec.mark) {
    const src = restoreSource(project, spec.name, spec.to ?? null, spec.mark);
    const label = `${spec.name} at ${spec.mark ? `mark '${spec.mark}'` : localTime(src.when)}`;
    requireSpace("a restore");
    const unregister = onInterrupt(() => removeImage(project, id));
    try {
      await restore({ project, source: src.image, target: spec.mark ? null : (spec.to ?? null), as: id, point: src.point, snapshot: src.snapshot });
      const meta = readMeta(project, id);
      return await withGuest(project, id, id, (url, _port, exec) => fn({ label, url, exec, user: meta.user, db: meta.db }));
    } finally {
      await removeImage(project, id);
      unregister();
    }
  }
  // A served image is read through its database (woken if asleep), so nothing gets paused.
  const { image, db } = imageOf(project, spec.name);
  const server = db ?? Object.values(readRegistry()).find((d) => d.project === project && d.image === image);
  const meta = readMeta(project, image);
  if (server) {
    await ensureDaemon();
    await daemon(`/warm?id=${server.name}`);
    const exec = (script: string) => guestExec(server.name, script);
    return fn({
      label: server.name === spec.name ? spec.name : `${spec.name} (served by ${server.name})`,
      url: urlOf(server),
      exec,
      user: meta.user,
      db: meta.db,
    });
  }
  let result: T | undefined;
  await quiesce(project, [image], async () => {
    result = await withGuest(project, image, id, (url, _port, exec) => fn({ label: spec.name, url, exec, user: meta.user, db: meta.db }));
  });
  return result as T;
};

const connect = (url: string) => postgres(url, { max: 1, connect_timeout: 60, idle_timeout: 5, onnotice: () => {} });

// --- Schema -----------------------------------------------------------------------

/** pg_dump --schema-only, run inside the side's guest. */
export const dumpSchema = async (side: Side): Promise<string> => {
  const result = await side.exec(`pg_dump --schema-only --no-owner --no-privileges -h 127.0.0.1 -U ${shellQuote(side.user)} -d ${shellQuote(side.db)}`);
  if (result.code !== 0) fail(`pg_dump failed: ${result.err.trim()}`);
  return result.out;
};

/** pg_dump output without what differs on every run or carries no meaning: comments, SETs, \restrict keys. */
export const normalizeSchema = (sql: string): string =>
  `${sql
    .split("\n")
    .filter((line) => !line.startsWith("--") && !/^\\(un)?restrict /.test(line) && !/^SET /.test(line) && !/^SELECT pg_catalog\.set_config\(/.test(line))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()}\n`;

/** A unified diff of two texts ("" when equal). */
export const unifiedDiff = (a: string, b: string, labelA: string, labelB: string): string => {
  if (a === b) return "";
  const dir = mkdtempSync(join(tmpdir(), "pgtr-diff-"));
  try {
    writeFileSync(join(dir, "a"), a);
    writeFileSync(join(dir, "b"), b);
    const out = spawnSync("diff", ["-u", "--label", labelA, "--label", labelB, join(dir, "a"), join(dir, "b")], { encoding: "utf8", maxBuffer: 512 << 20 });
    if (out.status !== 0 && out.status !== 1) fail(`diff failed: ${out.stderr}`);
    return out.stdout;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const colorize = (diff: string) =>
  diff
    .split("\n")
    .map((l) =>
      l.startsWith("+++") || l.startsWith("---")
        ? `\x1b[1m${l}\x1b[0m`
        : l.startsWith("+")
          ? `\x1b[32m${l}\x1b[0m`
          : l.startsWith("-")
            ? `\x1b[31m${l}\x1b[0m`
            : l.startsWith("@@")
              ? `\x1b[36m${l}\x1b[0m`
              : l,
    )
    .join("\n");

// --- Row counts -------------------------------------------------------------------------

const ident = (name: string) => `"${name.replace(/"/g, '""')}"`;

/** Ordinary tables (leaf partitions included, their parents not, so nothing counts twice). */
const tablesOf = async (sql: postgres.Sql): Promise<string[]> =>
  (
    await sql<{ t: string }[]>`
      select n.nspname || '.' || c.relname as t from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where c.relkind = 'r' and n.nspname <> 'information_schema' and n.nspname !~ '^pg_' order by 1`
  ).map((r) => r.t);

const qualified = (table: string) => {
  const dot = table.indexOf(".");
  return `${ident(table.slice(0, dot))}.${ident(table.slice(dot + 1))}`;
};

export const countRows = async (url: string): Promise<Map<string, number>> => {
  const sql = connect(url);
  try {
    const counts = new Map<string, number>();
    for (const t of await tablesOf(sql)) counts.set(t, Number((await sql.unsafe(`select count(*) as n from ${qualified(t)}`))[0]!.n));
    return counts;
  } finally {
    await sql.end({ timeout: 1 });
  }
};

export type CountChange = { table: string; a: number | null; b: number | null };

/** Tables whose count differs, or that only one side has; and how many are the same. */
export const compareCounts = (a: Map<string, number>, b: Map<string, number>) => {
  const changed: CountChange[] = [];
  let same = 0;
  for (const table of [...new Set([...a.keys(), ...b.keys()])].sort()) {
    const x = a.get(table) ?? null;
    const y = b.get(table) ?? null;
    if (x === y) same++;
    else changed.push({ table, a: x, b: y });
  }
  return { changed, same };
};

const n = (v: number) => v.toLocaleString("en-US");

export const formatCounts = ({ changed, same }: ReturnType<typeof compareCounts>): string => {
  const width = Math.max(0, ...changed.map((c) => c.table.length));
  const lines = changed.map(({ table, a, b }) => {
    const what = a === null ? `only in b (${n(b!)} rows)` : b === null ? `only in a (${n(a)} rows)` : `${n(a)} → ${n(b)}   ${b > a ? "+" : ""}${n(b - a)}`;
    return `  ${table.padEnd(width)}  ${what}`;
  });
  const tail = `${changed.length ? `${changed.length} table(s) changed, ` : "every table has the same count: "}${same} the same — a count doesn't see updates; --rows <table> compares the rows`;
  return [...lines, `  ${tail}`].join("\n");
};

// --- Rows -------------------------------------------------------------------------------

/** "orders" or "public.orders" → the one table it names among `tables`. */
export const resolveTable = (tables: string[], name: string): string => {
  if (tables.includes(name)) return name;
  const matches = tables.filter((t) => t.slice(t.indexOf(".") + 1) === name);
  if (matches.length === 1) return matches[0]!;
  return fail(matches.length ? `'${name}' is in several schemas: ${matches.join(", ")} — name one` : `no table '${name}'`);
};

const columnsOf = async (sql: postgres.Sql, table: string) =>
  (
    await sql<
      { a: string }[]
    >`select attname as a from pg_attribute where attrelid = ${qualified(table)}::regclass and attnum > 0 and not attisdropped order by attnum`
  ).map((r) => r.a);

const primaryKeyOf = async (sql: postgres.Sql, table: string) =>
  (
    await sql<{ a: string }[]>`
      select a.attname as a from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
      where i.indrelid = ${qualified(table)}::regclass and i.indisprimary order by array_position(i.indkey::int2[], a.attnum)`
  ).map((r) => r.a);

/** key → md5 of the compared columns; without a key, the hashes alone (key = running number). */
const rowHashes = async (sql: postgres.Sql, table: string, key: string[], columns: string[]) => {
  const keyExpr = key.length ? (key.length === 1 ? `${ident(key[0]!)}::text` : `row(${key.map(ident).join(", ")})::text`) : "null";
  const hashes = new Map<string, string>();
  let i = 0;
  const cursor = sql.unsafe(`select ${keyExpr} as k, md5(row(${columns.map(ident).join(", ")})::text) as h from ${qualified(table)}`).cursor(10_000);
  for await (const rows of cursor) for (const r of rows) hashes.set(key.length ? (r.k as string) : String(i++), r.h as string);
  return hashes;
};

export type RowDiff = { added: string[]; removed: string[]; changed: string[]; keyed: boolean };

/** By key: added, removed and changed keys. Without a key, rows are a multiset: a change is one removed and one added. */
export const compareRows = (a: Map<string, string>, b: Map<string, string>, keyed: boolean): RowDiff => {
  if (keyed) {
    const added = [...b.keys()].filter((k) => !a.has(k));
    const removed = [...a.keys()].filter((k) => !b.has(k));
    const changed = [...b.keys()].filter((k) => a.has(k) && a.get(k) !== b.get(k));
    return { added, removed, changed, keyed };
  }
  const left = new Map<string, number>();
  for (const h of a.values()) left.set(h, (left.get(h) ?? 0) + 1);
  const added: string[] = [];
  for (const h of b.values()) {
    const c = left.get(h) ?? 0;
    if (c) left.set(h, c - 1);
    else added.push(h);
  }
  const removed = [...left].flatMap(([h, c]) => Array<string>(c).fill(h));
  return { added, removed, changed: [], keyed };
};

const SHOWN = 10;

export const formatRows = (table: string, d: RowDiff, note: string | null): string => {
  const keys = (list: string[]) => (d.keyed && list.length ? `: ${list.slice(0, SHOWN).join(", ")}${list.length > SHOWN ? ", …" : ""}` : "");
  const lines = [`${table}${note ? ` (${note})` : ""}`];
  if (!d.added.length && !d.removed.length && !d.changed.length) lines.push("  every row is the same");
  else {
    lines.push(`  ${n(d.added.length)} added${keys(d.added)}`);
    lines.push(`  ${n(d.removed.length)} removed${keys(d.removed)}`);
    if (d.keyed) lines.push(`  ${n(d.changed.length)} changed${keys(d.changed)}`);
  }
  return lines.join("\n");
};

const diffTable = async (a: postgres.Sql, b: postgres.Sql, name: string, tablesA: string[], tablesB: string[]) => {
  const table = resolveTable([...new Set([...tablesA, ...tablesB])], name);
  if (!tablesA.includes(table) || !tablesB.includes(table)) return `${table}\n  only in ${tablesA.includes(table) ? "a" : "b"}`;
  const [colsA, colsB, keyA, keyB] = await Promise.all([columnsOf(a, table), columnsOf(b, table), primaryKeyOf(a, table), primaryKeyOf(b, table)]);
  const columns = colsB.filter((c) => colsA.includes(c)).sort();
  const key = keyA.join() === keyB.join() ? keyB : [];
  const notes = [
    columns.length < Math.max(colsA.length, colsB.length) ? `compared on the ${columns.length} column(s) both have` : null,
    key.length ? null : "no common primary key, so a changed row counts as one removed and one added",
  ].filter(Boolean);
  const [ha, hb] = await Promise.all([rowHashes(a, table, key, columns), rowHashes(b, table, key, columns)]);
  return formatRows(table, compareRows(ha, hb, key.length > 0), notes.join("; ") || null);
};

// --- The command -----------------------------------------------------------------------

export const diff = async (project: string, a: SideSpec, b: SideSpec, o: { rows: string[]; schemaOnly: boolean }) => {
  const color = process.stdout.isTTY === true;
  const head = (title: string) => log(color ? `\n\x1b[1m${title}\x1b[0m` : `\n${title}`);
  await withSide(project, a, (sa) =>
    withSide(project, b, async (sb) => {
      log(`a: ${sa.label}\nb: ${sb.label}`);
      const [schemaA, schemaB] = await Promise.all([dumpSchema(sa), dumpSchema(sb)]);
      const schema = unifiedDiff(normalizeSchema(schemaA), normalizeSchema(schemaB), `a: ${sa.label}`, `b: ${sb.label}`);
      head("Schema");
      log(schema ? (color ? colorize(schema.trimEnd()) : schema.trimEnd()) : "  the same");
      if (o.schemaOnly && !o.rows.length) return;
      const [ca, cb] = [connect(sa.url), connect(sb.url)];
      try {
        if (!o.schemaOnly) {
          head("Row counts");
          const [countsA, countsB] = await Promise.all([countRows(sa.url), countRows(sb.url)]);
          log(formatCounts(compareCounts(countsA, countsB)));
        }
        if (o.rows.length) {
          const [tablesA, tablesB] = await Promise.all([tablesOf(ca), tablesOf(cb)]);
          head("Rows");
          for (const name of o.rows) log(await diffTable(ca, cb, name, tablesA, tablesB));
        }
      } finally {
        await Promise.all([ca.end({ timeout: 1 }), cb.end({ timeout: 1 })]);
      }
    }),
  );
};
