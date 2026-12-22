#!/usr/bin/env node
/**
 * Postgres performance in a guest, to compare unkernel versions on the same Mac.
 *
 *   npm run bench                                   # the pinned unkernel
 *   npm run bench -- --unkernel 0.3.0-261130-3ef745b,0.3.0-261207-8a09fc1
 *   npm run bench -- --compare bench/results/a.json bench/results/b.json
 *
 * PGTR_BACKEND=vm runs it on the native VM (vm-tr from ~/.pgtr/vm or PGTR_VM_TR).
 *
 * Each version runs in its own process with its own throwaway store (PGTR_HOME), with the OS layer
 * cloned from ~/.pgtr (or PGTR_TEST_OS); the real store and its daemon are never touched. A run
 * boots a guest, generates the same deterministic data set, then times each workload (one warm-up,
 * then --runs timed runs; the median is reported). Results land in bench/results/ as JSON. Every
 * query's result is hashed, so a version that returns different rows is flagged, not just timed.
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const RESULTS = join(HERE, "results");
const PKG_CACHE = join(HERE, ".cache");
const onVm = process.env.PGTR_BACKEND === "vm";

type Config = { version: string; runs: number; scale: number; cpus: number; mem: number; only: string[] };
type Stat = { median: number; min: number; max: number; samples: number[] };
type Workload = { name: string; unit: "ms" | "tps"; stat?: Stat; hash?: string; note?: string; error?: string };
type Result = { version: string; host: string; node: string; date: string; config: Config; setup: Record<string, number>; workloads: Workload[] };

// --- The data set -------------------------------------------------------------------------------
// hashint4 gives the same "random" values on every run and version, unlike random().

const r = (expr: string, n: number) => `((hashint4(${expr}) & 2147483647) % ${n})`;

const schema = (s: number) => {
  const customers = 20_000 * s;
  const orders = 200_000 * s;
  return {
    customers,
    orders,
    load: [
      `create extension if not exists vector`,
      `create table regions (region_id int primary key, name text)`,
      `insert into regions select i, 'region-' || i from generate_series(1, 12) i`,
      // A category tree: 8 roots, each node with up to 5 children, 400 nodes.
      `create table categories (category_id int primary key, parent_id int, name text)`,
      `insert into categories select i, case when i <= 8 then null else (i - 1) / 5 end, 'cat-' || i from generate_series(1, 400) i`,
      `create table products (product_id int primary key, category_id int not null, name text, price numeric(10,2))`,
      `insert into products select i, 1 + ${r("i", 400)}, 'product-' || i, (1 + ${r("i * 3", 50000)} / 100.0)::numeric(10,2) from generate_series(1, 5000) i`,
      `create table customers (customer_id int primary key, region_id int not null, email text, balance numeric(12,2) default 0, created_at timestamptz)`,
      `insert into customers select i, 1 + ${r("i", 12)}, chr(97 + ${r("i * 7", 26)}) || md5(i::text) || '@example.com', 0, timestamptz '2023-01-01' + make_interval(secs => ${r("i * 11", 63072000)}) from generate_series(1, ${customers}) i`,
      // Items first, priced from products, so orders get their totals as they are inserted (no UPDATE pass).
      `create table order_items (order_id int not null, line int not null, product_id int not null, qty int not null, price numeric(10,2) not null, primary key (order_id, line))`,
      `insert into order_items select o, l, p.product_id, 1 + ${r("o * 7 + l", 6)}, p.price from generate_series(1, ${orders}) o cross join lateral generate_series(1, 1 + ${r("o", 5)}) l join products p on p.product_id = 1 + ${r("o * 5 + l", 5000)}`,
      `create table orders (order_id int primary key, customer_id int not null, ordered_at timestamptz not null, status text not null, total numeric(12,2))`,
      `insert into orders select order_id, 1 + ${r("order_id", customers)}, timestamptz '2024-01-01' + make_interval(secs => ${r("order_id * 13", 63072000)}), (array['new','paid','shipped','delivered','returned'])[1 + ${r("order_id * 17", 5)}], sum(qty * price) from order_items group by order_id`,
      `create table events (id int primary key, doc jsonb not null)`,
      `insert into events select i, jsonb_build_object('order_id', 1 + ${r("i", orders)}, 'channel', (array['web','ios','android','store'])[1 + ${r("i * 3", 4)}], 'status', (array['viewed','carted','bought','returned'])[1 + ${r("i * 5", 4)}], 'tags', jsonb_build_array('t' || ${r("i * 7", 50)}, 't' || ${r("i * 11", 50)})) from generate_series(1, ${orders / 2}) i`,
      `create table items (id int primary key, embedding vector(32) not null)`,
      `insert into items select i, (select array_agg((${r("i * 32 + d", 65536)} / 65536.0)::real order by d) from generate_series(1, 32) d)::vector(32) from generate_series(1, ${customers}) i`,
      `create table history (id bigserial primary key, customer_id int, delta numeric(12,2), at timestamptz default now())`,
    ],
    index: [
      `create index on orders (customer_id)`,
      `create index on orders (ordered_at)`,
      `create index on order_items (product_id)`,
      `create index on customers (region_id)`,
      `create index on events using gin (doc jsonb_path_ops)`,
    ],
  };
};

/** Read-only queries: the hash of their rows must match across versions. */
const QUERIES: Record<string, string> = {
  join_agg: `
    select c.name, date_trunc('month', o.ordered_at) m, sum(oi.qty * oi.price) revenue, count(distinct o.customer_id) buyers
    from order_items oi join orders o using (order_id) join products p using (product_id) join categories c using (category_id)
    where o.ordered_at >= '2025-01-01' and o.status <> 'returned'
    group by 1, 2 order by revenue desc, 1, 2 limit 20`,
  window: `
    select * from (
      select region_id, customer_id, spend,
        rank() over (partition by region_id order by spend desc, customer_id) rnk,
        sum(spend) over (partition by region_id order by spend desc, customer_id rows unbounded preceding) running,
        spend - lag(spend) over (partition by region_id order by spend desc, customer_id) gap
      from (select customer_id, sum(total) spend from orders group by 1) s join customers using (customer_id)
    ) t where rnk <= 10 order by region_id, rnk`,
  recursive_cte: `
    with recursive tree as (
      select category_id, category_id root, 0 depth from categories where parent_id is null
      union all
      select c.category_id, t.root, t.depth + 1 from categories c join tree t on c.parent_id = t.category_id
    )
    select root, max(depth) depth, count(distinct t.category_id) nodes, sum(oi.qty * oi.price) revenue
    from tree t join products p using (category_id) join order_items oi using (product_id)
    group by root order by root`,
  // One correlated subquery per customer (an index lookup each); the region averages are computed once.
  correlated: `
    with region_avg as (select c2.region_id, avg(o.total) * 12 a from orders o join customers c2 using (customer_id) group by 1)
    select c.region_id, count(*) above_avg
    from customers c join region_avg ra using (region_id)
    where (select sum(total) from orders o where o.customer_id = c.customer_id) > ra.a
    group by 1 order by 1`,
  anti_join: `
    select count(*) from customers c
    where not exists (select 1 from orders o where o.customer_id = c.customer_id and o.ordered_at >= '2025-10-01')`,
  big_sort: `select order_id, line, qty * price v from order_items order by v desc, order_id, line offset 100000 limit 10`,
  hash_agg: `
    select count(*), sum(n) from (
      select o.customer_id, oi.product_id, count(*) n from orders o join order_items oi using (order_id) group by 1, 2
    ) t where n > 1`,
  jsonb_gin: `
    select doc->>'channel' channel, count(*), count(distinct doc->>'order_id')
    from events where doc @> '{"status":"returned"}' and doc->'tags' ? 't7'
    group by 1 order by 1`,
  text_regex: `select count(*), min(email), max(email) from customers where email ~ '^[a-f][0-9a-f]*[0-9]{3}[a-f]@'`,
  vector_knn: `select id, round((embedding <-> (select embedding from items where id = 1))::numeric, 6) d from items order by embedding <-> (select embedding from items where id = 1), id limit 10`,
  cpu_math: `select round(sum(sqrt(i::float8) * ln(i::float8))::numeric, 3) from generate_series(1, 1000000) i`,
};

// --- Worker: one version, in its own store ----------------------------------------------------

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2;
};
const statOf = (samples: number[]): Stat => ({ median: median(samples), min: Math.min(...samples), max: Math.max(...samples), samples });
const timed = async <T>(fn: () => Promise<T>): Promise<[number, T]> => {
  const t = performance.now();
  const value = await fn();
  return [performance.now() - t, value];
};

const worker = async (config: Config) => {
  const { default: postgres } = await import("postgres");
  const { createImage } = await import("../src/build.ts");
  const { ensureUnkernel, freePort, startInstance, stopInstance } = await import("../src/guest.ts");
  const project = "bench";
  const id = "bench";
  const setup: Record<string, number> = {};
  const workloads: Workload[] = [];
  const want = (name: string) => !config.only.length || config.only.includes(name);
  const say = (m: string) => process.stderr.write(`  [${config.version}] ${m}\n`);

  await ensureUnkernel();
  say("building an empty image");
  [setup.create_image_ms] = await timed(() => createImage({ project, name: "db", force: false, user: "dev", db: "devdb", quiesce: (_, fn) => fn() }));
  const port = await freePort();
  say(`booting (${config.cpus} CPUs, ${config.mem} MiB)`);
  [setup.boot_ms] = await timed(() => startInstance({ id, project, image: "db", port, quiet: true, cpus: config.cpus, mem: config.mem }));
  // A runaway query fails the run instead of hanging it.
  const sql = postgres({
    host: "127.0.0.1",
    port,
    user: "dev",
    database: "devdb",
    max: 1,
    onnotice: () => {},
    connect_timeout: 30,
    connection: { statement_timeout: 300_000 },
  });
  try {
    const data = schema(config.scale);
    say(`loading (scale ${config.scale}: ${data.customers} customers, ${data.orders} orders)`);
    // The load and index builds get room to aggregate and sort in memory, and no time limit.
    await sql.unsafe("set statement_timeout = 0");
    await sql.unsafe("set work_mem = '256MB'");
    await sql.unsafe("set maintenance_work_mem = '256MB'");
    [setup.load_ms] = await timed(async () => {
      for (const stmt of data.load) await sql.unsafe(stmt);
    });
    [setup.index_ms] = await timed(async () => {
      for (const stmt of data.index) await sql.unsafe(stmt);
    });
    [setup.vacuum_analyze_ms] = await timed(() => sql.unsafe("vacuum analyze"));
    await sql.unsafe("reset all"); // the workloads run with the server's settings, and the time limit
    const [{ bytes }] = (await sql.unsafe("select pg_database_size(current_database())::float8 bytes")) as unknown as [{ bytes: number }];
    setup.db_mib = Math.round(bytes / 2 ** 20);

    for (const [name, query] of Object.entries(QUERIES)) {
      if (!want(name)) continue;
      // A failing or timed-out query is recorded and the run goes on to the next one.
      try {
        const rows = await sql.unsafe(query); // warm-up, and the rows to hash
        const hash = createHash("sha256")
          .update(JSON.stringify([...rows]))
          .digest("hex")
          .slice(0, 12);
        const samples: number[] = [];
        for (let i = 0; i < config.runs; i++) samples.push((await timed(() => sql.unsafe(query)))[0]);
        workloads.push({ name, unit: "ms", stat: statOf(samples), hash });
        say(`${name.padEnd(14)} ${median(samples).toFixed(1)} ms`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        workloads.push({ name, unit: "ms", error: message });
        say(`${name.padEnd(14)} FAILED: ${message}`);
      }
    }

    // Round trips: what the port forward and the guest's network stack add to each query.
    if (want("point_lookups")) {
      const n = 2000;
      const once = async () => {
        for (let i = 1; i <= n; i++) await sql`select email, balance from customers where customer_id = ${1 + ((i * 7919) % data.customers)}`;
      };
      await once();
      const samples: number[] = [];
      for (let i = 0; i < config.runs; i++) samples.push((await timed(once))[0]);
      workloads.push({ name: "point_lookups", unit: "ms", stat: statOf(samples), note: `${n} sequential prepared lookups` });
      say(`point_lookups  ${median(samples).toFixed(1)} ms`);
    }

    // Small write transactions from several clients at once, pgbench-style.
    if (want("oltp_tps")) {
      const clients = 4;
      const seconds = 8;
      const pool = postgres({ host: "127.0.0.1", port, user: "dev", database: "devdb", max: clients, onnotice: () => {} });
      const round = async () => {
        const end = performance.now() + seconds * 1000;
        let done = 0;
        await Promise.all(
          Array.from({ length: clients }, async (_, c) => {
            for (let i = 0; performance.now() < end; i++) {
              const cust = 1 + ((c * 100_003 + i * 7919) % data.customers);
              await pool.begin(async (tx) => {
                await tx`update customers set balance = balance + 1 where customer_id = ${cust}`;
                await tx`insert into history (customer_id, delta) values (${cust}, 1)`;
                await tx`select count(*) from orders where customer_id = ${cust}`;
              });
              done++;
            }
          }),
        );
        return done / seconds;
      };
      try {
        await round();
        const samples: number[] = [];
        for (let i = 0; i < config.runs; i++) samples.push(await round());
        workloads.push({ name: "oltp_tps", unit: "tps", stat: statOf(samples), note: `${clients} clients × ${seconds}s, update+insert+select per txn` });
        say(`oltp_tps       ${median(samples).toFixed(0)} tps`);
      } finally {
        await pool.end({ timeout: 5 });
      }
    }
  } finally {
    await sql.end({ timeout: 5 }).catch(() => {});
    [setup.stop_ms] = await timed(() => stopInstance(id, { snapshot: false, quiet: true, cleanup: true }));
  }
  return { setup, workloads };
};

// --- Orchestrator -----------------------------------------------------------------------------

const runVersion = async (config: Config, osLayer: string): Promise<Result> => {
  const home = mkdtempSync(join(tmpdir(), "pgtr-bench-"));
  try {
    mkdirSync(join(home, "os"), { recursive: true });
    await exec("cp", ["-c", osLayer, join(home, "os", "pg18.ext4")]);
    // npm installs each version once into bench/.cache, shared by later runs.
    const pkg = join(PKG_CACHE, config.version);
    mkdirSync(pkg, { recursive: true });
    symlinkSync(pkg, join(home, "pkg"));
    const vm = join(homedir(), ".pgtr", "vm");
    if (onVm && existsSync(vm)) await exec("cp", ["-Rc", vm, join(home, "vm")]);
    const out = join(home, "result.json");
    const env = {
      ...process.env,
      PGTR_HOME: home,
      PGTR_UNKERNEL_VERSION: config.version,
      PGTR_PROJECT: "",
      BENCH_CONFIG: JSON.stringify(config),
      BENCH_OUT: out,
    };
    await exec(process.execPath, [fileURLToPath(import.meta.url), "--worker"], env);
    const { setup, workloads } = JSON.parse(readFileSync(out, "utf8")) as Pick<Result, "setup" | "workloads">;
    return { version: onVm ? "native-vm" : config.version, host: hostname(), node: process.version, date: new Date().toISOString(), config, setup, workloads };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
};

const exec = (cmd: string, args: string[], env?: NodeJS.ProcessEnv) =>
  new Promise<void>((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "inherit", "inherit"], env: env ?? process.env });
    child.on("error", reject);
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} exited with ${code}`))));
  });

const fmt = (w: Workload | undefined) =>
  !w ? "—" : !w.stat ? "failed" : w.unit === "tps" ? `${w.stat.median.toFixed(0)} tps` : `${w.stat.median.toFixed(1)} ms`;

const report = (results: Result[]) => {
  const names = [...new Set(results.flatMap((r) => r.workloads.map((w) => w.name)))];
  const setupKeys = [...new Set(results.flatMap((r) => Object.keys(r.setup)))];
  const base = results[0]!;
  const cols = results.map((r) => r.version);
  const width = Math.max(16, ...cols.map((c) => c.length + 2));
  const header = `${"".padEnd(18)}${cols.map((c) => c.padStart(width)).join("")}${results.length > 1 ? "     Δ vs first" : ""}`;
  const lines = [header, "-".repeat(header.length)];
  const delta = (a: number, b: number, higherBetter: boolean) => {
    const pct = ((b - a) / a) * 100;
    const better = higherBetter ? pct > 0 : pct < 0;
    return `${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%${Math.abs(pct) >= 5 ? (better ? " faster" : " slower") : ""}`;
  };
  for (const key of setupKeys) {
    const vals = results.map((r) => r.setup[key]);
    const shown = vals.map((v) => (v === undefined ? "—" : key.endsWith("_ms") ? `${v.toFixed(0)} ms` : String(v)).padStart(width)).join("");
    const last = vals.at(-1);
    const d = results.length > 1 && key.endsWith("_ms") && vals[0] && last ? `     ${delta(vals[0], last, false)}` : "";
    lines.push(`${key.padEnd(18)}${shown}${d}`);
  }
  lines.push("");
  const mismatched: string[] = [];
  for (const name of names) {
    const ws = results.map((r) => r.workloads.find((w) => w.name === name));
    const first = ws[0];
    const last = ws.at(-1);
    if (ws.some((w) => w?.hash && first?.hash && w.hash !== first.hash)) mismatched.push(name);
    const d = results.length > 1 && first?.stat && last?.stat ? `     ${delta(first.stat.median, last.stat.median, first.unit === "tps")}` : "";
    lines.push(`${name.padEnd(18)}${ws.map((w) => fmt(w).padStart(width)).join("")}${d}`);
  }
  console.log(
    `\nPostgres in a guest — median of ${base.config.runs} runs, scale ${base.config.scale}, ${base.config.cpus} CPUs, ${base.config.mem} MiB, ${base.host}\n`,
  );
  console.log(lines.join("\n"));
  const settings = (r: Result) => JSON.stringify({ ...r.config, version: "" });
  if (results.some((r) => settings(r) !== settings(base))) console.log("\nnote: the runs used different settings (runs/scale/cpus/mem); compare with care");
  if (mismatched.length) console.log(`\n!! different query results between versions: ${mismatched.join(", ")}`);
};

const main = async () => {
  if (process.argv.includes("--worker")) {
    const result = await worker(JSON.parse(process.env.BENCH_CONFIG!) as Config);
    writeFileSync(process.env.BENCH_OUT!, JSON.stringify(result));
    return;
  }
  const { values, positionals } = parseArgs({
    options: {
      unkernel: { type: "string" },
      runs: { type: "string", default: "3" },
      scale: { type: "string", default: "1" },
      cpus: { type: "string", default: "2" },
      mem: { type: "string", default: "2048" },
      only: { type: "string" },
      compare: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: true,
    strict: true,
  });
  if (values.help) {
    console.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("*/")[0]);
    return;
  }
  if (values.compare) {
    if (!positionals.length) throw new Error("usage: npm run bench -- --compare <result.json>…");
    return report(positionals.map((f) => JSON.parse(readFileSync(f, "utf8")) as Result));
  }
  const osLayer = process.env.PGTR_TEST_OS ?? join(homedir(), ".pgtr", "os", "pg18.ext4");
  if (!existsSync(osLayer)) throw new Error(`no OS layer at ${osLayer} — run pgtr setup, or set PGTR_TEST_OS`);
  // Read, not imported: importing src/ here would load the real store's paths.
  const pinned = /PINNED_UNKERNEL = "([^"]+)"/.exec(readFileSync(join(HERE, "..", "src", "guest.ts"), "utf8"))![1]!;
  const versions = (values.unkernel ?? pinned)
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
  const results: Result[] = [];
  mkdirSync(RESULTS, { recursive: true });
  for (const version of versions) {
    const config: Config = {
      version,
      runs: Number(values.runs),
      scale: Number(values.scale),
      cpus: Number(values.cpus),
      mem: Number(values.mem),
      only: values.only?.split(",") ?? [],
    };
    console.error(`\n== ${onVm ? "native VM" : `unkernel ${version}`}`);
    const result = await runVersion(config, osLayer);
    const file = join(RESULTS, `${result.date.replace(/[:.]/g, "-")}-${result.version}.json`);
    writeFileSync(file, `${JSON.stringify(result, null, 2)}\n`);
    console.error(`  saved ${file}`);
    results.push(result);
  }
  report(results);
};

await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
