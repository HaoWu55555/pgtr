/**
 * Owns every registered database's port and runs its guest only while something uses it.
 *
 * Each database has a listener on its public port. The first connection boots the guest behind
 * it on an internal port and relays bytes both ways; after PGTR_IDLE_MIN minutes (default 15)
 * with no connection the guest stops (and a PITR database is snapshotted).
 *
 *   STOPPED ─connect→ STARTING ─ready→ RUNNING ─idle→ STOPPING ─exited→ STOPPED
 *   any ─pause (branch/reset/restore)→ PAUSED ─resume→ STOPPED
 *
 * Connections that arrive while a guest starts, stops or is paused wait and go through once it
 * can serve them. The CLI talks to it over HTTP on a unix socket. Guests are separate processes
 * recorded under run/<id>/, so a restarted daemon adopts them.
 */

import { appendFileSync, existsSync, statSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { rename, rm } from "node:fs/promises";

import { daemonUp } from "./client.ts";
import { type Instance, readInstance, startInstance, stopInstance } from "./guest.ts";
import { allJournals, trimJournal } from "./journal.ts";
import { retentionMs } from "./snapshots.ts";
import { DAEMON_LOG, DAEMON_SOCK, type Db, portRetrySec, readRegistry } from "./store.ts";
import { leftovers, sweep } from "./health.ts";
import { startUi } from "./ui/server.ts";
import { codeRev, isAlive, localTime } from "./util.ts";

type State = "stopped" | "starting" | "running" | "stopping" | "paused";
type Waiter = { resolve: () => void; reject: (error: Error) => void };

type Endpoint = {
  db: Db;
  state: State;
  /** The running guest's process, to notice when it dies on its own. */
  pid: number | null;
  pipes: Set<Pipe>;
  busy: Promise<void> | null;
  waiters: Waiter[];
  idle: ReturnType<typeof setTimeout> | null;
  listener: net.Server | null;
  gone: boolean;
  /** Pauses held (branch, reset, restore…); connections wait until the last is released. */
  pauses: number;
  /** A pause nobody released (its CLI was killed) lapses after this. */
  lease: ReturnType<typeof setTimeout> | null;
  /** The first pause's stop, which later pauses wait for. */
  pausing: Promise<void> | null;
  /** Failed starts in a row, the last error, and when the next try is allowed. */
  failures: number;
  lastError: string | null;
  retryAt: number;
  /** Why its port couldn't be listened on, while it can't; retried until it can. */
  listenError: string | null;
};

type Pipe = { client: net.Socket; upstream: net.Socket | null };

export type EndpointStatus = Db & {
  state: State;
  connections: number;
  listening: boolean;
  listenError: string | null;
  lastError: string | null;
  retryIn: number;
};

/** After two failed starts in a row, wait 10 s, 20 s, 40 s… (at most a minute) before the next. */
export const backoffMs = (failures: number) => (failures < 2 ? 0 : Math.min(60_000, 10_000 * 2 ** (failures - 2)));

const PAUSE_LEASE_MS = 15 * 60_000;

/** What /info answers: which code this daemon runs (codeRev when it started) and its pid. */
export type DaemonInfo = { rev: string; pid: number };

export const runDaemon = async ({ only, idleMin }: { only: Set<string> | null; idleMin: number }) => {
  const IDLE_MS = idleMin * 60_000;
  // The source as this daemon loaded it; after a pull the CLI's own codeRev() differs.
  const info: DaemonInfo = { rev: codeRev(), pid: process.pid };
  const endpoints = new Map<string, Endpoint>();
  const listeners = new Set<(line: string) => void>();
  // The daemon writes its own log, a line at a time, so the file can be rotated under it.
  const say = (message: string) => {
    const line = `${localTime(new Date()).slice(11)}  ${message}`;
    if (process.stdout.isTTY) console.info(line);
    try {
      appendFileSync(DAEMON_LOG, `${line}\n`);
    } catch {
      // A log that can't be written mustn't take the databases down.
    }
    for (const listener of listeners) listener(line);
  };

  /** Hourly: a log over 5 MB moves to daemon.log.1; journal entries past the time-travel window go. */
  const upkeep = async () => {
    try {
      if (existsSync(DAEMON_LOG) && statSync(DAEMON_LOG).size > 5 * 2 ** 20) {
        await rename(DAEMON_LOG, `${DAEMON_LOG}.1`);
        say("log rotated (the previous one is daemon.log.1)");
      }
      const cutoff = new Date(Date.now() - retentionMs() - 86_400_000);
      let trimmed = 0;
      for (const db of allJournals().keys()) trimmed += await trimJournal(db, cutoff);
      if (trimmed) say(`trimmed ${trimmed} journal entr${trimmed === 1 ? "y" : "ies"} past the time-travel window`);
    } catch (error) {
      say(`upkeep failed: ${error instanceof Error ? error.message : error}`);
    }
  };

  /**
   * A guest that died on its own (a crash, killed for memory) leaves its database stopped, so the next
   * connection starts it again. Its connections close by themselves, with its end of them.
   */
  const noticeDeath = (ep: Endpoint) => {
    if (ep.state !== "running" || !ep.pid || isAlive(ep.pid)) return;
    say(`${ep.db.name}  its guest died (pid ${ep.pid}) — the next connection starts it again`);
    ep.state = "stopped";
    ep.pid = null;
    if (ep.idle) clearTimeout(ep.idle);
    ep.idle = null;
  };

  const armIdle = (ep: Endpoint) => {
    if (ep.idle) clearTimeout(ep.idle);
    ep.idle = null;
    if (ep.state !== "running" || ep.pipes.size) return;
    ep.idle = setTimeout(() => {
      ep.idle = null;
      if (ep.state === "running" && !ep.pipes.size) void stopEndpoint(ep, `idle ${idleMin} min`);
    }, IDLE_MS);
  };

  /** `force`: someone asked for it (pgtr up, Wake) — try now, whatever the backoff says. */
  const ensureRunning = async (ep: Endpoint, force = false): Promise<void> => {
    for (;;) {
      if (ep.gone) throw new Error(`${ep.db.name} was removed`);
      noticeDeath(ep);
      if (ep.state === "running") return;
      if (ep.state === "paused") {
        await new Promise<void>((resolve, reject) => ep.waiters.push({ resolve, reject }));
        continue;
      }
      if (ep.state === "starting" || ep.state === "stopping") {
        const wasStarting = ep.state === "starting";
        await ep.busy?.catch(() => {});
        if (wasStarting && (ep.state as State) === "stopped") throw new Error(`${ep.db.name} failed to start`);
        continue;
      }
      if (!force && Date.now() < ep.retryAt)
        throw new Error(
          `${ep.db.name} failed to start ${ep.failures} times in a row (${ep.lastError}); next try in ${Math.ceil((ep.retryAt - Date.now()) / 1000)} s`,
        );
      ep.state = "starting";
      const { db } = ep;
      say(`${db.name}  starting  ${db.project}/${db.image} → internal :${db.internal}`);
      const started = Date.now();
      ep.busy = startInstance({
        id: db.name,
        project: db.project,
        image: db.image,
        port: db.internal,
        cpus: db.cpus,
        mem: db.mem,
        pgOptions: db.pgOptions,
        backend: db.backend,
        pitr: db.pitr,
        quiet: true,
      }).then(
        ({ pid }) => {
          ep.state = "running";
          ep.pid = pid;
          ep.busy = null;
          ep.failures = 0;
          ep.lastError = null;
          ep.retryAt = 0;
          say(`${db.name}  running   in ${((Date.now() - started) / 1000).toFixed(1)}s`);
          armIdle(ep);
        },
        (error: unknown) => {
          ep.state = "stopped";
          ep.busy = null;
          ep.failures++;
          ep.lastError = (error instanceof Error ? error.message : String(error)).split("\n")[0] ?? "unknown";
          ep.retryAt = Date.now() + backoffMs(ep.failures);
          const wait = backoffMs(ep.failures);
          say(
            `${db.name}  FAILED to start — ${error instanceof Error ? error.message.split("\n").slice(0, 3).join(" | ") : error}${wait ? ` · next try in ${wait / 1000} s` : ""}`,
          );
          throw error;
        },
      );
      await ep.busy;
      return;
    }
  };

  const stopEndpoint = async (ep: Endpoint, why: string): Promise<void> => {
    if (ep.state === "starting" || ep.state === "stopping") await ep.busy?.catch(() => {});
    noticeDeath(ep);
    if (ep.state !== "running" && ep.state !== "paused") return;
    const pausing = ep.state === "paused";
    if (ep.idle) clearTimeout(ep.idle);
    ep.idle = null;
    for (const pipe of ep.pipes) {
      pipe.upstream?.destroy();
      pipe.client.destroy();
    }
    if (!pausing) ep.state = "stopping";
    say(`${ep.db.name}  stopping  (${why})`);
    ep.busy = stopInstance(ep.db.name, { quiet: true })
      .then(() => undefined)
      .finally(() => {
        if (!pausing) ep.state = "stopped";
        ep.busy = null;
        say(`${ep.db.name}  stopped${ep.db.pitr ? " · snapshot taken" : ""}`);
      });
    await ep.busy;
  };

  /** A client is paused until its guest serves, so what it sends first waits in the socket. */
  const accept = (ep: Endpoint, client: net.Socket) => {
    client.pause();
    const pipe: Pipe = { client, upstream: null };
    ep.pipes.add(pipe);
    if (ep.idle) clearTimeout(ep.idle);
    ep.idle = null;
    client.on("error", () => client.destroy());
    client.on("close", () => {
      pipe.upstream?.destroy();
      if (ep.pipes.delete(pipe)) armIdle(ep);
    });
    ensureRunning(ep).then(
      () => {
        if (client.destroyed) return;
        const upstream = net.connect({ host: "127.0.0.1", port: ep.db.internal });
        pipe.upstream = upstream;
        upstream.on("error", () => client.destroy());
        upstream.on("close", () => client.destroy());
        upstream.on("connect", () => {
          client.pipe(upstream);
          upstream.pipe(client);
        });
      },
      () => client.destroy(),
    );
  };

  // A port something else holds is tried again on every reload and every portRetrySec() seconds, so the
  // database comes up once it's free; the log says so when the reason changes, not on every try.
  const listen = (ep: Endpoint): Promise<void> =>
    new Promise((resolve) => {
      const server = net.createServer((client) => accept(ep, client));
      server.once("error", (error) => {
        ep.listener = null;
        if (ep.listenError !== error.message) say(`${ep.db.name}  can't listen on :${ep.db.port} — ${error.message} (trying again every ${portRetrySec()} s)`);
        ep.listenError = error.message;
        resolve();
      });
      server.listen(ep.db.port, "127.0.0.1", () => {
        ep.listener = server;
        ep.listenError = null;
        say(`${ep.db.name}  listening on :${ep.db.port}`);
        resolve();
      });
    });

  /** What changes the guest itself: a running one is stopped so the next connection boots the new setup. */
  const guestKey = (db: Db) => JSON.stringify([db.project, db.image, db.internal, db.cpus, db.mem, db.pgOptions, db.pitr, db.backend]);

  const adoptable = (live: Instance, db: Db) =>
    live.port === db.internal &&
    live.image === db.image &&
    live.project === db.project &&
    live.pitr === db.pitr &&
    // Without a backend of its own, a guest from before the default changed keeps running (staleGuest says so).
    (!db.backend || db.backend === (live.backend ?? "unkernel")) &&
    (live.cpus ?? null) === (db.cpus ?? null) &&
    (live.mem ?? null) === (db.mem ?? null) &&
    (live.pgOptions ?? "") === (db.pgOptions ?? "");

  /** Pauses are counted: the first stops the guest, the last release lets waiting connections through. */
  const pause = async (ep: Endpoint) => {
    ep.pauses++;
    if (ep.lease) clearTimeout(ep.lease);
    ep.lease = setTimeout(() => {
      say(`${ep.db.name}  pause lapsed after ${PAUSE_LEASE_MS / 60_000} min — whoever paused it is gone`);
      ep.pauses = 1;
      void resume(ep);
    }, PAUSE_LEASE_MS);
    if (ep.pausing) {
      try {
        await ep.pausing;
      } catch (error) {
        ep.pauses--;
        throw error;
      }
      return;
    }
    if (ep.state === "paused") return;
    ep.pausing = (async () => {
      if (ep.state === "starting" || ep.state === "stopping") await ep.busy?.catch(() => {});
      const wasRunning = ep.state === "running";
      ep.state = "paused";
      try {
        if (wasRunning) await stopEndpoint(ep, "paused");
        else if (await readInstance(ep.db.name)) await stopInstance(ep.db.name, { quiet: true });
      } catch (error) {
        ep.pauses--;
        ep.state = (await readInstance(ep.db.name)) ? "running" : "stopped";
        throw error;
      }
    })();
    try {
      await ep.pausing;
    } finally {
      ep.pausing = null;
    }
  };

  const resume = async (ep: Endpoint) => {
    if (ep.pauses > 0) ep.pauses--;
    if (ep.pauses > 0) return;
    if (ep.lease) clearTimeout(ep.lease);
    ep.lease = null;
    await ep.busy?.catch(() => {});
    if (ep.state === "paused") ep.state = "stopped";
    for (const waiter of ep.waiters.splice(0)) waiter.resolve();
  };

  // One reload at a time: two at once could each build an endpoint for the same database.
  let reloading: Promise<void> = Promise.resolve();
  const reload = () => (reloading = reloading.then(reloadOnce, reloadOnce));
  // In the same queue as reloads, so a retry never races a removal or a port change.
  const retryPortsOnce = async () => {
    for (const ep of endpoints.values()) if (!ep.listener && !ep.gone) await listen(ep);
  };
  const retryPorts = () => (reloading = reloading.then(retryPortsOnce, retryPortsOnce));

  const reloadOnce = async () => {
    const wanted = Object.values(readRegistry()).filter((db) => !only || only.has(db.name));
    const keep = new Set(wanted.map((d) => d.name));
    for (const ep of endpoints.values())
      if (!keep.has(ep.db.name)) {
        ep.gone = true;
        for (const waiter of ep.waiters.splice(0)) waiter.reject(new Error(`${ep.db.name} was removed`));
        if (ep.state === "running" || ep.state === "starting") await stopEndpoint(ep, "removed");
        else if (ep.state === "paused") await stopInstance(ep.db.name, { quiet: true });
        ep.listener?.close();
        endpoints.delete(ep.db.name);
        say(`${ep.db.name}  removed`);
      }
    for (const db of wanted) {
      const ep = endpoints.get(db.name);
      if (ep) {
        if (guestKey(ep.db) !== guestKey(db)) {
          say(`${db.name}  changed (image ${ep.db.image} → ${db.image})`);
          ep.failures = 0;
          ep.lastError = null;
          ep.retryAt = 0;
          if (ep.state === "running" || ep.state === "starting") await stopEndpoint(ep, "changed");
        }
        if (ep.db.port !== db.port) {
          ep.listener?.close();
          ep.listenError = null;
          ep.db = db;
          await listen(ep);
        } else if (!ep.listener) {
          ep.db = db;
          await listen(ep);
        }
        ep.db = db;
        continue;
      }
      const fresh: Endpoint = {
        db,
        state: "stopped",
        pid: null,
        pipes: new Set(),
        busy: null,
        waiters: [],
        idle: null,
        listener: null,
        gone: false,
        pauses: 0,
        lease: null,
        pausing: null,
        failures: 0,
        lastError: null,
        retryAt: 0,
        listenError: null,
      };
      const live = await readInstance(db.name);
      if (live && adoptable(live, db)) {
        fresh.state = "running";
        fresh.pid = live.pid;
        say(`${db.name}  adopted running guest (pid ${live.pid})`);
      } else if (live) {
        say(`${db.name}  restarting its guest behind the daemon (was on :${live.port})`);
        await stopInstance(db.name, { quiet: true });
      }
      endpoints.set(db.name, fresh);
      await listen(fresh);
      armIdle(fresh);
    }
  };

  const noticeDeaths = () => {
    for (const ep of endpoints.values()) noticeDeath(ep);
  };

  const status = (): EndpointStatus[] => {
    noticeDeaths();
    return [...endpoints.values()].map((ep) => ({
      ...ep.db,
      state: ep.state,
      connections: ep.pipes.size,
      listening: !!ep.listener,
      listenError: ep.listenError,
      lastError: ep.lastError,
      retryIn: Math.max(0, ep.retryAt - Date.now()),
    }));
  };

  const shutdown = async (stopGuests: boolean) => {
    for (const ep of endpoints.values()) {
      ep.listener?.close();
      for (const pipe of ep.pipes) pipe.client.destroy();
      if (ep.state === "starting") await ep.busy?.catch(() => {});
      if (stopGuests && (await readInstance(ep.db.name))) await stopInstance(ep.db.name, { quiet: true });
    }
    await rm(DAEMON_SOCK, { force: true });
    say(stopGuests ? "shut down, guests stopped" : "shut down, guests left running for the next daemon to adopt");
    process.exit(0);
  };

  const control = async (path: string): Promise<{ status: number; body: unknown }> => {
    const url = new URL(path, "http://daemon");
    const id = url.searchParams.get("id") ?? "";
    const ep = endpoints.get(id);
    const needEp = () => ep ?? Promise.reject(new Error(`the daemon has no database '${id}'`));
    try {
      switch (url.pathname) {
        case "/status":
          return { status: 200, body: status() };
        case "/info":
          return { status: 200, body: info };
        case "/reload":
          await reload();
          return { status: 200, body: status() };
        case "/warm":
          await ensureRunning(await needEp(), true);
          return { status: 200, body: { ok: true } };
        case "/stop":
          await stopEndpoint(await needEp(), "asked");
          return { status: 200, body: { ok: true } };
        case "/pause":
          await pause(await needEp());
          return { status: 200, body: { ok: true } };
        case "/resume":
          await resume(await needEp());
          return { status: 200, body: { ok: true } };
        case "/shutdown":
          setTimeout(() => void shutdown(url.searchParams.get("guests") === "stop"), 10);
          return { status: 200, body: { ok: true } };
        default:
          return { status: 404, body: { error: `unknown ${url.pathname}` } };
      }
    } catch (error) {
      return { status: 500, body: { error: error instanceof Error ? error.message : String(error) } };
    }
  };

  if (existsSync(DAEMON_SOCK)) {
    if (await daemonUp()) {
      console.error(`a daemon is already running (${DAEMON_SOCK})`);
      process.exit(1);
    }
    await rm(DAEMON_SOCK, { force: true });
  }

  // What interrupted runs left behind goes first; endpoints exist (and adopt their guests) before
  // the CLI can reach the daemon.
  const swept = await sweep(await leftovers());
  if (swept) say(`cleared ${swept} leftover(s) of interrupted runs`);
  await reload();
  const server = http.createServer((req, res) => {
    void control(req.url ?? "/").then(({ status: code, body }) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(DAEMON_SOCK, () => resolve());
  });
  const uiPort = Number(process.env.PGTR_UI_PORT ?? 7433);
  const need = (name: string) => endpoints.get(name) ?? Promise.reject(new Error(`no database '${name}'`));
  const ui = await startUi(
    {
      status,
      rev: info.rev,
      wake: async (name) => ensureRunning(await need(name), true),
      stop: async (name) => stopEndpoint(await need(name), "asked"),
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    uiPort,
  );
  say(`daemon up · idle stop after ${idleMin} min · control ${DAEMON_SOCK}${only ? ` · only ${[...only].join(",")}` : ""}`);
  say(ui ? `browser view on http://127.0.0.1:${uiPort}/` : `browser view off — :${uiPort} is taken (PGTR_UI_PORT moves it)`);
  void upkeep();
  setInterval(() => void upkeep(), 3_600_000).unref();
  setInterval(() => void retryPorts(), portRetrySec() * 1000).unref();
  setInterval(noticeDeaths, 5_000).unref();

  // launchd's stop and Ctrl-C leave guests running; a restarted daemon adopts them.
  process.on("SIGTERM", () => void shutdown(false));
  process.on("SIGINT", () => void shutdown(false));
};
