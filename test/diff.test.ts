/** pgtr diff's comparisons, without guests: schema text, row counts, rows by key and without. */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { compareCounts, compareRows, formatCounts, formatRows, normalizeSchema, resolveTable, unifiedDiff } from "../src/diff.ts";

describe("schema", () => {
  const dump = (key: string, extra = "") => `--
-- PostgreSQL database dump
--

\\restrict ${key}

-- Dumped from database version 18.7
SET statement_timeout = 0;
SELECT pg_catalog.set_config('search_path', '', false);

--
-- Name: users; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.users (
    id integer NOT NULL${extra}
);



\\unrestrict ${key}
`;

  test("what changes on every dump is dropped", () => {
    assert.equal(normalizeSchema(dump("abc")), "CREATE TABLE public.users (\n    id integer NOT NULL\n);\n");
    assert.equal(normalizeSchema(dump("abc")), normalizeSchema(dump("xyz")));
  });

  test("a real change is a unified diff; no change is empty", () => {
    const a = normalizeSchema(dump("k1"));
    const b = normalizeSchema(dump("k2", ",\n    email text"));
    assert.equal(unifiedDiff(a, a, "a", "b"), "");
    const out = unifiedDiff(a, b, "a: before", "b: after");
    assert.match(out, /^--- a: before\n\+\+\+ b: after\n/);
    assert.match(out, /^- {4}id integer NOT NULL$/m);
    assert.match(out, /^\+ {4}id integer NOT NULL,$/m);
    assert.match(out, /^\+ {4}email text$/m);
  });
});

describe("row counts", () => {
  test("changed, only on one side, and the same", () => {
    const a = new Map([
      ["public.orders", 100],
      ["public.users", 5],
      ["public.old", 3],
    ]);
    const b = new Map([
      ["public.orders", 1100],
      ["public.users", 5],
      ["public.new", 0],
    ]);
    const result = compareCounts(a, b);
    assert.deepEqual(result.changed, [
      { table: "public.new", a: null, b: 0 },
      { table: "public.old", a: 3, b: null },
      { table: "public.orders", a: 100, b: 1100 },
    ]);
    assert.equal(result.same, 1);
    const text = formatCounts(result);
    assert.match(text, /public\.orders {2}100 → 1,100 {3}\+1,000/);
    assert.match(text, /public\.old {5}only in a \(3 rows\)/);
    assert.match(text, /3 table\(s\) changed, 1 the same — a count doesn't see updates/);
  });

  test("all the same says so", () => {
    const counts = new Map([["public.users", 5]]);
    assert.match(formatCounts(compareCounts(counts, counts)), /every table has the same count: 1 the same/);
  });

  test("a drop shows as a negative change", () => {
    assert.match(formatCounts(compareCounts(new Map([["s.t", 10]]), new Map([["s.t", 7]]))), /10 → 7 {3}-3/);
  });
});

describe("resolveTable", () => {
  const tables = ["public.orders", "public.users", "gea.users"];
  test("qualified, or a name in one schema", () => {
    assert.equal(resolveTable(tables, "gea.users"), "gea.users");
    assert.equal(resolveTable(tables, "orders"), "public.orders");
  });
  test("ambiguous or missing names fail with what to do", () => {
    assert.throws(() => resolveTable(tables, "users"), /several schemas: public\.users, gea\.users/);
    assert.throws(() => resolveTable(tables, "nope"), /no table 'nope'/);
  });
});

describe("rows", () => {
  test("by key: added, removed, changed", () => {
    const a = new Map([
      ["1", "h1"],
      ["2", "h2"],
      ["3", "h3"],
    ]);
    const b = new Map([
      ["1", "h1"],
      ["2", "hX"],
      ["4", "h4"],
    ]);
    const d = compareRows(a, b, true);
    assert.deepEqual(d, { added: ["4"], removed: ["3"], changed: ["2"], keyed: true });
    assert.equal(formatRows("public.t", d, null), "public.t\n  1 added: 4\n  1 removed: 3\n  1 changed: 2");
  });

  test("without a key, rows are a multiset: duplicates count, a change is removed + added", () => {
    const a = new Map([
      ["0", "x"],
      ["1", "x"],
      ["2", "y"],
    ]);
    const b = new Map([
      ["0", "x"],
      ["1", "z"],
      ["2", "y"],
    ]);
    const d = compareRows(a, b, false);
    assert.deepEqual([d.added, d.removed, d.changed], [["z"], ["x"], []]);
    assert.equal(formatRows("public.t", d, "no common primary key"), "public.t (no common primary key)\n  1 added\n  1 removed");
  });

  test("the same, and long key lists are cut", () => {
    const same = new Map([["1", "h"]]);
    assert.equal(formatRows("t", compareRows(same, same, true), null), "t\n  every row is the same");
    const b = new Map(Array.from({ length: 12 }, (_, i) => [String(i), "h"]));
    assert.match(formatRows("t", compareRows(new Map(), b, true), null), /12 added: 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, …/);
  });
});
