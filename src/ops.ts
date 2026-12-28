/**
 * The actions behind both the CLI and the browser view: they check, act and return what happened;
 * the caller confirms with the user and reports.
 */

import { statSync } from "node:fs";
import { rename } from "node:fs/promises";

import { withGuest } from "./build.ts";
import { daemon, ensureDaemon, quiesce, reloadDaemon } from "./client.ts";
import { ensureBackend, instanceUsing, pgQuery, portTaken, runningInstances } from "./guest.ts";
import { requireSpace } from "./health.ts";
import {
  type JournalEvent,
  allJournals,
  dropJournal,
  everServed,
  findMark,
  imageAt,
  marks,
  previousImage,
  readJournal,
  recentlyServed,
  record,
  stretches,
} from "./journal.ts";
import { history, restore } from "./pitr.ts";
import { prune, snapshots } from "./snapshots.ts";
import {
  type Backend,
  type Db,
  type ImageMeta,
  IMAGE_REF,
  checkNewName,
  clearHistory,
  copyImage,
  freeInternalPort,
  hasImage,
  imageNames,
  imagePath,
  readMeta,
  readRegistry,
  removeImage,
  requireDb,
  requireImage,
  updateRegistry,
  writeMeta,
} from "./store.ts";
import { fail, localTime, parseDuration, stamp } from "./util.ts";

const now = () => new Date().toISOString();

/** The databases in `project` serving `image` right now. */
const servers = (project: string, image: string) => Object.values(readRegistry()).filter((d) => d.project === project && d.image === image);

/**
 * What a name in a command means: a database of this project, so the image it serves now, else an
 * image. The database wins when both have the name (`pgtr new` gives them the same one, and they part
 * at the first switch); `image:<name>` always means the image.
 */
export const imageOf = (project: string, name: string): { image: string; db: Db | null } => {
  if (name.startsWith(IMAGE_REF)) {
    const image = name.slice(IMAGE_REF.length);
    requireImage(project, image);
    return { image, db: null };
  }
  const db = readRegistry()[name];
  if (db && db.project === project) {
    requireImage(project, db.image);
    return { image: db.image, db };
  }
  requireImage(project, name);
  return { image: name, db: null };
};

export const urlOf = (db: Db) => {
  const meta = readMeta(db.project, db.image);
  return `postgresql://${meta.user}@127.0.0.1:${db.port}/${meta.db}`;
};

/** Bytes the file takes on disk (sparse files and clones count their allocated blocks). */
export const allocated = (path: string) => {
  try {
    return statSync(path).blocks * 512;
  } catch {
    return 0;
  }
};

export type ImageRow = ImageMeta & {
  name: string;
  /** The parent when it still exists — what the tree hangs it under. */
  treeParent: string | null;
  bytes: number;
  snapshots: number;
  dbs: string[];
  running: boolean;
  parentRebuilt: boolean;
  /** Some database of this project served it at some point (the journal says). */
  everServed: boolean;
};

export const listImages = async (project: string): Promise<ImageRow[]> => {
  const names = imageNames(project);
  const metas = new Map(names.map((n) => [n, readMeta(project, n)]));
  const registry = Object.values(readRegistry()).filter((d) => d.project === project);
  const running = new Set((await runningInstances()).filter((i) => i.project === project).map((i) => i.image));
  const ever = everServed(new Map([...allJournals()].filter(([db]) => registry.some((d) => d.name === db))));
  return names.map((name) => {
    const meta = metas.get(name)!;
    const treeParent = meta.parent && metas.has(meta.parent) ? meta.parent : null;
    return {
      ...meta,
      name,
      treeParent,
      bytes: allocated(imagePath(project, name)),
      snapshots: snapshots(project, name).length,
      dbs: registry.filter((d) => d.image === name).map((d) => d.name),
      running: running.has(name),
      parentRebuilt: !!(treeParent && meta.parentBuilt && meta.parentBuilt !== metas.get(treeParent)?.createdAt),
      everServed: ever.has(name) || registry.some((d) => d.image === name),
    };
  });
};

export const branchImage = async (project: string, fromName: string, name: string) => {
  checkNewName("image", name);
  if (hasImage(project, name)) fail(`image '${name}' already exists`);
  const { image } = imageOf(project, fromName);
  requireSpace("a branch");
  await quiesce(project, [image], () => copyImage(project, image, name, "branch"));
  for (const d of servers(project, image)) await record(d.name, { at: now(), kind: "branch", image: name, from: image });
  return { image: name, from: image };
};

/** What a reset would do; it fails when there's nothing to reset from. */
export const resetPlan = (project: string, target: string, from?: string) => {
  const { image, db } = imageOf(project, target);
  const meta = readMeta(project, image);
  const parent = from ?? meta.parent ?? fail(`'${image}' has no parent to reset from — pass --from <image>`);
  if (!hasImage(project, parent)) fail(`'${image}' was made from '${parent}', which no longer exists — pass --from <image>`);
  return { image, db, parent, pinned: meta.pinned ?? false, losesHistory: !!db?.pitr };
};

/** The copy is made beside the image and swapped in only once it exists, so a failed copy changes nothing. */
export const resetImage = async (project: string, plan: ReturnType<typeof resetPlan>) => {
  requireSpace("a reset");
  const tmp = `${plan.image}.building`;
  await removeImage(project, tmp);
  await quiesce(project, [plan.image, plan.parent], async () => {
    try {
      await copyImage(project, plan.parent, tmp, "reset", { pinned: plan.pinned });
      const meta = readMeta(project, tmp);
      await removeImage(project, plan.image);
      await rename(imagePath(project, tmp), imagePath(project, plan.image));
      await writeMeta(project, plan.image, meta);
    } finally {
      await removeImage(project, tmp);
    }
  });
  for (const d of servers(project, plan.image)) await record(d.name, { at: now(), kind: "reset", image: plan.image, parent: plan.parent });
};

export const deletePlan = (project: string, name: string) => {
  requireImage(project, name);
  const users = Object.values(readRegistry()).filter((d) => d.project === project && d.image === name);
  if (users.length) fail(`'${name}' is behind ${users.map((d) => d.name).join(", ")} — serve another image there first`);
  return { image: name, children: imageNames(project).filter((n) => readMeta(project, n).parent === name) };
};

export const deleteImage = async (project: string, name: string) => {
  deletePlan(project, name);
  await quiesce(project, [name], () => removeImage(project, name));
};

export const setPinned = async (project: string, name: string, pinned: boolean) => {
  requireImage(project, name);
  await writeMeta(project, name, { ...readMeta(project, name), pinned });
};

/** `why` goes in the journal when the image changes: checkout, restore, back, … */
export const setDb = async (name: string, change: Partial<Db>, why = "checkout") => {
  const before = readRegistry()[name] ?? fail(`no database '${name}'`);
  if (change.port !== undefined) checkPort(change.port);
  if (change.image !== undefined) requireImage(before.project, change.image);
  if (change.backend) await ensureBackend(change.backend);
  // History kept while time travel was off has a gap no restore could cross, so it starts again.
  if (change.pitr === true && !before.pitr)
    await quiesce(before.project, [change.image ?? before.image], () => clearHistory(before.project, change.image ?? before.image));
  const [db, after] = await updateRegistry((dbs) => {
    const current = dbs[name] ?? fail(`no database '${name}'`);
    if (change.port !== undefined) {
      const other = Object.values(dbs).find((d) => d.port === change.port && d.name !== name);
      if (other) fail(`:${change.port} is already ${other.name}'s port`);
    }
    dbs[name] = { ...current, ...change };
    return [current, dbs[name]] as const;
  });
  if (change.image !== undefined && change.image !== db.image) await record(name, { at: now(), kind: "serve", image: change.image, prev: db.image, why });
  await reloadDaemon();
  return after;
};

/** A port the daemon can listen on: macOS keeps those below 1024 on 127.0.0.1 for root. */
export const checkPort = (port: number) =>
  Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : fail("--port takes a port number from 1024 to 65535");

/** Fails when a database or anything else on the Mac has the port, or the daemon couldn't listen on it. */
export const requireFreePort = async (port: number, dbs = readRegistry()) => {
  checkPort(port);
  const other = Object.values(dbs).find((d) => d.port === port);
  if (other) fail(`:${port} is already ${other.name}'s port`);
  if (await portTaken(port)) fail(`something else listens on :${port} — pick another port (lsof -nP -iTCP:${port} -sTCP:LISTEN shows what)`);
};

export type NewDb = {
  name: string;
  project: string;
  port: number;
  image: string;
  cpus?: number;
  mem?: number;
  pgOptions?: string;
  backend?: Backend;
  pitr: boolean;
};

/** Registers a database (port checked under the registry lock), starts its journal and tells the daemon. */
export const addDb = async (o: NewDb) => {
  checkNewName("database", o.name);
  requireImage(o.project, o.image);
  if (o.backend) await ensureBackend(o.backend);
  await updateRegistry(async (dbs) => {
    if (dbs[o.name]) fail(`database '${o.name}' already exists — pgtr db set to change it`);
    await requireFreePort(o.port, dbs);
    dbs[o.name] = { ...o, internal: await freeInternalPort(dbs, portTaken) };
  });
  // A name used before starts a fresh journal: the old one described another database.
  await dropJournal(o.name);
  await record(o.name, { at: now(), kind: "serve", image: o.image, prev: null, why: "add" });
  await ensureDaemon();
  await daemon("/reload");
  return requireDb(o.name);
};

/** Serves the image the database served before the current one. */
export const serveBack = async (name: string) => {
  const db = requireDb(name);
  const prev = previousImage(readJournal(name)) ?? fail(`${name} hasn't served another image — nothing to go back to`);
  if (!hasImage(db.project, prev)) fail(`${name} served '${prev}' before, but that image has been deleted`);
  await setDb(name, { image: prev }, "back");
  return { db: name, image: prev, was: db.image };
};

/**
 * The newest snapshot, if the image is still exactly that. Any start clears `baselineRedo` and only a
 * clean time-travel stop sets it, so after a crash or a reboot this is null: the image holds commits
 * the snapshot doesn't.
 */
const currentSnapshot = (project: string, image: string) => {
  const newest = snapshots(project, image).at(-1);
  return newest?.redo && newest.redo === readMeta(project, image).baselineRedo ? newest : null;
};

/**
 * Marks a moment. A running database gets a Postgres restore point (restoring to it is exact). A
 * cleanly stopped one's state is its newest snapshot, so the mark points at that; one that didn't stop
 * cleanly is started, so the mark covers what it committed since.
 */
export const mark = async (name: string, label: string) => {
  const db = requireDb(name);
  if (!db.pitr) fail(`${name} has no time travel — pgtr db set ${name} --pitr`);
  if (!label.trim()) fail("a mark needs a label");
  let live = await instanceUsing(db.project, db.image);
  const snap = live ? null : currentSnapshot(db.project, db.image);
  if (!live && !snap) {
    if (!snapshots(db.project, db.image).length) fail(`${name} has no history yet — it gets one at its first start`);
    await ensureDaemon();
    await daemon(`/warm?id=${name}`);
    live = await instanceUsing(db.project, db.image);
  }
  let event: Extract<JournalEvent, { kind: "mark" }>;
  if (live?.pitr) {
    const point = `pgtr-${stamp(new Date())}-${Math.random().toString(36).slice(2, 6)}`;
    const [row] = await pgQuery<{ lsn: string }>(live.port, live.user, "postgres", `select pg_create_restore_point('${point}')::text as lsn`);
    event = { at: now(), kind: "mark", label: label.trim(), image: db.image, point, lsn: row?.lsn };
  } else {
    if (!snap) return fail(`${name} isn't running with time travel, so it can't be marked — pgtr up ${name}, then try again`);
    event = { at: now(), kind: "mark", label: label.trim(), image: db.image, point: null, snapshot: snap.name };
  }
  await record(name, event);
  return event;
};

/** A database's history across every image it served, with its marks and events. */
export const dbHistory = async (name: string) => {
  const db = requireDb(name);
  const events = readJournal(name);
  const list = stretches(events, db.image);
  const parts = [];
  for (const st of list) {
    const exists = hasImage(db.project, st.image);
    parts.push({ ...st, exists, history: exists ? await history(db.project, st.image) : null });
  }
  return {
    db,
    stretches: parts,
    marks: marks(events),
    events: events.filter((e) => e.kind !== "mark"),
    previous: previousImage(events),
    recent: recentlyServed(events, db.image).filter((r) => hasImage(db.project, r.image)),
  };
};

/** A restored image nobody served within this long is a gc candidate (PGTR_RESTORE_UNUSED). */
const restoreUnusedMs = () => parseDuration(process.env.PGTR_RESTORE_UNUSED ?? "1d");

export type GcCandidate = { name: string; reason: string; lastUsedAt: string | null; createdAt: string; bytes: number };

/**
 * Candidates for deletion: images nobody has used for `older`, and restored images never served
 * once they're a day old. Kept: base images (no parent), pinned ones, any a database serves or a
 * guest has open, and any a kept image would reset from.
 */
export const gcPlan = async (project: string, older: string): Promise<GcCandidate[]> => {
  const limit = parseDuration(older);
  const running = new Set((await runningInstances()).filter((i) => i.project === project).map((i) => i.image));
  const served = new Set(
    Object.values(readRegistry())
      .filter((d) => d.project === project)
      .map((d) => d.image),
  );
  const projectDbs = new Set(
    Object.values(readRegistry())
      .filter((d) => d.project === project)
      .map((d) => d.name),
  );
  const ever = everServed(new Map([...allJournals()].filter(([db]) => projectDbs.has(db))));
  const names = imageNames(project);
  const reasons = new Map<string, string>();
  for (const n of names) {
    const meta = readMeta(project, n);
    if (!meta.parent || meta.pinned || running.has(n) || served.has(n)) continue;
    const age = Date.now() - Date.parse(meta.createdAt);
    if (meta.via === "restore" && !ever.has(n) && age > restoreUnusedMs()) reasons.set(n, "restored, never served");
    else if (Date.now() - Date.parse(meta.lastUsedAt ?? meta.createdAt) > limit) reasons.set(n, `unused for more than ${older}`);
  }
  return keepParents(project, names, [...reasons.keys()]).map((name) => {
    const meta = readMeta(project, name);
    return { name, reason: reasons.get(name)!, lastUsedAt: meta.lastUsedAt ?? null, createdAt: meta.createdAt, bytes: allocated(imagePath(project, name)) };
  });
};

/** Drops candidates that a kept image would reset from, until nothing changes. */
const keepParents = (project: string, names: string[], stale: string[]) => {
  for (let changed = true; changed; ) {
    const parents = new Set(names.filter((n) => !stale.includes(n)).map((n) => readMeta(project, n).parent));
    const before = stale.length;
    stale = stale.filter((n) => !parents.has(n));
    changed = stale.length !== before;
  }
  return stale;
};

/** A database's restores nobody ever served, whatever their age: what its Clean up button offers. */
export const unservedRestores = async (name: string): Promise<GcCandidate[]> => {
  const db = requireDb(name);
  const sources = new Set(stretches(readJournal(name), db.image).map((s) => s.image));
  const ever = everServed(allJournals());
  const running = new Set((await runningInstances()).filter((i) => i.project === db.project).map((i) => i.image));
  const names = imageNames(db.project);
  const stale = names.filter((n) => {
    const meta = readMeta(db.project, n);
    return (
      meta.via === "restore" && !!meta.parent && sources.has(meta.parent) && !ever.has(n) && !meta.pinned && !running.has(n) && !servers(db.project, n).length
    );
  });
  return keepParents(db.project, names, stale).map((n) => {
    const meta = readMeta(db.project, n);
    return {
      name: n,
      reason: "restored, never served",
      lastUsedAt: meta.lastUsedAt ?? null,
      createdAt: meta.createdAt,
      bytes: allocated(imagePath(db.project, n)),
    };
  });
};

/** Prunes every image's time-travel history past retention; with `remove`, deletes these images too. */
export const gcRun = async (project: string, remove: string[]) => {
  let pruned = 0;
  for (const n of imageNames(project)) pruned += (await prune(project, n)).length;
  for (const n of remove) await removeImage(project, n);
  return { pruned, deleted: remove };
};

/**
 * A restore into a new image, named after the source and the moment unless `as` is given. For a
 * database, the moment picks the image it served then; `mark` restores to a mark exactly.
 */
export const restoreTo = async (project: string, sourceName: string, target: Date | null, as?: string, markQuery?: string) => {
  const { db, image, point, snapshot, when } = restoreSource(project, sourceName, target, markQuery);
  const name = checkNewName("image", as ?? `${image}-at-${stamp(when)}`);
  if (hasImage(project, name)) fail(`image '${name}' already exists — pick another name`);
  requireSpace("a restore");
  const result = await restore({ project, source: image, target: markQuery ? null : target, as: name, point, snapshot });
  const dbOrServer = db ?? servers(project, image)[0] ?? null;
  if (dbOrServer)
    await record(dbOrServer.name, { at: now(), kind: "restore", image: name, from: image, to: when.toISOString(), ...(markQuery ? { mark: markQuery } : {}) });
  return { image: name, source: image, db: dbOrServer, newest: result.newest, when: localTime(when) };
};

/** What a restore to a moment or a mark starts from: the image served then, and the exact point. */
export const restoreSource = (project: string, sourceName: string, target: Date | null, markQuery?: string) => {
  const reg = readRegistry()[sourceName];
  const db = reg && reg.project === project ? reg : null;
  if (target && target.getTime() > Date.now()) fail("that's in the future");
  let image: string;
  let point: { name: string; at: Date } | undefined;
  let snapshot: string | undefined;
  let when = target ?? new Date();
  if (markQuery) {
    if (!db) fail("restoring to a mark needs a database — marks belong to databases");
    const found = findMark(readJournal(db.name), markQuery) ?? fail(`${db.name} has no mark '${markQuery}' — pgtr history ${db.name} lists them`);
    if ("ambiguous" in found) return fail(`'${markQuery}' matches several marks: ${found.ambiguous.join(", ")}`);
    image = found.image;
    when = new Date(found.at);
    if (found.point) point = { name: found.point, at: when };
    else snapshot = found.snapshot;
  } else if (db) {
    image = target ? imageAt(stretches(readJournal(db.name), db.image), target) : db.image;
  } else image = imageOf(project, sourceName).image;
  if (!hasImage(project, image)) fail(`${db?.name ?? sourceName} served '${image}' then, but that image has been deleted`);
  return { db, image, point, snapshot, when };
};

/**
 * Rebuilds the indexes of the databases whose sort order changed (after an OS layer with a newer
 * glibc) and records the new collation version, so Postgres and doctor stop warning. A served image
 * goes through its database (woken if asleep); another one through a throwaway guest.
 */
export const reindex = async (project: string, name: string): Promise<{ image: string; databases: string[] }> => {
  const { image } = imageOf(project, name);
  const meta = readMeta(project, image);
  const work = async (port: number) => {
    const q = <T>(db: string, sql: string) => pgQuery<T>(port, meta.user, db, sql, 60);
    const drifted = (
      await q<{ d: string }>(
        "postgres",
        "select datname as d from pg_database where datallowconn and datcollversion is distinct from pg_database_collation_actual_version(oid) order by 1",
      )
    ).map((r) => r.d);
    for (const db of drifted) {
      await q(db, `reindex database ${quoteIdent(db)}`);
      await q("postgres", `alter database ${quoteIdent(db)} refresh collation version`);
    }
    const { collationDrift: _old, ...rest } = readMeta(project, image);
    await writeMeta(project, image, rest);
    return drifted;
  };
  const server = servers(project, image)[0];
  if (server) {
    await ensureDaemon();
    await daemon(`/warm?id=${server.name}`);
    return { image, databases: await work(server.port) };
  }
  let databases: string[] = [];
  await quiesce(project, [image], async () => {
    databases = await withGuest(project, image, `reindex-${process.pid}`, (_url, port) => work(port));
  });
  return { image, databases };
};

const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;
