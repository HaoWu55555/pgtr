/**
 * The store, snapshots, the journal on disk and the shared actions, against a throwaway store with
 * real APFS clones of tiny files. No daemon, no guests: quiesce finds neither and goes ahead.
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, test } from "node:test";

const home = mkdtempSync(join(tmpdir(), "pgtr-ops-"));
process.env.PGTR_HOME = home;
process.env.PGTR_PITR_DAYS = "3";

const store = await import("../src/store.ts");
const snaps = await import("../src/snapshots.ts");
const journal = await import("../src/journal.ts");
const ops = await import("../src/ops.ts");
const util = await import("../src/util.ts");

const P = "p";
const imgDir = join(home, "projects", P, "images");
const day = 86_400_000;
const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();

/** An image file with its lineage; `extra` overrides the defaults. */
const image = (name: string, parent: string | null, extra: Record<string, unknown> = {}, content = name) => {
  mkdirSync(imgDir, { recursive: true });
  writeFileSync(join(imgDir, `${name}.img`), content);
  writeFileSync(
    join(imgDir, `${name}.json`),
    JSON.stringify({ parent, parentBuilt: null, createdAt: iso(30 * day), via: parent ? "branch" : "create", user: "dev", db: "devdb", ...extra }),
  );
};
const registry = (dbs: Record<string, { image: string; pitr?: boolean }>) =>
  store.writeRegistry(
    Object.fromEntries(
      Object.entries(dbs).map(([name, d], i) => [name, { name, project: P, port: 25000 + i, internal: 39500 + i, image: d.image, pitr: d.pitr ?? false }]),
    ),
  );
const fresh = async () => {
  const { rmSync } = await import("node:fs");
  rmSync(join(home, "projects"), { recursive: true, force: true });
  rmSync(join(home, "journal"), { recursive: true, force: true });
  rmSync(join(home, "dbs.json"), { force: true });
};

describe("util", () => {
  test("ago buckets", () => {
    const now = Date.parse("2026-12-02T12:00:00Z");
    assert.equal(util.ago(null, now), "never");
    assert.equal(util.ago("2026-12-02T11:30:00Z", now), "30m ago");
    assert.equal(util.ago("2026-12-02T02:00:00Z", now), "10h ago");
    assert.equal(util.ago("2026-11-25T12:00:00Z", now), "7d ago");
  });
  test("stamp and localTime are local and zero-padded", () => {
    const d = new Date(2026, 0, 5, 7, 8, 9);
    assert.equal(util.stamp(d), "20260105-070809");
    assert.equal(util.localTime(d), "2026-01-05 07:08:09");
  });
  test("parseTime takes fractions and plural units", () => {
    const now = new Date("2026-12-02T12:00:00Z");
    assert.equal(util.parseTime("1.5 hours ago", now).toISOString(), "2026-12-02T10:30:00.000Z");
    assert.equal(util.parseTime("45 mins ago", now).toISOString(), "2026-12-02T11:15:00.000Z");
  });
  test("fail throws a UserError the CLI prints alone", () => {
    assert.throws(
      () => util.fail("nope"),
      (e: unknown) => e instanceof util.UserError && e.message === "nope",
    );
  });
});

describe("store", () => {
  beforeEach(fresh);
  test("names", () => {
    assert.equal(store.checkName("image", "ok.name-1_2"), "ok.name-1_2");
    for (const bad of ["Upper", "-lead", "a/b", "", "a b"]) assert.throws(() => store.checkName("image", bad));
    assert.throws(() => store.checkNewName("image", "x.building"));
  });
  test("lineage defaults when the .json is missing", () => {
    mkdirSync(imgDir, { recursive: true });
    writeFileSync(join(imgDir, "bare.img"), "x");
    const meta = store.readMeta(P, "bare");
    assert.equal(meta.parent, null);
    assert.equal(meta.user, "postgres");
  });
  test("copyImage clones the data and records the parent", async () => {
    image("base", null, { user: "app", db: "appdb", createdAt: "2026-11-01T00:00:00.000Z" }, "DATA");
    await store.copyImage(P, "base", "kid", "branch");
    assert.equal(readFileSync(join(imgDir, "kid.img"), "utf8"), "DATA");
    const meta = store.readMeta(P, "kid");
    assert.deepEqual([meta.parent, meta.parentBuilt, meta.via, meta.user, meta.db], ["base", "2026-11-01T00:00:00.000Z", "branch", "app", "appdb"]);
  });
  test("removeImage takes everything that belongs to the image", async () => {
    image("gone", null);
    await snaps.takeSnapshot(P, "gone", "stop");
    await store.ensureWalDisk(P, "gone");
    await store.writeWalStat(P, "gone", { segments: 1, newest: null, bytes: 1 });
    await store.removeImage(P, "gone");
    for (const path of [store.imagePath(P, "gone"), join(imgDir, "gone.json"), store.snapshotsDir(P, "gone"), store.walDisk(P, "gone")])
      assert.ok(!existsSync(path), path);
    assert.equal(store.readWalStat(P, "gone"), null);
  });
  test("the WAL disk is a sparse 64 GiB file, made once", async () => {
    const disk = await store.ensureWalDisk(P, "w");
    const st = statSync(disk);
    assert.equal(st.size, 64 * 2 ** 30);
    assert.ok(st.blocks * 512 < 2 ** 20, "takes almost no space");
    writeFileSync(disk, "kept");
    await store.ensureWalDisk(P, "w");
    assert.equal(readFileSync(disk, "utf8"), "kept");
  });
  test("registry round trip and a clear miss", async () => {
    await registry({ a: { image: "x" } });
    assert.equal(store.requireDb("a").image, "x");
    assert.throws(() => store.requireDb("nope"), /no database 'nope'/);
  });
  test("the control socket path fits macOS's limit", () => {
    assert.ok(Buffer.byteLength(store.DAEMON_SOCK) < 104, store.DAEMON_SOCK);
  });
});

describe("snapshots", () => {
  beforeEach(fresh);
  test("snapshots taken in the same second get distinct names, oldest first, with their redo", async () => {
    image("s", null);
    const a = await snaps.takeSnapshot(P, "s", "first start", "000000010000000000000003");
    const b = await snaps.takeSnapshot(P, "s", "stop");
    assert.notEqual(a.name, b.name);
    const list = snaps.snapshots(P, "s");
    assert.deepEqual(
      list.map((x) => x.reason),
      ["first start", "stop"],
    );
    assert.equal(list[0]?.redo, "000000010000000000000003");
  });
  test("prune keeps the newest even past retention", async () => {
    image("s", null);
    await snaps.takeSnapshot(P, "s", "stop");
    await snaps.takeSnapshot(P, "s", "stop");
    const removed = await snaps.prune(P, "s", Date.now() + 10 * day);
    assert.equal(removed.length, 1);
    assert.equal(snaps.snapshots(P, "s").length, 1);
  });
});

describe("journal on disk", () => {
  beforeEach(fresh);
  test("appends read back in time order, and a torn line is skipped", async () => {
    await journal.record("d", { at: "2026-12-02T10:00:00Z", kind: "serve", image: "b", prev: "a", why: "x" });
    await journal.record("d", { at: "2026-12-02T09:00:00Z", kind: "serve", image: "a", prev: null, why: "add" });
    const { appendFileSync } = await import("node:fs");
    appendFileSync(join(home, "journal", "d.jsonl"), '{"at": "broken\n');
    assert.deepEqual(
      journal.readJournal("d").map((e) => e.at),
      ["2026-12-02T09:00:00Z", "2026-12-02T10:00:00Z"],
    );
    assert.deepEqual([...journal.allJournals().keys()], ["d"]);
  });
});

describe("ops", () => {
  beforeEach(fresh);

  test("imageOf resolves a database to its image", async () => {
    image("main", null);
    await registry({ "app-dev": { image: "main" } });
    assert.equal(ops.imageOf(P, "app-dev").image, "main");
    // Only a database's own name brings the database along; `restore <image> --checkout` relies on that.
    assert.equal(ops.imageOf(P, "main").db, null);
    assert.throws(() => ops.imageOf(P, "missing"), /no image 'missing'/);
  });

  test("a database and an image with one name: the database wins, image:<name> means the image", async () => {
    // What pgtr new makes, then a restore served on the database.
    image("app", "app-base", {}, "OLD");
    image("app-at-1", "app", { via: "restore" }, "SERVED");
    await registry({ app: { image: "app", pitr: true } });
    assert.equal(ops.imageOf(P, "app").db?.name, "app");
    await journal.record("app", { at: iso(3000), kind: "mark", label: "before migrate", image: "app", point: "p1" });
    const src = ops.restoreSource(P, "app", null, "before migrate");
    assert.deepEqual([src.db?.name, src.image, src.point?.name], ["app", "app", "p1"]);

    await ops.setDb("app", { image: "app-at-1" }, "restore");
    assert.deepEqual([ops.imageOf(P, "app").image, ops.imageOf(P, "app").db?.name], ["app-at-1", "app"]);
    assert.deepEqual(ops.imageOf(P, "image:app"), { image: "app", db: null });
    assert.throws(() => ops.imageOf(P, "image:nope"), /no image 'nope'/);
    assert.equal(ops.restoreSource(P, "app", null).image, "app-at-1");
    assert.equal(ops.restoreSource(P, "app", new Date(Date.now() - 60_000)).image, "app", "it served its first image then");
    assert.equal(ops.resetPlan(P, "app").image, "app-at-1");
    await ops.branchImage(P, "app", "from-db");
    await ops.branchImage(P, "image:app", "from-image");
    assert.equal(readFileSync(join(imgDir, "from-db.img"), "utf8"), "SERVED");
    assert.equal(readFileSync(join(imgDir, "from-image.img"), "utf8"), "OLD");
    assert.deepEqual([store.imageRef(P, "app"), store.imageRef(P, "app-at-1")], ["image:app", "app-at-1"]);
  });

  test("branch copies, journals on the serving database, and refuses clashes", async () => {
    image("main", null);
    await registry({ "app-dev": { image: "main" } });
    await ops.branchImage(P, "app-dev", "snap");
    assert.ok(existsSync(join(imgDir, "snap.img")));
    assert.deepEqual(
      journal.readJournal("app-dev").map((e) => e.kind),
      ["branch"],
    );
    await assert.rejects(ops.branchImage(P, "main", "snap"), /already exists/);
    await assert.rejects(ops.branchImage(P, "main", "Bad"), /bad image name/);
  });

  test("reset: needs a parent, replaces the data, keeps the pin, journals", async () => {
    image("base", null, {}, "BASE");
    image("work", "base", { pinned: true }, "CHANGED");
    await registry({ "app-dev": { image: "work" } });
    assert.throws(() => ops.resetPlan(P, "base"), /no parent/);
    const plan = ops.resetPlan(P, "app-dev");
    assert.deepEqual([plan.image, plan.parent], ["work", "base"]);
    await ops.resetImage(P, plan);
    assert.equal(readFileSync(join(imgDir, "work.img"), "utf8"), "BASE");
    assert.equal(store.readMeta(P, "work").pinned, true);
    assert.deepEqual(
      journal.readJournal("app-dev").map((e) => e.kind),
      ["reset"],
    );
    image("orphan", "vanished");
    assert.throws(() => ops.resetPlan(P, "orphan"), /no longer exists/);
  });

  test("delete refuses a served image and names its children", async () => {
    image("base", null);
    image("kid", "base");
    await registry({ "app-dev": { image: "kid" } });
    assert.throws(() => ops.deletePlan(P, "kid"), /behind app-dev/);
    assert.deepEqual(ops.deletePlan(P, "base").children, ["kid"]);
    await ops.deleteImage(P, "base");
    assert.ok(!existsSync(join(imgDir, "base.img")));
  });

  test("setDb journals a switch once, and back undoes it", async () => {
    image("a", null);
    image("b", "a");
    await registry({ d: { image: "a" } });
    await ops.setDb("d", { image: "b" }, "restore");
    await ops.setDb("d", { image: "b" });
    const serves = journal.readJournal("d").filter((e) => e.kind === "serve");
    assert.equal(serves.length, 1);
    assert.deepEqual(serves[0], { ...serves[0], image: "b", prev: "a", why: "restore" });
    const back = await ops.serveBack("d");
    assert.deepEqual([back.image, back.was], ["a", "b"]);
    assert.equal(store.requireDb("d").image, "a");
    await assert.rejects(ops.setDb("d", { image: "nope" }), /no image 'nope'/);
  });

  test("back refuses when the earlier image was deleted", async () => {
    image("a", null);
    image("b", "a");
    await registry({ d: { image: "a" } });
    await ops.setDb("d", { image: "b" });
    await store.removeImage(P, "a");
    await assert.rejects(ops.serveBack("d"), /has been deleted/);
  });

  test("gc: unused for long, restored and never served — but never base, pinned, served or a kept image's parent", async () => {
    image("base", null, { lastUsedAt: iso(60 * day) });
    image("served", "base");
    image("old", "base", { lastUsedAt: iso(20 * day) });
    image("pinned", "base", { lastUsedAt: iso(20 * day), pinned: true });
    image("parent", "base", { lastUsedAt: iso(20 * day) });
    image("child", "parent", { lastUsedAt: iso(1000) });
    image("restored", "base", { via: "restore", createdAt: iso(2 * day), lastUsedAt: iso(1000) });
    image("restored-new", "base", { via: "restore", createdAt: iso(1000) });
    image("restored-served", "base", { via: "restore", createdAt: iso(2 * day), lastUsedAt: iso(1000) });
    await registry({ d: { image: "served" } });
    await journal.record("d", { at: iso(day), kind: "serve", image: "restored-served", prev: "served", why: "restore" });
    await journal.record("d", { at: iso(day / 2), kind: "serve", image: "served", prev: "restored-served", why: "back" });
    const plan = await ops.gcPlan(P, "14d");
    assert.deepEqual(Object.fromEntries(plan.map((c) => [c.name, c.reason])), { old: "unused for more than 14d", restored: "restored, never served" });
  });

  test("a database's clean-up offers its never-served restores, whatever their age", async () => {
    image("main", null);
    image("main-at-1", "main", { via: "restore", createdAt: iso(1000) });
    image("main-at-2", "main", { via: "restore", createdAt: iso(1000), pinned: true });
    image("other", null);
    image("other-at-1", "other", { via: "restore", createdAt: iso(1000) });
    await registry({ d: { image: "main" } });
    assert.deepEqual(
      (await ops.unservedRestores("d")).map((c) => c.name),
      ["main-at-1"],
    );
  });

  test("listImages: tree parent, served-ever and rebuilt parents", async () => {
    image("base", null, { createdAt: "2026-12-01T00:00:00.000Z" });
    image("kid", "base", { parentBuilt: "2026-11-01T00:00:00.000Z" });
    image("lost", "gone-parent");
    await registry({ d: { image: "kid" } });
    const rows = Object.fromEntries((await ops.listImages(P)).map((r) => [r.name, r]));
    assert.equal(rows.kid?.treeParent, "base");
    assert.equal(rows.kid?.parentRebuilt, true);
    assert.equal(rows.kid?.everServed, true);
    assert.equal(rows.lost?.treeParent, null);
    assert.deepEqual(rows.kid?.dbs, ["d"]);
  });

  test("restore refuses bad requests before booting anything", async () => {
    image("main", null);
    image("gone-later", "main");
    await registry({ d: { image: "main", pitr: true } });
    await assert.rejects(ops.restoreTo(P, "d", new Date(Date.now() + 60_000)), /future/);
    await assert.rejects(ops.restoreTo(P, "main", null, undefined, "x"), /needs a database/);
    await assert.rejects(ops.restoreTo(P, "d", null, undefined, "x"), /no mark 'x'/);
    await journal.record("d", { at: iso(3000), kind: "mark", label: "before a", image: "main", point: "p1" });
    await journal.record("d", { at: iso(2000), kind: "mark", label: "before b", image: "main", point: "p2" });
    await assert.rejects(ops.restoreTo(P, "d", null, undefined, "before"), /several marks/);
    await journal.record("d", { at: iso(day), kind: "serve", image: "gone-later", prev: "main", why: "x" });
    await journal.record("d", { at: iso(day / 2), kind: "serve", image: "main", prev: "gone-later", why: "back" });
    await store.removeImage(P, "gone-later");
    await assert.rejects(ops.restoreTo(P, "d", new Date(Date.now() - 0.75 * day)), /served 'gone-later' then, but that image has been deleted/);
    await assert.rejects(ops.restoreTo(P, "d", null, "main"), /already exists/);
  });

  test("mark: needs time travel; a stopped database's mark points at its newest snapshot", async () => {
    image("main", null);
    await registry({ plain: { image: "main" }, tt: { image: "main", pitr: true } });
    await assert.rejects(ops.mark("plain", "x"), /no time travel/);
    await assert.rejects(ops.mark("tt", "x"), /no history yet/);
    await snaps.takeSnapshot(P, "main", "stop", "000000010000000000000003");
    const newest = await snaps.takeSnapshot(P, "main", "stop", "000000010000000000000005");
    // What a clean time-travel stop records.
    await store.writeMeta(P, "main", { ...store.readMeta(P, "main"), baselineRedo: newest.redo });
    const m = await ops.mark("tt", "  before backfill ");
    assert.deepEqual([m.label, m.point, m.snapshot], ["before backfill", null, newest.name]);
    await assert.rejects(ops.mark("tt", "   "), /needs a label/);
  });

  test("a reset whose copy fails leaves the image as it was", async () => {
    image("base", null, {}, "BASE");
    image("work", "base", {}, "MINE");
    const plan = ops.resetPlan(P, "work");
    const { rmSync } = await import("node:fs");
    rmSync(join(imgDir, "base.img"));
    await assert.rejects(ops.resetImage(P, plan));
    assert.equal(readFileSync(join(imgDir, "work.img"), "utf8"), "MINE");
    assert.ok(!existsSync(join(imgDir, "work.building.img")));
  });

  test("turning time travel back on starts its history afresh", async () => {
    image("main", null);
    await registry({ d: { image: "main", pitr: true } });
    await snaps.takeSnapshot(P, "main", "stop");
    await store.ensureWalDisk(P, "main");
    await ops.setDb("d", { pitr: false });
    assert.equal(snaps.snapshots(P, "main").length, 1, "turning it off keeps the history");
    await ops.setDb("d", { pitr: true });
    assert.equal(snaps.snapshots(P, "main").length, 0);
    assert.ok(!existsSync(store.walDisk(P, "main")));
  });

  test("a second restore into the same name stops before touching anything", async () => {
    image("main", null);
    await registry({ d: { image: "main", pitr: true } });
    await snaps.takeSnapshot(P, "main", "stop");
    writeFileSync(`${store.imagePath(P, "taken")}.lock`, "1");
    await assert.rejects(ops.restoreTo(P, "d", null, "taken"), /already running/);
    assert.ok(existsSync(`${store.imagePath(P, "taken")}.lock`), "the other restore's lock stays");
  });

  test("a live process that isn't our guest doesn't count as one", async () => {
    const { readInstance } = await import("../src/guest.ts");
    const dir = join(home, "run", "fake");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "instance.json"),
      JSON.stringify({ id: "fake", project: P, image: "x", port: 1, pid: process.pid, pitr: false, user: "dev", db: "devdb" }),
    );
    assert.equal(await readInstance("fake"), null);
  });

  test("dbHistory: stretches know whether their image still exists; recent leaves out deleted ones", async () => {
    image("a", null);
    image("b", "a");
    image("c", "a");
    await registry({ d: { image: "c" } });
    await ops.setDb("d", { image: "b" });
    await ops.setDb("d", { image: "c" });
    await store.removeImage(P, "b");
    const h = await ops.dbHistory("d");
    assert.deepEqual(
      h.stretches.map((s) => [s.image, s.exists]),
      [
        ["c", true],
        ["b", false],
        ["c", true],
      ],
    );
    assert.deepEqual(
      h.recent.map((r) => r.image),
      [],
    );
    assert.equal(h.previous, "b");
  });
});
