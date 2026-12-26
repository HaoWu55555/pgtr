/**
 * Real guests, end to end: build, wake on connect, marks, restores by time and mark, switching and
 * going back, branching while connected, idle stop, and a daemon restart adopting its guest. Slow
 * (a few minutes) and needs the OS layer, so it only runs with PGTR_GUEST_TESTS=1:
 *
 *   PGTR_GUEST_TESTS=1 node --test test/guests.test.ts
 *
 * It uses a throwaway store (the OS layer is an APFS clone of ~/.pgtr's, or PGTR_TEST_OS), free ports
 * and its own page port, so the developer's daemon and databases are never touched.
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const ENABLED = process.env.PGTR_GUEST_TESTS === "1";
const realHome = join(homedir(), ".pgtr");
const osLayer = process.env.PGTR_TEST_OS ?? join(realHome, "os", "pg18.ext4");
const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.ts");

const freePort = () =>
  new Promise<number>((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("real guests", {
  skip: !ENABLED ? "set PGTR_GUEST_TESTS=1 (slow; needs the OS layer)" : !existsSync(osLayer) ? `no OS layer at ${osLayer}` : false,
}, () => {
  const home = mkdtempSync(join(tmpdir(), "pgtr-guests-"));
  let env: Record<string, string> = {};
  let port = 0;
  let q: <T = Record<string, unknown>>(sql: string) => Promise<T[]>;

  const pgtr = (...args: string[]): Promise<string> =>
    new Promise((resolve, reject) => {
      execFile(process.execPath, [CLI, "--project", "it", ...args], { env: { ...process.env, ...env }, maxBuffer: 8 << 20 }, (error, out, err) =>
        error ? reject(new Error(`pgtr ${args.join(" ")} failed:\n${err}${out}`)) : resolve(String(out)),
      );
    });

  /** Which batches the database `port` holds now, e.g. "A=3 B=4". */
  const batches = async (p = port) => {
    const { pgQuery } = await import("../src/guest.ts");
    const rows = await pgQuery<{ k: string; n: number }>(
      p,
      "dev",
      "devdb",
      "select split_part(note, '-', 1) k, count(*)::int n from events group by 1 order by 1",
      60,
    );
    return rows.map((r) => `${r.k}=${r.n}`).join(" ");
  };
  const state = async (db: string) => (JSON.parse(await pgtr("dbs", "--json")) as { name: string; state: string }[]).find((d) => d.name === db)?.state;

  before(async () => {
    mkdirSync(join(home, "os"), { recursive: true });
    await new Promise<void>((resolve, reject) => execFile("cp", ["-c", osLayer, join(home, "os", "pg18.ext4")], (e) => (e ? reject(e) : resolve())));
    if (existsSync(join(realHome, "pkg"))) symlinkSync(join(realHome, "pkg"), join(home, "pkg"));
    // vm-tr as a clone, never a link: a test must not install into the real store.
    const vm = join(realHome, "vm");
    if (existsSync(vm)) await new Promise<void>((resolve, reject) => execFile("cp", ["-Rc", vm, join(home, "vm")], (e) => (e ? reject(e) : resolve())));
    port = await freePort();
    // No Postgres tools on this PATH: everything pgtr itself needs runs inside its guests.
    const bare = ["/usr/bin", "/bin", "/usr/sbin", "/sbin", dirname(process.execPath)].join(":");
    // Internal ports of its own, so two runs at once (one per backend) and the developer's databases don't clash.
    const internal = String(40_000 + (process.pid % 80) * 100);
    env = { PGTR_HOME: home, PGTR_PROJECT: "", PGTR_IDLE_MIN: "0.15", PGTR_UI_PORT: String(await freePort()), PGTR_INTERNAL_PORT: internal, PATH: bare };
    for (const tool of ["psql", "pg_dump", "pg_restore"])
      assert.ok(
        bare.split(":").every((d) => !existsSync(join(d, tool))),
        `${tool} must not be on the test PATH`,
      );
    process.env.PGTR_HOME = home;
    const { pgQuery } = await import("../src/guest.ts");
    q = (sql) => pgQuery(port, "dev", "devdb", sql, 60);
  });

  after(async () => {
    await pgtr("daemon", "status").catch(() => "");
    const { daemon } = await import("../src/client.ts");
    const { DAEMON_SOCK } = await import("../src/store.ts");
    await daemon("/shutdown?guests=stop").catch(() => {});
    // The daemon removes its socket once every guest is stopped. It needs the store until then.
    for (const end = Date.now() + 60_000; existsSync(DAEMON_SOCK) && Date.now() < end; ) await sleep(200);
    // Gigabytes of images: left behind, a few dozen runs fill a disk. Retried, as a guest may still be writing.
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  });

  test("build an empty image, then one with a table", { timeout: 180_000 }, async () => {
    await pgtr("image", "create", "base", "--user", "dev", "--db", "devdb");
    await pgtr("branch", "work", "--from", "base");
    assert.match(await pgtr("images"), /base[\s\S]*└ work/);
  });

  test("a time-travel database wakes on the first connection", { timeout: 120_000 }, async () => {
    await pgtr("db", "add", "it-dev", "--port", String(port), "--image", "work", "--pitr");
    await q("create table events (id serial primary key, note text)");
    await q("insert into events(note) select 'A-' || g from generate_series(1, 3) g");
    assert.equal(await state("it-dev"), "running");
  });

  let t1 = new Date();
  test("marks and restores: exact to a mark, by time, and by time before a switch", { timeout: 300_000 }, async () => {
    await pgtr("mark", "it-dev", "after A");
    await q("insert into events(note) select 'B-' || g from generate_series(1, 4) g");
    await sleep(1500);
    t1 = new Date();
    await sleep(1500);
    await q("insert into events(note) select 'C-' || g from generate_series(1, 5) g");
    assert.equal(await batches(), "A=3 B=4 C=5");

    await pgtr("restore", "it-dev", "--to-mark", "after", "--as", "at-mark", "--checkout");
    assert.equal(await batches(), "A=3");
    await pgtr("db", "back", "it-dev");
    assert.equal(await batches(), "A=3 B=4 C=5");

    await pgtr("restore", "it-dev", "--to", t1.toISOString(), "--as", "at-t1", "--checkout");
    assert.equal(await batches(), "A=3 B=4");
    await q("insert into events(note) select 'D-' || g from generate_series(1, 6) g");
    // t1 is before the switch, so this comes from `work`, not from `at-t1` (which has D now).
    const out = await pgtr("restore", "it-dev", "--to", t1.toISOString(), "--as", "at-t1-again");
    assert.match(out, /Restoring 'work'/);
    assert.match(await pgtr("history", "it-dev"), /work[\s\S]*at-t1[\s\S]*after A/);
  });

  test("a branch of a baselined image starts time travel without a baseline boot, and restores from it", { timeout: 300_000 }, async () => {
    const { pgQuery } = await import("../src/guest.ts");
    const { snapshots } = await import("../src/snapshots.ts");
    await pgtr("image", "baseline", "base");
    await pgtr("branch", "inh", "--from", "base");
    const p = await freePort();
    const sql = (s: string) => pgQuery(p, "dev", "devdb", s, 60);
    await pgtr("db", "add", "inh-dev", "--port", String(p), "--image", "inh", "--pitr");
    await sql("create table events (id serial primary key, note text)");
    assert.deepEqual(
      snapshots("it", "inh").map((s) => s.reason),
      ["inherited baseline"],
    );

    await sql("insert into events(note) select 'A-' || g from generate_series(1, 3) g");
    await pgtr("mark", "inh-dev", "inh after A");
    await sql("insert into events(note) select 'B-' || g from generate_series(1, 4) g");
    await pgtr("restore", "inh-dev", "--to-mark", "inh after A", "--as", "inh-at-mark", "--checkout");
    assert.equal(await batches(p), "A=3");
  });

  test("a connection that arrives while a branch pauses the database waits, then gets through", { timeout: 120_000 }, async () => {
    const branching = pgtr("branch", "snap", "--from", "it-dev");
    await sleep(300);
    const started = Date.now();
    assert.equal(await batches(), "A=3 B=4 D=6");
    await branching;
    assert.ok(Date.now() - started < 30_000);
  });

  test("an idle database stops and is snapshotted", { timeout: 120_000 }, async () => {
    const before = (JSON.parse(await pgtr("history", "at-t1", "--json")) as { snapshots: unknown[] }).snapshots.length;
    for (let i = 0; i < 60 && (await state("it-dev")) !== "stopped"; i++) await sleep(1000);
    assert.equal(await state("it-dev"), "stopped");
    const afterStop = (JSON.parse(await pgtr("history", "at-t1", "--json")) as { snapshots: unknown[] }).snapshots.length;
    assert.equal(afterStop, before + 1);
  });

  test("a restarted daemon adopts the running guest", { timeout: 120_000 }, async () => {
    await batches(); // wake it
    const pid = (JSON.parse(readFileSync(join(home, "run", "it-dev", "instance.json"), "utf8")) as { pid: number }).pid;
    const { daemon } = await import("../src/client.ts");
    await daemon("/shutdown");
    await sleep(1500);
    await pgtr("up", "it-dev");
    assert.equal((JSON.parse(readFileSync(join(home, "run", "it-dev", "instance.json"), "utf8")) as { pid: number }).pid, pid);
    assert.equal(await batches(), "A=3 B=4 D=6");
  });

  test("Ctrl-C during pgtr run releases the database and stops its guest", { timeout: 120_000 }, async () => {
    const { spawn } = await import("node:child_process");
    const { readInstance } = await import("../src/guest.ts");
    const child = spawn(process.execPath, [CLI, "--project", "it", "run", "it-dev", "--", "sleep", "60"], { env: { ...process.env, ...env }, stdio: "ignore" });
    const id = `run-${child.pid}`;
    for (let i = 0; i < 60 && !(await readInstance(id)); i++) await sleep(1000);
    assert.ok(await readInstance(id), "the run's guest came up");
    assert.equal(await state("it-dev"), "paused");
    // Its guest is still booting here, so this is also a stop that arrives during the boot.
    const interruptedAt = Date.now();
    child.kill("SIGINT");
    assert.equal(await new Promise((r) => child.once("exit", r)), 130);
    assert.ok(Date.now() - interruptedAt < 40_000, "it didn't wait for the command (sleep 60)");
    assert.equal(await readInstance(id), null, "its guest is gone");
    assert.notEqual(await state("it-dev"), "paused");
    assert.equal(await batches(), "A=3 B=4 D=6");
  });

  test("diff: a mark against now (schema, counts, rows), and two images in throwaway guests", { timeout: 240_000 }, async () => {
    await q("alter table events add column tag text");
    await q("update events set note = 'A-changed' where id = 1");
    const out = await pgtr("diff", "it-dev", "--to-mark", "after A", "--rows", "events");
    assert.match(out, /a: it-dev at mark 'after A'\nb: it-dev/);
    assert.match(out, /^\+ {4}tag text$/m);
    assert.match(out, /public\.events {2}3 → 13 {3}\+10/);
    assert.match(out, /public\.events \(compared on the 2 column\(s\) both have\)\n {2}10 added: [\d, ]+\n {2}0 removed\n {2}1 changed: 1$/m);
    const images = await pgtr("diff", "base", "work", "--schema-only");
    assert.match(images, /^\+CREATE TABLE public\.events \($/m);
    assert.doesNotMatch(images, /Row counts/);
    assert.doesNotMatch(await pgtr("images"), /diff-/, "the restored side is deleted");
  });

  test("pgtr new makes a running time-travel database in one go; doctor finds nothing wrong", { timeout: 180_000 }, async () => {
    const p2 = await freePort();
    const out = await pgtr("new", "quick", "--port", String(p2), "--user", "dev", "--db", "devdb");
    assert.match(out, /quick is running with time travel: postgresql:\/\/dev@127\.0\.0\.1:\d+\/devdb/);
    const { pgQuery } = await import("../src/guest.ts");
    assert.deepEqual(await pgQuery(p2, "dev", "devdb", "select 1 as one", 60), [{ one: 1 }]);
    assert.match(await pgtr("images"), /quick-base[\s\S]*└ quick/);
    const doctor = await pgtr("doctor").catch((e: Error) => e.message);
    assert.doesNotMatch(doctor, /✗/);
  });

  test("the README's undo on what pgtr new made: mark, restore, back, and after a crash", { timeout: 300_000 }, async () => {
    const { pgQuery, readInstance } = await import("../src/guest.ts");
    const db = (JSON.parse(await pgtr("dbs", "--json")) as { name: string; port: number }[]).find((d) => d.name === "quick")!;
    const sql = <T>(s: string) => pgQuery<T>(db.port, "dev", "devdb", s, 60);
    const rows = async () => (await sql<{ n: number }>("select count(*)::int n from t"))[0]!.n;
    await sql("create table t (id int)");
    await sql("insert into t select generate_series(1, 3)");
    await pgtr("mark", "quick", "before migrate");
    await sql("delete from t");
    // The database and its image are both called quick.
    await pgtr("restore", "quick", "--to-mark", "before migrate", "--as", "undone", "--checkout");
    assert.equal(await rows(), 3);
    assert.match(await pgtr("branch", "quick-copy", "--from", "quick"), /'quick-copy' ← 'undone'/);
    await pgtr("db", "back", "quick");
    assert.equal(await rows(), 0);

    await sql("insert into t select generate_series(1, 7)");
    const { pid } = (await readInstance("quick"))!;
    process.kill(pid, "SIGKILL");
    for (let i = 0; i < 50 && (await readInstance("quick")); i++) await sleep(100);
    // No clean stop, so no snapshot has the 7 rows: the mark starts the database to cover them.
    assert.match(await pgtr("mark", "quick", "after crash"), /restore point/);
    await sql("delete from t");
    await pgtr("restore", "quick", "--to-mark", "after crash", "--as", "undone-2", "--checkout");
    assert.equal(await rows(), 7);
  });

  test("work after more idle days than the window is restorable once the database stops again", { timeout: 300_000 }, async () => {
    const { pgQuery } = await import("../src/guest.ts");
    const at = await freePort();
    const sql = <T>(s: string) => pgQuery<T>(at, "dev", "devdb", s, 60);
    await pgtr("new", "idle", "--port", String(at), "--from", "quick-base");
    await sql("create table w (id int)");
    await pgtr("down", "idle");
    const dir = join(home, "projects", "it", "snapshots", "idle");
    for (const f of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
      const meta = JSON.parse(readFileSync(join(dir, f), "utf8")) as { takenAt: string };
      writeFileSync(join(dir, f), JSON.stringify({ ...meta, takenAt: new Date(Date.parse(meta.takenAt) - 10 * 86_400_000).toISOString() }));
    }
    await sql("insert into w select generate_series(1, 5)");
    await sleep(1500);
    const then = new Date().toISOString();
    await sleep(1500);
    await sql("delete from w");
    await pgtr("down", "idle"); // prunes snapshots
    await pgtr("up", "idle"); // prunes the WAL
    await pgtr("restore", "idle", "--to", then, "--as", "idle-then", "--checkout");
    assert.equal((await sql<{ n: number }>("select count(*)::int n from w"))[0]!.n, 5);
    await pgtr("down", "idle");
  });

  test("a database moves to the other backend and back, with its data, changes to / and history", { timeout: 300_000 }, async (t) => {
    const { vmBuilt } = await import("../src/vm.ts");
    if (!vmBuilt()) return t.skip("the native VM backend isn't installed — pgtr setup --backend vm, or set PGTR_VM_TR");
    const { guestExec, pgQuery, readInstance } = await import("../src/guest.ts");
    const db = (JSON.parse(await pgtr("dbs", "--json")) as { name: string; port: number }[]).find((d) => d.name === "quick")!;
    const sql = <T>(s: string) => pgQuery<T>(db.port, "dev", "devdb", s, 60);
    await sql("create table moved (at text)");
    for (const backend of ["vm", "unkernel", "vm"]) {
      await pgtr("db", "set", "quick", "--backend", backend);
      await sql(`insert into moved values ('${backend}')`);
      assert.equal((await readInstance("quick"))!.backend, backend);
      assert.equal((await guestExec("quick", "echo x | sudo tee -a /opt/moved | wc -l")).code, 0);
    }
    assert.deepEqual(
      (await sql<{ at: string }>("select at from moved")).map((r) => r.at),
      ["vm", "unkernel", "vm"],
    );
    assert.equal((await guestExec("quick", "cat /opt/moved")).out, "x\nx\nx\n");
    await pgtr("mark", "quick", "moved");
    await sql("delete from moved");
    await pgtr("db", "set", "quick", "--backend", "default");
    await pgtr("restore", "quick", "--to-mark", "moved", "--as", "after-move", "--checkout");
    assert.equal((await sql<{ n: number }>("select count(*)::int n from moved"))[0]!.n, 3);
  });

  test("the tutorial runs through, and leaves nothing behind", { timeout: 600_000 }, async () => {
    const before = await pgtr("dbs", "--all", "--json");
    const out = await pgtr("tutorial", "--yes"); // it checks the data after each step itself
    assert.match(out, /-.*email text NOT NULL[\s\S]*5\/6 [\s\S]*6\/6 [\s\S]*nothing of the tutorial is left/);
    assert.deepEqual(
      (JSON.parse(await pgtr("dbs", "--all", "--json")) as { name: string }[]).map((d) => d.name),
      (JSON.parse(before) as { name: string }[]).map((d) => d.name),
    );
    assert.ok(!existsSync(join(home, "projects", "pgtr-tutorial")));
  });

  test("a guest reaches the Mac's 127.0.0.1 as 10.0.2.2, whole streams included", async () => {
    const { guestExec } = await import("../src/guest.ts");
    const server = net.createServer({ allowHalfOpen: true }, (c) => {
      let n = 0;
      c.on("data", (d) => (n += d.length)).on("end", () => c.end(`got ${n}`));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const at = (server.address() as net.AddressInfo).port;
    await batches(); // wakes it-dev
    const perl = `$s = IO::Socket::INET->new(PeerAddr => "10.0.2.2:${at}") or die $!; print $s "x" x 3000000; shutdown($s, 1); print <$s>`;
    const { out, err } = await guestExec("it-dev", `timeout 30 perl -MIO::Socket::INET -e '${perl}'`);
    server.close();
    assert.equal(out, "got 3000000", err);
  });

  test("images from a dump file and from a URL, with no Postgres tools on the Mac", { timeout: 300_000 }, async () => {
    const { guestExec, pgQuery } = await import("../src/guest.ts");
    const { withGuest } = await import("../src/build.ts");
    const expected = await batches(); // also wakes it-dev for the export
    const exported = await guestExec("it-dev", "pg_dump -Fc -h 127.0.0.1 -U dev -d devdb -f /ctl/export.dump");
    assert.equal(exported.code, 0, exported.err);
    const file = join(home, "export.dump");
    renameSync(join(home, "run", "it-dev", "export.dump"), file);
    await pgtr("image", "create", "from-dump", "--user", "dev", "--db", "devdb", "--dump", file);
    await pgtr("image", "create", "from-url", "--user", "dev", "--db", "devdb", "--url", `postgresql://dev@127.0.0.1:${port}/devdb`);
    const { readMeta } = await import("../src/store.ts");
    for (const image of ["from-dump", "from-url"]) assert.ok(readMeta("it", image).baselineRedo, `${image} records a baseline`);
    for (const image of ["from-dump", "from-url"]) {
      const got = await withGuest("it", image, `check-${image}`, async (_url, p) =>
        (await pgQuery<{ k: string; n: number }>(p, "dev", "devdb", "select split_part(note, '-', 1) k, count(*)::int n from events group by 1 order by 1", 60))
          .map((r) => `${r.k}=${r.n}`)
          .join(" "),
      );
      assert.equal(got, expected, image);
    }
  });

  test("a changed sort order is noticed at start, reported by doctor, and fixed by reindex", { timeout: 300_000 }, async () => {
    const { readMeta } = await import("../src/store.ts");
    await q("update pg_database set datcollversion = '0.0' where datname = 'devdb'");
    await pgtr("down", "it-dev");
    await batches(); // restarts it, which records the drift
    const image = (JSON.parse(await pgtr("dbs", "--json")) as { name: string; image: string }[]).find((d) => d.name === "it-dev")!.image;
    assert.deepEqual(readMeta("it", image).collationDrift, ["devdb"]);
    assert.match(await pgtr("doctor"), /sort order changed under devdb[\s\S]*pgtr reindex/);
    assert.match(await pgtr("reindex", "it-dev"), /reindexed devdb/);
    assert.equal(readMeta("it", image).collationDrift, undefined);
    assert.doesNotMatch(await pgtr("doctor"), /sort order/);
    assert.deepEqual(await q("select datcollversion = pg_database_collation_actual_version(oid) as ok from pg_database where datname = 'devdb'"), [
      { ok: true },
    ]);
  });

  test("clean-up offers the restores nobody served", { timeout: 60_000 }, async () => {
    const { unservedRestores } = await import("../src/ops.ts");
    assert.deepEqual((await unservedRestores("it-dev")).map((c) => c.name).sort(), ["at-t1-again"]);
  });
});
