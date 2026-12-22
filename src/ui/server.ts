/**
 * The browser view, served by the daemon on 127.0.0.1:7433 (PGTR_UI_PORT). Only this machine, and
 * every API call must carry the token minted at daemon start (the page has it) and come from this
 * server's own Host/Origin — otherwise any website could branch or delete through it.
 */

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statfsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import http from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { EndpointStatus } from "../daemon.ts";
import * as ops from "../ops.ts";
import { type Issue, checks } from "../health.ts";
import { history } from "../pitr.ts";
import { retentionMs, snapshots } from "../snapshots.ts";
import { readJournal } from "../journal.ts";
import { DAEMON_LOG, IMAGE_REF, STORE, checkName, defaultBackend, hasImage, imageNames, projects, readRegistry, readWalStat, walDisk } from "../store.ts";
import { UserError } from "../util.ts";

export type UiDeps = {
  status: () => EndpointStatus[];
  /** The daemon's codeRev from when it started, so the banner can say it runs older code. */
  rev?: string;
  wake: (name: string) => Promise<void>;
  stop: (name: string) => Promise<void>;
  /** Calls `listener` with each daemon log line; returns the unsubscribe. */
  subscribe: (listener: (line: string) => void) => () => void;
};

const PAGE = join(dirname(fileURLToPath(import.meta.url)), "page.html");

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const str = (value: unknown, what: string): string => {
  if (typeof value !== "string" || !value) throw new HttpError(400, `${what} is required`);
  return value;
};
const project = (value: unknown) => checkName("project", str(value, "project"));

/** The page names images, so one that shares its name with a database still means the image. */
const pageImage = (p: string, name: string) => (hasImage(p, name) ? `${IMAGE_REF}${name}` : name);

const MAX_BODY = 65_536;

/** A body over MAX_BODY is refused without reading the rest; the 413 then closes the connection. */
const readBody = (req: http.IncomingMessage): Promise<Record<string, unknown>> =>
  new Promise((resolve, reject) => {
    if (Number(req.headers["content-length"] ?? 0) > MAX_BODY) return reject(new HttpError(413, "body too large"));
    let text = "";
    req.setEncoding("utf8");
    const onData = (chunk: string) => {
      text += chunk;
      if (text.length <= MAX_BODY) return;
      req.off("data", onData);
      req.pause();
      reject(new HttpError(413, "body too large"));
    };
    req.on("data", onData);
    req.on("end", () => {
      try {
        resolve(text ? (JSON.parse(text) as Record<string, unknown>) : {});
      } catch {
        reject(new HttpError(400, "body must be JSON"));
      }
    });
    req.on("error", reject);
  });

const tail = async (file: string, lines: number) => (await readFile(file, "utf8").catch(() => "")).trimEnd().split("\n").slice(-lines);

const storage = () => {
  const sum = (paths: string[]) => paths.reduce((total, p) => total + ops.allocated(p), 0);
  const perProject = projects().map((p) => {
    const images = imageNames(p);
    return {
      project: p,
      images: images.length,
      imageBytes: sum(images.map((i) => join(STORE, "projects", p, "images", `${i}.img`))),
      snapshotBytes: sum(images.flatMap((i) => snapshots(p, i).map((s) => s.path))),
      walBytes: sum(images.map((i) => walDisk(p, i)).filter((d) => existsSync(d))),
    };
  });
  const fs = statfsSync(STORE);
  return { store: STORE, projects: perProject, volume: { free: fs.bavail * fs.bsize, total: fs.blocks * fs.bsize } };
};

export const createUi = (deps: UiDeps, port: number) => {
  const token = randomUUID();
  let healthCache: { at: number; issues: Issue[] } | null = null;
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const origins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);

  const api = async (method: string, path: string, query: URLSearchParams, req: http.IncomingMessage): Promise<unknown> => {
    const body = method === "POST" ? await readBody(req) : {};
    const route = `${method} ${path}`;
    switch (route) {
      case "GET /api/overview": {
        const live = new Map(deps.status().map((e) => [e.name, e]));
        const dbs = Object.values(readRegistry()).map((d) => {
          const lastServe =
            readJournal(d.name)
              .filter((e) => e.kind === "serve")
              .at(-1) ?? null;
          const back = lastServe && "prev" in lastServe && lastServe.prev && hasImage(d.project, lastServe.prev) ? lastServe.prev : null;
          return {
            ...d,
            backend: d.backend ?? defaultBackend(),
            state: live.get(d.name)?.state ?? "stopped",
            connections: live.get(d.name)?.connections ?? 0,
            url: ops.urlOf(d),
            lastServe,
            back,
          };
        });
        return { store: STORE, projects: projects(), dbs, retentionDays: retentionMs() / 86_400_000, idleMin: Number(process.env.PGTR_IDLE_MIN ?? 15) };
      }
      case "GET /api/images":
        return ops.listImages(project(query.get("project")));
      case "GET /api/history": {
        const p = project(query.get("project"));
        const { image } = ops.imageOf(p, pageImage(p, str(query.get("image"), "image")));
        return { image, ...(await history(p, image)), wal: readWalStat(p, image), retentionDays: retentionMs() / 86_400_000 };
      }
      case "GET /api/dbhistory":
        return ops.dbHistory(str(query.get("db"), "db"));
      case "GET /api/cleanup":
        return ops.unservedRestores(str(query.get("db"), "db"));
      case "POST /api/cleanup": {
        const db = str(body.db, "db");
        const wanted = new Set(Array.isArray(body.images) ? body.images.filter((n): n is string => typeof n === "string") : []);
        // Only what the rule still offers now, so a stale page can't delete something since served.
        const plan = (await ops.unservedRestores(db)).filter((c) => wanted.has(c.name));
        const project = readRegistry()[db]!.project;
        for (const c of plan) await ops.deleteImage(project, c.name);
        return { deleted: plan.map((c) => c.name) };
      }
      case "POST /api/mark":
        return ops.mark(str(body.db, "db"), str(body.label, "label"));
      case "POST /api/back":
        return ops.serveBack(str(body.db, "db"));
      case "GET /api/health": {
        // The checks spawn Node to test JSPI; the page asks on every refresh, so they're cached a little.
        if (!healthCache || Date.now() - healthCache.at > 30_000) healthCache = { at: Date.now(), issues: await checks(deps.status(), deps.rev) };
        return healthCache.issues;
      }
      case "GET /api/storage":
        return storage();
      case "GET /api/gc":
        return ops.gcPlan(project(query.get("project")), query.get("older") ?? "14d");
      case "GET /api/log":
        return { lines: await tail(DAEMON_LOG, Number(query.get("lines") ?? 300)) };
      case "POST /api/db/wake":
        await deps.wake(str(body.name, "name"));
        return { ok: true };
      case "POST /api/db/stop":
        await deps.stop(str(body.name, "name"));
        return { ok: true };
      case "POST /api/branch": {
        const p = project(body.project);
        return ops.branchImage(p, pageImage(p, str(body.from, "from")), str(body.name, "name"));
      }
      case "POST /api/checkout": {
        const db = await ops.setDb(str(body.db, "db"), { image: str(body.image, "image") }, typeof body.why === "string" ? body.why : "serve");
        return { db: db.name, image: db.image };
      }
      case "POST /api/pin":
        await ops.setPinned(project(body.project), str(body.image, "image"), body.pinned === true);
        return { ok: true };
      case "POST /api/rm": {
        const image = str(body.image, "image");
        if (body.confirm !== image) throw new HttpError(400, "type the image's name to confirm");
        await ops.deleteImage(project(body.project), image);
        return { deleted: image };
      }
      case "POST /api/reset": {
        const p = project(body.project);
        const plan = ops.resetPlan(p, pageImage(p, str(body.image, "image")));
        await ops.resetImage(p, plan);
        return { image: plan.image, parent: plan.parent };
      }
      case "POST /api/gc": {
        const p = project(body.project);
        const plan = await ops.gcPlan(p, typeof body.older === "string" ? body.older : "14d");
        return ops.gcRun(
          p,
          plan.map((s) => s.name),
        );
      }
      case "POST /api/restore": {
        const p = project(body.project);
        const to = typeof body.to === "string" ? new Date(body.to) : null;
        if (to && Number.isNaN(to.getTime())) throw new HttpError(400, "bad time");
        const mark = typeof body.mark === "string" && body.mark ? body.mark : undefined;
        const done = await ops.restoreTo(p, str(body.source, "source"), mark ? null : to, typeof body.as === "string" && body.as ? body.as : undefined, mark);
        return { image: done.image, source: done.source, db: done.db?.name ?? null, newest: done.newest, when: done.when };
      }
      default:
        throw new HttpError(404, `no route ${route}`);
    }
  };

  const events = (res: http.ServerResponse) => {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
    res.write(": pgtr\n\n");
    const unsubscribe = deps.subscribe((line) => res.write(`data: ${JSON.stringify(line)}\n\n`));
    const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
    res.on("close", () => {
      clearInterval(ping);
      unsubscribe();
    });
  };

  const server = http.createServer((req, res) => {
    const send = (status: number, body: unknown, type = "application/json") => {
      // Another site can't frame the page and trick a click on Reset or Serve.
      res.writeHead(status, {
        "content-type": type,
        "cache-control": "no-store",
        "x-frame-options": "DENY",
        "content-security-policy": "frame-ancestors 'none'",
        // The rest of an oversized body is never read, so the connection can't be reused.
        ...(status === 413 ? { connection: "close" } : {}),
      });
      res.end(type === "application/json" ? JSON.stringify(body) : String(body));
    };
    if (!hosts.has(req.headers.host ?? "")) return send(403, { error: "forbidden" });
    const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
    const origin = req.headers.origin;
    if (origin && !origins.has(origin)) return send(403, { error: "forbidden" });

    if (req.method === "GET" && url.pathname === "/") return send(200, readFileSync(PAGE, "utf8").replace("__PGTR_TOKEN__", token), "text/html; charset=utf-8");
    if (!url.pathname.startsWith("/api/")) return send(404, { error: "not found" });
    const given = url.pathname === "/api/events" ? url.searchParams.get("token") : req.headers["x-pgtr-token"];
    if (given !== token) return send(403, { error: "forbidden" });
    if (url.pathname === "/api/events") return events(res);
    if (req.method !== "GET" && req.method !== "POST") return send(405, { error: "method not allowed" });

    api(req.method, url.pathname, url.searchParams, req).then(
      (body) => send(200, body),
      (error: unknown) => {
        const status = error instanceof HttpError ? error.status : error instanceof UserError ? 400 : 500;
        send(status, { error: error instanceof Error ? error.message : String(error) });
      },
    );
  });

  return { server, token };
};

/** Listens on 127.0.0.1; resolves to null (and the daemon carries on without a page) when the port is taken. */
export const startUi = (deps: UiDeps, port: number): Promise<http.Server | null> =>
  new Promise((resolve) => {
    const { server } = createUi(deps, port);
    server.once("error", () => resolve(null));
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
