/** Leftovers, the disk guard, doctor's checks, the registry lock and journal trimming — no guests. */

import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { type ChildProcess, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, test } from "node:test";

const home = mkdtempSync(join(tmpdir(), "pgtr-health-"));
process.env.PGTR_HOME = home;

const store = await import("../src/store.ts");
const health = await import("../src/health.ts");
const journal = await import("../src/journal.ts");
const { codeRev } = await import("../src/util.ts");
const { guestRev } = await import("../src/guest.ts");
const { backoffMs } = await import("../src/daemon.ts");

const imgDir = join(home, "projects", "p", "images");
const old = (path: string) => utimesSync(path, new Date(Date.now() - 7 * 3_600_000), new Date(Date.now() - 7 * 3_600_000));
const fresh = async () => {
  const { rmSync } = await import("node:fs");
  for (const d of ["projects", "run", "journal", "dbs.json", "dbs.json.lock", "dbs.json.lock.clearing"])
    rmSync(join(home, d), { recursive: true, force: true });
  mkdirSync(imgDir, { recursive: true });
  mkdirSync(join(home, "run"), { recursive: true });
};
const image = (name: string) => {
  writeFileSync(join(imgDir, `${name}.img`), "x");
  writeFileSync(
    join(imgDir, `${name}.json`),
    JSON.stringify({ parent: null, parentBuilt: null, createdAt: new Date().toISOString(), via: "create", user: "dev", db: "devdb" }),
  );
};

describe("leftovers", () => {
  beforeEach(fresh);
  test("finds what interrupted runs left, and nothing that's live or recent", async () => {
    await store.writeRegistry({ keep: { name: "keep", project: "p", port: 1, internal: 2, image: "x", pitr: false } });
    mkdirSync(join(home, "run", "keep")); // a registered database's folder stays
    mkdirSync(join(home, "run", "run-99999")); // a throwaway guest that's gone
    writeFileSync(join(home, "run", "restore-p-x.walsrc.ext4"), "x"); // its restore isn't running
    writeFileSync(join(imgDir, "lost.img.lock"), "999999"); // no such process
    writeFileSync(join(imgDir, "live.img.lock"), String(process.pid)); // a running restore's lock stays
    writeFileSync(join(imgDir, "a.building.img"), "x");
    old(join(imgDir, "a.building.img"));
    writeFileSync(join(imgDir, "b.building.img"), "x"); // recent: a build may still be going
    const found = (await health.leftovers()).map((l) => l.path.replace(`${home}/`, "")).sort();
    assert.deepEqual(found, ["projects/p/images/a.building.img", "projects/p/images/lost.img.lock", "run/restore-p-x.walsrc.ext4", "run/run-99999"]);
    assert.equal(await health.sweep(await health.leftovers()), 4);
    assert.ok(existsSync(join(home, "run", "keep")) && existsSync(join(imgDir, "live.img.lock")) && existsSync(join(imgDir, "b.building.img")));
    assert.deepEqual(await health.leftovers(), []);
  });
});

describe("disk guard", () => {
  test("refuses below the floor, with what to do", () => {
    process.env.PGTR_MIN_FREE_GB = "1000000";
    assert.throws(() => health.requireSpace("a branch"), /a branch needs at least .*pgtr gc/);
    process.env.PGTR_MIN_FREE_GB = "0";
    health.requireSpace("a branch");
    delete process.env.PGTR_MIN_FREE_GB;
  });
});

describe("checks", () => {
  beforeEach(fresh);
  const titles = async (endpoints: Parameters<typeof health.checks>[0]) => (await health.checks(endpoints)).map((i) => `${i.level}: ${i.title}`);
  test("no OS layer, no daemon, a missing image, a shared port", async () => {
    image("main");
    await store.writeRegistry({
      a: { name: "a", project: "p", port: 5555, internal: 1, image: "main", pitr: false },
      b: { name: "b", project: "p", port: 5555, internal: 2, image: "gone", pitr: false },
    });
    const list = await titles(null);
    assert.ok(list.some((t) => t.startsWith("error: no OS layer")));
    assert.ok(list.some((t) => t === "warn: the daemon isn't running — databases won't answer"));
    assert.ok(list.some((t) => t === "error: b serves 'gone', which doesn't exist"));
    assert.ok(list.some((t) => t === "error: a and b share :5555"));
    assert.equal((await health.checks(null))[0]?.level, "error", "errors first");
  });
  test("what the daemon reports: a port it can't take, a failing start", async () => {
    image("main");
    await store.writeRegistry({ a: { name: "a", project: "p", port: 5556, internal: 1, image: "main", pitr: false } });
    const list = await titles([{ name: "a", listening: false, lastError: "boom" }]);
    assert.ok(list.includes("error: a can't listen on :5556 — something else has it"));
    assert.ok(list.includes("error: a failed to start: boom"));
    assert.ok((await titles([])).includes("warn: the daemon doesn't know a yet"));
  });
  test("a daemon on older code: checked only when its rev is given", async () => {
    await store.writeRegistry({});
    const outdated = "warn: the daemon runs pgtr code from before an update";
    const list = async (rev?: string | null) => (await health.checks([], rev)).map((i) => `${i.level}: ${i.title}`);
    assert.ok(!(await list()).includes(outdated), "not asked");
    assert.ok(!(await list(codeRev())).includes(outdated), "the code on disk");
    assert.ok((await list("000000000000")).includes(outdated), "other code");
    assert.ok((await list(null)).includes(outdated), "too old to say");
  });
  test("guests on older guest code are named, with the fix", async () => {
    image("main");
    image("other");
    await store.writeRegistry({
      old: { name: "old", project: "p", port: 5557, internal: 1, image: "main", pitr: false },
      cur: { name: "cur", project: "p", port: 5558, internal: 2, image: "other", pitr: false },
    });
    // readInstance trusts a live pid whose command line carries the run folder as its /ctl mount.
    const fake = (id: string, rev?: string) => {
      const dir = join(home, "run", id);
      mkdirSync(dir, { recursive: true });
      const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)", `${dir}:/ctl`], { stdio: "ignore" });
      sleepers.push(child);
      writeFileSync(
        join(dir, "instance.json"),
        JSON.stringify({ id, project: "p", image: "x", port: 1, pid: child.pid, pitr: false, user: "u", db: "d", ...(rev ? { rev } : {}) }),
      );
    };
    const sleepers: ChildProcess[] = [];
    try {
      fake("old");
      fake("cur", guestRev("unkernel"));
      const issues = await health.checks([{ name: "old" }, { name: "cur" }]);
      const stale = issues.filter((i) => i.title.includes("guest code from before an update"));
      assert.equal(stale.length, 1);
      assert.equal(stale[0]!.title, "old runs guest code from before an update, or not on the chosen backend (it changes at the next start)");
      assert.equal(stale[0]!.fix, "pgtr restart --stale");
    } finally {
      for (const child of sleepers) child.kill();
    }
  });
});

describe("registry lock", () => {
  beforeEach(fresh);
  test("concurrent updates all land", async () => {
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        store.updateRegistry((dbs) => {
          dbs[`d${i}`] = { name: `d${i}`, project: "p", port: 20000 + i, internal: 39000 + i, image: "x", pitr: false };
        }),
      ),
    );
    assert.equal(Object.keys(store.readRegistry()).length, 20);
    assert.ok(!existsSync(join(home, "dbs.json.lock")));
  });
  test("a lock whose owner is gone is taken over", async () => {
    writeFileSync(join(home, "dbs.json.lock"), "999999");
    await store.updateRegistry((dbs) => void (dbs.x = { name: "x", project: "p", port: 1, internal: 2, image: "x", pitr: false }));
    assert.ok(store.readRegistry().x);
  });
  test("a throwing update changes nothing and releases the lock", async () => {
    await assert.rejects(store.updateRegistry(() => store.requireDb("nope")));
    assert.ok(!existsSync(join(home, "dbs.json.lock")));
  });
  test("a lock released while waiting is taken at once", async () => {
    const lock = join(home, "dbs.json.lock");
    writeFileSync(lock, String(process.pid)); // a live owner
    setTimeout(() => rmSync(lock), 120);
    await store.updateRegistry((dbs) => void (dbs.y = { name: "y", project: "p", port: 1, internal: 2, image: "y", pitr: false }));
    assert.ok(store.readRegistry().y);
  });
  test("readLock: no lock is null, an empty one is pid 0", () => {
    const lock = join(home, "dbs.json.lock");
    assert.equal(store.readLock(lock), null);
    writeFileSync(lock, "");
    assert.equal(store.readLock(lock)?.pid, 0);
  });
  test("several processes clearing one stale lock all get their turn", async () => {
    writeFileSync(join(home, "dbs.json.lock"), "999999");
    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        store.updateRegistry((dbs) => void (dbs[`s${i}`] = { name: `s${i}`, project: "p", port: 1, internal: 2, image: "x", pitr: false })),
      ),
    );
    assert.equal(Object.keys(store.readRegistry()).length, 10);
    assert.deepEqual(
      readdirSync(home).filter((f) => f.startsWith("dbs.json.lock")),
      [],
    );
  });
  test("clearing a stale lock leaves a live one taken meanwhile", async () => {
    const lock = join(home, "dbs.json.lock");
    writeFileSync(lock, "999999");
    const stale = store.readLock(lock)!;
    rmSync(lock);
    writeFileSync(lock, String(process.pid)); // someone else cleared it and took the lock
    assert.equal(await store.clearStaleLock(lock, stale), true);
    assert.equal(readFileSync(lock, "utf8"), String(process.pid));
    assert.ok(!existsSync(`${lock}.clearing`));
  });
  test("a clearer that died mid-way doesn't block the next", async () => {
    const lock = join(home, "dbs.json.lock");
    writeFileSync(lock, "999999");
    writeFileSync(`${lock}.clearing`, "999998");
    await store.updateRegistry((dbs) => void (dbs.z = { name: "z", project: "p", port: 1, internal: 2, image: "z", pitr: false }));
    assert.ok(store.readRegistry().z);
    assert.deepEqual(
      readdirSync(home).filter((f) => f.startsWith("dbs.json.lock")),
      [],
    );
  });
  test("an error other than a held lock fails at once", async () => {
    chmodSync(home, 0o555);
    try {
      const started = Date.now();
      await assert.rejects(
        store.updateRegistry(() => {}),
        /EACCES/,
      );
      assert.ok(Date.now() - started < 1000);
    } finally {
      chmodSync(home, 0o755);
    }
  });
});

describe("locks", () => {
  beforeEach(fresh);
  const lock = () => join(imgDir, "r.img.lock");
  test("a lock left by a dead process is taken; a live one is reported", async () => {
    writeFileSync(lock(), "999999");
    assert.equal(await store.acquireLock(lock()), null);
    assert.equal(readFileSync(lock(), "utf8"), String(process.pid));
    rmSync(lock());
    writeFileSync(lock(), String(process.pid));
    assert.equal(await store.acquireLock(lock()), process.pid);
  });
  test("an empty lock is held until it's 10 s old", async () => {
    writeFileSync(lock(), "");
    assert.equal(await store.acquireLock(lock()), 0);
    old(lock());
    assert.equal(await store.acquireLock(lock()), null);
  });
  test("a lock is never seen empty, and leaves no files of its own", async () => {
    assert.equal(await store.acquireLock(lock()), null);
    assert.equal(readFileSync(lock(), "utf8"), String(process.pid));
    assert.deepEqual(
      readdirSync(imgDir).filter((f) => f.startsWith("r.img.lock")),
      ["r.img.lock"],
    );
  });
});

describe("launch agent plist", () => {
  test("paths with &, < and > still make a valid plist, and PGTR_HOME reads back", async () => {
    const { agentPlist, plistHome } = await import("../src/client.ts");
    const home = "/Users/a&b/<pgtr> 'x\"";
    const file = join(tmpdir(), `pgtr-plist-${process.pid}.plist`);
    writeFileSync(file, agentPlist("/opt/node & co/bin/node", { PATH: "/bin", PGTR_HOME: home }));
    try {
      const { execFileSync } = await import("node:child_process");
      execFileSync("plutil", ["-lint", file], { stdio: "pipe" });
      const json = JSON.parse(execFileSync("plutil", ["-convert", "json", "-o", "-", file], { encoding: "utf8" }));
      assert.equal(json.EnvironmentVariables.PGTR_HOME, home);
      assert.equal(json.ProgramArguments[0], "/opt/node & co/bin/node");
      assert.equal(plistHome(readFileSync(file, "utf8")), home);
    } finally {
      rmSync(file, { force: true });
    }
  });
});

describe("journal trim", () => {
  beforeEach(fresh);
  test("old entries go, but the switch history still needs stays", async () => {
    const at = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
    await journal.record("d", { at: at(100), kind: "serve", image: "a", prev: null, why: "add" });
    await journal.record("d", { at: at(90), kind: "mark", label: "old", image: "a", point: "p" });
    await journal.record("d", { at: at(80), kind: "serve", image: "b", prev: "a", why: "x" });
    await journal.record("d", { at: at(1), kind: "mark", label: "new", image: "b", point: "q" });
    assert.equal(await journal.trimJournal("d", new Date(Date.now() - 50 * 3_600_000)), 2);
    const left = journal.readJournal("d");
    assert.deepEqual(
      left.map((e) => (e.kind === "mark" ? e.label : e.kind === "serve" ? e.image : e.kind)),
      ["b", "new"],
    );
    assert.equal(journal.stretches(left, "b").at(-1)?.image, "b");
    assert.equal(await journal.trimJournal("d", new Date(Date.now() - 50 * 3_600_000)), 0);
  });
});

test("backoff: free retries, then 10 s doubling to a minute", () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 9].map(backoffMs), [0, 0, 10_000, 20_000, 40_000, 60_000, 60_000]);
});

describe("sort-order drift", () => {
  beforeEach(fresh);
  test("doctor reports images whose sort order changed, with the reindex command", async () => {
    image("main");
    image("work");
    writeFileSync(
      join(imgDir, "work.json"),
      JSON.stringify({
        parent: null,
        parentBuilt: null,
        createdAt: new Date().toISOString(),
        via: "create",
        user: "dev",
        db: "devdb",
        collationDrift: ["devdb"],
      }),
    );
    const issues = await health.checks(null);
    const drift = issues.filter((i) => i.title.includes("sort order"));
    assert.equal(drift.length, 1);
    assert.match(drift[0]!.title, /p\/work: .*devdb/);
    assert.equal(drift[0]!.fix, "pgtr reindex work --project p");
  });
});
