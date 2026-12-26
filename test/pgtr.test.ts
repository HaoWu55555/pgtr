import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

import { findNode } from "../src/guest.ts";
import { pgTimestamp, pickSnapshot } from "../src/pitr.ts";
import { type Snapshot, prunePlan } from "../src/snapshots.ts";
import { type Db, freeInternalPort } from "../src/store.ts";
import { parseDuration, parseTime, waitFor } from "../src/util.ts";

const now = new Date("2026-12-02T12:00:00Z");
const snap = (iso: string): Snapshot => ({ name: iso, path: `/x/${iso}.img`, takenAt: iso, reason: "stop" });

describe("parseTime", () => {
  test("relative", () => {
    assert.equal(parseTime("20 min ago", now).toISOString(), "2026-12-02T11:40:00.000Z");
    assert.equal(parseTime("2h ago", now).toISOString(), "2026-12-02T10:00:00.000Z");
    assert.equal(parseTime("3 days ago", now).toISOString(), "2026-11-29T12:00:00.000Z");
    assert.equal(parseTime("90s ago", now).toISOString(), "2026-12-02T11:58:30.000Z");
  });
  test("local and ISO", () => {
    assert.equal(parseTime("2026-12-02 14:30").getTime(), new Date(2026, 11, 2, 14, 30).getTime());
    assert.equal(parseTime("2026-12-02T06:30:00Z").toISOString(), "2026-12-02T06:30:00.000Z");
  });
  test("rejects nonsense", () => {
    assert.throws(() => parseTime("yesterday-ish"));
  });
});

test("parseDuration", () => {
  assert.equal(parseDuration("14d"), 14 * 86_400_000);
  assert.equal(parseDuration("36h"), 36 * 3_600_000);
  assert.equal(parseDuration("90m"), 90 * 60_000);
  assert.throws(() => parseDuration("2w"));
});

describe("pickSnapshot", () => {
  const snaps = [snap("2026-12-01T08:00:00Z"), snap("2026-12-01T18:00:00Z"), snap("2026-12-02T09:00:00Z")];
  test("newest at or before the target", () => {
    assert.equal(pickSnapshot(snaps, new Date("2026-12-01T20:00:00Z"))?.takenAt, "2026-12-01T18:00:00Z");
    assert.equal(pickSnapshot(snaps, new Date("2026-12-01T18:00:00Z"))?.takenAt, "2026-12-01T18:00:00Z");
  });
  test("none before the target", () => {
    assert.equal(pickSnapshot(snaps, new Date("2026-12-01T07:00:00Z")), null);
  });
  test("no target: the newest", () => {
    assert.equal(pickSnapshot(snaps, null)?.takenAt, "2026-12-02T09:00:00Z");
  });
});

describe("prunePlan", () => {
  const day = 86_400_000;
  const snaps = [snap("2026-11-25T12:00:00Z"), snap("2026-11-28T12:00:00Z"), snap("2026-12-01T12:00:00Z")];
  test("drops snapshots past retention, but not the one the window's start restores from", () => {
    assert.deepEqual(
      prunePlan(snaps, now.getTime(), 3 * day).map((s) => s.takenAt),
      ["2026-11-25T12:00:00Z"],
    );
  });
  test("work since a long-idle start stays restorable after the next stop", () => {
    const idle = [snap("2026-11-24T18:00:00Z"), snap("2026-12-02T12:00:00Z")];
    const gone = prunePlan(idle, now.getTime(), 3 * day);
    const kept = idle.filter((s) => !gone.includes(s));
    assert.equal(pickSnapshot(kept, new Date("2026-12-02T10:00:00Z"))?.takenAt, "2026-11-24T18:00:00Z");
  });
  test("always keeps the newest snapshot", () => {
    assert.deepEqual(
      prunePlan(snaps, now.getTime(), 0).map((s) => s.takenAt),
      ["2026-11-25T12:00:00Z", "2026-11-28T12:00:00Z"],
    );
  });
  test("keeps everything inside the window", () => {
    assert.deepEqual(prunePlan(snaps, now.getTime(), 10 * day), []);
  });
});

test("waitFor stops at its deadline however slow each check is", async () => {
  const started = Date.now();
  const ok = await waitFor(() => new Promise<boolean>((done) => setTimeout(() => done(false), 300)), 1);
  assert.equal(ok, false);
  assert.ok(Date.now() - started < 1_800, `took ${Date.now() - started} ms`);
});

test("waitFor returns as soon as the check passes", async () => {
  let calls = 0;
  assert.equal(await waitFor(() => ++calls === 3, 5), true);
  assert.equal(calls, 3);
});

test("freeInternalPort skips the ones in use", async () => {
  const db = (name: string, internal: number): Db => ({ name, project: "p", port: 1, internal, image: "i", pitr: false });
  assert.equal(await freeInternalPort({}), 39000);
  assert.equal(await freeInternalPort({ a: db("a", 39000), b: db("b", 39001), c: db("c", 39003) }), 39002);
  assert.equal(await freeInternalPort({ a: db("a", 39000) }, async (p) => p === 39001), 39002);
});

test("pgTimestamp", () => {
  assert.equal(pgTimestamp(new Date("2026-12-02T01:42:37Z")), "2026-12-02 01:42:37.000+00");
});

describe("guest helpers", async () => {
  const { forGuest, guestExec } = await import("../src/guest.ts");
  const { shellQuote } = await import("../src/util.ts");
  test("forGuest points the Mac's loopback at 10.0.2.2 and leaves other hosts alone", () => {
    assert.equal(forGuest("postgres://u:p@localhost:5432/d"), "postgres://u:p@10.0.2.2:5432/d");
    assert.equal(forGuest("postgresql://u@127.0.0.1/d"), "postgresql://u@10.0.2.2/d");
    assert.equal(forGuest("postgres://db.example.com:5432/d"), "postgres://db.example.com:5432/d");
  });
  test("shellQuote survives quotes", async () => {
    const { execFileSync } = await import("node:child_process");
    for (const word of ["plain", "it's", "a b", "$HOME", "'"])
      assert.equal(execFileSync("sh", ["-c", `printf %s ${shellQuote(word)}`], { encoding: "utf8" }), word);
  });
  test("guestExec refuses a guest that isn't running", async () => {
    await assert.rejects(guestExec("no-such-guest", "true"), /isn't running/);
  });
});

test("toolMajor reads a client tool's major version", async () => {
  const { toolMajor } = await import("../src/build.ts");
  assert.equal(toolMajor("pg_restore (PostgreSQL) 18.1"), 18);
  assert.equal(toolMajor("pg_dump (PostgreSQL) 16.4 (Homebrew)"), 16);
  assert.equal(toolMajor(""), 0);
});

test("the guests run on this Node, or on PGTR_NODE when that is Node 24 or newer", async () => {
  const { PGTR_NODE, UNKERNEL_NODE } = process.env;
  const dir = mkdtempSync(join(tmpdir(), "pgtr-node-"));
  const old = join(dir, "node");
  writeFileSync(old, "#!/bin/sh\necho v22.23.2\n");
  chmodSync(old, 0o755);
  try {
    delete process.env.PGTR_NODE;
    delete process.env.UNKERNEL_NODE;
    assert.equal((await findNode())[0], process.execPath);
    process.env.UNKERNEL_NODE = old;
    await assert.rejects(findNode(), /UNKERNEL_NODE is .*Node v22\.23\.2/);
    process.env.PGTR_NODE = process.execPath;
    assert.equal((await findNode())[0], process.execPath);
    process.env.PGTR_NODE = join(dir, "none");
    await assert.rejects(findNode(), /PGTR_NODE is .*doesn't run/);
  } finally {
    for (const [name, value] of Object.entries({ PGTR_NODE, UNKERNEL_NODE }))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    rmSync(dir, { recursive: true, force: true });
  }
});
