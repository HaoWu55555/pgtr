import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";

// The store is read from PGTR_HOME when the modules load, so it's set before importing them.
const home = mkdtempSync(join(tmpdir(), "pgtr-ui-"));
process.env.PGTR_HOME = home;
const images = join(home, "projects", "t", "images");
mkdirSync(images, { recursive: true });
const meta = (parent: string | null) =>
  JSON.stringify({ parent, parentBuilt: null, createdAt: "2026-12-01T00:00:00Z", via: parent ? "branch" : "create", user: "dev", db: "devdb" });
writeFileSync(join(images, "base.img"), "x");
writeFileSync(join(images, "base.json"), meta(null));
writeFileSync(join(images, "work.img"), "x");
writeFileSync(join(images, "work.json"), meta("base"));
writeFileSync(join(images, "spare.img"), "x");
writeFileSync(join(images, "spare.json"), meta("base"));
writeFileSync(join(home, "dbs.json"), JSON.stringify({ "t-dev": { name: "t-dev", project: "t", port: 25999, internal: 39999, image: "work", pitr: true } }));

const { createUi } = await import("../src/ui/server.ts");
const { readJournal } = await import("../src/journal.ts");
const listeners = new Set<(line: string) => void>();
const broadcast = (line: string) => {
  for (const l of listeners) l(line);
};
writeFileSync(join(home, "daemon.log"), "10:00:00  one\n10:00:01  two\n");

let base = "";
let token = "";
let port = 0;
let close = () => {};

before(async () => {
  // The Host check needs the port up front, so find a free one first.
  const probe = (await import("node:net")).createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const ui = createUi(
    {
      status: () => [],
      wake: async (name) => {
        if (name !== "t-dev") throw new Error(`no database '${name}'`);
      },
      stop: async () => {},
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    port,
  );
  token = ui.token;
  await new Promise<void>((resolve) => ui.server.listen(port, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${port}`;
  close = () => ui.server.close();
});
after(() => close());

const call = (path: string, init: RequestInit & { headers?: Record<string, string> } = {}) =>
  fetch(`${base}${path}`, { ...init, headers: { "x-pgtr-token": token, ...init.headers } });
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  call(path, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", ...headers } });

describe("access", () => {
  test("the page carries the token", async () => {
    const html = await (await fetch(`${base}/`)).text();
    assert.ok(html.includes(token));
    assert.ok(!html.includes("__PGTR_TOKEN__"));
  });
  test("API calls need the token", async () => {
    assert.equal((await fetch(`${base}/api/overview`)).status, 403);
    assert.equal((await call("/api/overview", { headers: { "x-pgtr-token": "nope" } })).status, 403);
    assert.equal((await call("/api/overview")).status, 200);
  });
  test("another site's Origin is refused", async () => {
    assert.equal((await call("/api/overview", { headers: { origin: "https://evil.example" } })).status, 403);
    assert.equal((await call("/api/overview", { headers: { origin: `http://localhost:${port}` } })).status, 200);
  });
  test("a rebound Host is refused, even for the page", async () => {
    const res = await new Promise<number>((resolve) => {
      import("node:http").then((http) =>
        http.get({ host: "127.0.0.1", port, path: "/", headers: { host: "evil.example" } }, (r) => resolve(r.statusCode ?? 0)),
      );
    });
    assert.equal(res, 403);
  });
  test("health lists problems for the banner", async () => {
    const issues = (await (await call("/api/health")).json()) as { level: string; title: string }[];
    assert.ok(issues.some((i) => i.level === "error" && /no OS layer/.test(i.title)));
  });
  test("no other site can frame the page", async () => {
    const res = await fetch(`${base}/`);
    assert.equal(res.headers.get("x-frame-options"), "DENY");
    assert.match(res.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  });
  test("the event stream needs the token too", async () => {
    assert.equal((await fetch(`${base}/api/events`)).status, 403);
  });
});

describe("routes", () => {
  test("overview lists the registered databases", async () => {
    const o = (await (await call("/api/overview")).json()) as { dbs: { name: string; state: string; url: string }[]; projects: string[] };
    assert.deepEqual(o.projects, ["t"]);
    assert.equal(o.dbs[0]?.name, "t-dev");
    assert.equal(o.dbs[0]?.state, "stopped");
    assert.equal(o.dbs[0]?.url, "postgresql://dev@127.0.0.1:25999/devdb");
  });
  test("images come as a tree with who serves them", async () => {
    const rows = (await (await call("/api/images?project=t")).json()) as { name: string; treeParent: string | null; dbs: string[] }[];
    const work = rows.find((r) => r.name === "work");
    assert.equal(work?.treeParent, "base");
    assert.deepEqual(work?.dbs, ["t-dev"]);
  });
  test("pin writes the lineage file", async () => {
    assert.equal((await post("/api/pin", { project: "t", image: "spare", pinned: true })).status, 200);
    assert.equal(JSON.parse(readFileSync(join(images, "spare.json"), "utf8")).pinned, true);
  });
  test("delete needs the name typed back", async () => {
    const res = await post("/api/rm", { project: "t", image: "spare", confirm: "nope" });
    assert.equal(res.status, 400);
    assert.ok(existsSync(join(images, "spare.img")));
  });
  test("an image a database serves can't be deleted", async () => {
    const res = await post("/api/rm", { project: "t", image: "work", confirm: "work" });
    assert.equal(res.status, 400);
    assert.match(((await res.json()) as { error: string }).error, /t-dev/);
  });
  test("delete with the name typed back removes it", async () => {
    assert.equal((await post("/api/rm", { project: "t", image: "spare", confirm: "spare" })).status, 200);
    assert.ok(!existsSync(join(images, "spare.img")));
  });
  test("a database's history works before its journal exists", async () => {
    const h = (await (await call("/api/dbhistory?db=t-dev")).json()) as { stretches: { image: string; from: string | null }[]; marks: unknown[] };
    assert.deepEqual(
      h.stretches.map((st) => [st.image, st.from]),
      [["work", null]],
    );
    assert.deepEqual(h.marks, []);
  });
  test("going back needs an earlier image", async () => {
    const res = await post("/api/back", { db: "t-dev" });
    assert.equal(res.status, 400);
    assert.match(((await res.json()) as { error: string }).error, /nothing to go back to/);
  });
  test("the page's branch and reset mean the image, also when a database has its name", async () => {
    const registry = join(home, "dbs.json");
    const before = readFileSync(registry, "utf8");
    writeFileSync(join(images, "twin.img"), "TWIN");
    writeFileSync(join(images, "twin.json"), meta("base"));
    writeFileSync(registry, JSON.stringify({ twin: { name: "twin", project: "t", port: 25997, internal: 39997, image: "work", pitr: false } }));
    try {
      assert.equal((await post("/api/branch", { project: "t", from: "twin", name: "twin-copy" })).status, 200);
      assert.equal(readFileSync(join(images, "twin-copy.img"), "utf8"), "TWIN");
      assert.deepEqual(await (await post("/api/reset", { project: "t", image: "twin" })).json(), { image: "twin", parent: "base" });
    } finally {
      writeFileSync(registry, before);
      for (const n of ["twin", "twin-copy"]) for (const ext of ["img", "json"]) rmSync(join(images, `${n}.${ext}`), { force: true });
    }
  });
  test("a mark on a stopped database with no snapshot is refused", async () => {
    const res = await post("/api/mark", { db: "t-dev", label: "x" });
    assert.equal(res.status, 400);
  });
  test("clean up deletes only what the rule still offers", async () => {
    writeFileSync(join(images, "work-at-1.img"), "x");
    writeFileSync(
      join(images, "work-at-1.json"),
      JSON.stringify({ parent: "work", parentBuilt: null, createdAt: "2026-12-01T00:00:00Z", via: "restore", user: "dev", db: "devdb" }),
    );
    const offered = (await (await call("/api/cleanup?db=t-dev")).json()) as { name: string }[];
    assert.deepEqual(
      offered.map((c) => c.name),
      ["work-at-1"],
    );
    mkdirSync(join(home, "journal"), { recursive: true });
    writeFileSync(
      join(home, "journal", "t-dev.jsonl"),
      `${JSON.stringify({ at: "2026-12-02T00:00:00Z", kind: "serve", image: "work-at-1", prev: "work", why: "restore" })}\n${JSON.stringify({ at: "2026-12-02T01:00:00Z", kind: "serve", image: "work", prev: "work-at-1", why: "back" })}\n`,
    );
    const res = (await (await post("/api/cleanup", { db: "t-dev", images: ["work-at-1"] })).json()) as { deleted: string[] };
    assert.deepEqual(res.deleted, []);
    assert.ok(existsSync(join(images, "work-at-1.img")));
  });
  test("storage sums each project and reads the volume", async () => {
    const s = (await (await call("/api/storage")).json()) as { projects: { project: string; images: number }[]; volume: { free: number; total: number } };
    assert.equal(s.projects[0]?.project, "t");
    assert.ok(s.volume.total > s.volume.free && s.volume.free > 0);
  });
  test("the log route returns the tail of the daemon log", async () => {
    const l = (await (await call("/api/log?lines=1")).json()) as { lines: string[] };
    assert.deepEqual(l.lines, ["10:00:01  two"]);
  });
  test("serving an image from the page journals the switch", async () => {
    assert.equal((await post("/api/checkout", { db: "t-dev", image: "base" })).status, 200);
    const last = readJournal("t-dev").at(-1) as { kind: string; image: string; prev: string; why: string };
    assert.deepEqual([last.kind, last.image, last.prev, last.why], ["serve", "base", "work", "serve"]);
    assert.equal((await post("/api/back", { db: "t-dev" })).status, 200);
  });
  test("wake and stop pass through; an unknown database is an error", async () => {
    assert.equal((await post("/api/db/wake", { name: "t-dev" })).status, 200);
    assert.equal((await post("/api/db/wake", { name: "nope" })).status, 500);
  });
  test("the event stream relays daemon lines", async () => {
    const controller = new AbortController();
    const res = await fetch(`${base}/api/events?token=${token}`, { signal: controller.signal });
    assert.equal(res.headers.get("content-type"), "text/event-stream");
    const reader = res.body!.getReader();
    await reader.read(); // the opening comment
    broadcast("12:00:00  t-dev  running");
    const { value } = await reader.read();
    assert.match(new TextDecoder().decode(value), /data: "12:00:00 {2}t-dev {2}running"/);
    controller.abort();
  });
  test("an oversized body is refused, other methods too", async () => {
    assert.equal((await post("/api/pin", { project: "t", image: "base", pad: "x".repeat(70_000) })).status, 413);
    // A body that keeps coming without a length isn't read to the end: the server answers 413 and
    // closes the connection, so the sender can't go on writing.
    const { request } = await import("node:http");
    const closed = await new Promise<{ status: number | null; error: string | null }>((resolve, reject) => {
      let status: number | null = null;
      let error: string | null = null;
      const req = request(`${base}/api/pin`, { method: "POST", headers: { "x-pgtr-token": token, "content-type": "application/json" } }, (res) => {
        status = res.statusCode ?? null;
        res.resume();
      });
      req.on("error", (e: NodeJS.ErrnoException) => void (error = e.code ?? e.message));
      req.on("close", () => resolve({ status, error }));
      const chunk = "x".repeat(16_384);
      const pump = () => {
        while (!req.destroyed && req.write(chunk));
        if (!req.destroyed) req.once("drain", pump);
      };
      pump();
      setTimeout(() => {
        req.destroy();
        reject(new Error(`the server was still reading after 5 s (status ${status})`));
      }, 5000).unref();
    });
    assert.ok(closed.status === 413 || ["EPIPE", "ECONNRESET"].includes(closed.error ?? ""), JSON.stringify(closed));
    assert.equal((await call("/api/overview", { method: "DELETE" })).status, 405);
  });
  test("a restore with a bad time is a 400 before anything runs", async () => {
    assert.equal((await post("/api/restore", { project: "t", source: "t-dev", to: "not a time" })).status, 400);
  });
  test("bad input is a 400, unknown routes a 404", async () => {
    assert.equal((await post("/api/branch", { project: "t" })).status, 400);
    assert.equal((await post("/api/branch", { project: "../x", from: "base", name: "y" })).status, 400);
    assert.equal((await call("/api/nope")).status, 404);
  });
});
