import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { type JournalEvent, everServed, findMark, imageAt, previousImage, recentlyServed, stretches } from "../src/journal.ts";

const serve = (at: string, image: string, prev: string | null, why = "checkout"): JournalEvent => ({ at, kind: "serve", image, prev, why });
const mark = (at: string, label: string, image: string): JournalEvent => ({ at, kind: "mark", label, image, point: `p-${label}` });

// added on main, restored at 12:00 to an earlier copy, then switched back at 13:00
const events: JournalEvent[] = [
  serve("2026-12-02T09:00:00Z", "main", null, "add"),
  mark("2026-12-02T10:00:00Z", "before backfill", "main"),
  serve("2026-12-02T12:00:00Z", "main-at-0950", "main", "restore"),
  serve("2026-12-02T13:00:00Z", "main", "main-at-0950", "back"),
  mark("2026-12-02T13:30:00Z", "before migrate", "main"),
];

describe("stretches", () => {
  test("one per image served, the first without a start", () => {
    assert.deepEqual(stretches(events, "main"), [
      { image: "main", from: null, to: "2026-12-02T12:00:00Z" },
      { image: "main-at-0950", from: "2026-12-02T12:00:00Z", to: "2026-12-02T13:00:00Z" },
      { image: "main", from: "2026-12-02T13:00:00Z", to: null },
    ]);
  });
  test("a database from before the journal is one open stretch", () => {
    assert.deepEqual(stretches([], "primary"), [{ image: "primary", from: null, to: null }]);
  });
  test("a first switch with a previous image gives that image the time before", () => {
    const list = stretches([serve("2026-12-02T12:00:00Z", "b", "a")], "b");
    assert.deepEqual(
      list.map((s) => s.image),
      ["a", "b"],
    );
    assert.equal(list[0]?.from, null);
  });
});

test("imageAt picks the image served at that moment", () => {
  const list = stretches(events, "main");
  assert.equal(imageAt(list, new Date("2026-12-02T08:00:00Z")), "main");
  assert.equal(imageAt(list, new Date("2026-12-02T12:30:00Z")), "main-at-0950");
  assert.equal(imageAt(list, new Date("2026-12-02T12:00:00Z")), "main-at-0950");
  assert.equal(imageAt(list, new Date("2026-12-02T14:00:00Z")), "main");
});

test("previousImage is what the last switch replaced", () => {
  assert.equal(previousImage(events), "main-at-0950");
  assert.equal(previousImage([serve("2026-12-02T09:00:00Z", "main", null, "add")]), null);
});

test("recentlyServed lists earlier images newest first, once each, not the current one", () => {
  assert.deepEqual(recentlyServed(events, "main"), [{ image: "main-at-0950", until: "2026-12-02T13:00:00Z" }]);
});

describe("findMark", () => {
  test("exact label, then a unique prefix", () => {
    assert.equal((findMark(events, "before backfill") as { label: string }).label, "before backfill");
    assert.equal((findMark(events, "before m") as { label: string }).label, "before migrate");
  });
  test("an ambiguous prefix lists the labels", () => {
    assert.deepEqual(findMark(events, "before"), { ambiguous: ["before migrate", "before backfill"] });
  });
  test("@time names one mark exactly, even when labels repeat", () => {
    const twice = [...events, mark("2026-12-02T14:00:00Z", "before backfill", "main")];
    assert.equal((findMark(twice, "before backfill") as { at: string }).at, "2026-12-02T14:00:00Z");
    assert.equal((findMark(twice, "@2026-12-02T10:00:00Z") as { at: string }).at, "2026-12-02T10:00:00Z");
    assert.equal(findMark(twice, "@2026-12-02T11:11:11Z"), null);
  });
  test("no match is null", () => {
    assert.equal(findMark(events, "nope"), null);
  });
});

test("everServed collects every image any database served", () => {
  const ever = everServed(new Map([["a-dev", events]]));
  assert.ok(ever.has("main") && ever.has("main-at-0950"));
  assert.ok(!ever.has("main-at-1200"));
});
