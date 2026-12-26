#!/usr/bin/env node
/**
 * pgtr — Postgres with git-like branches and time travel, each database a file in an unkernel
 * guest. See README.md.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { createImage, recordBaseline, setup, withGuest } from "./build.ts";
import { agentInstalled, daemon, daemonInfo, daemonOff, daemonOn, daemonRestart, daemonUp, endpoints, ensureDaemon, quiesce, reloadDaemon } from "./client.ts";
import { runDaemon } from "./daemon.ts";
import { type Instance, runningInstances, staleGuest } from "./guest.ts";
import { checks, freeBytes, leftovers, sweep } from "./health.ts";
import * as ops from "./ops.ts";
import { dropJournal } from "./journal.ts";
import { diff } from "./diff.ts";
import { history } from "./pitr.ts";
import {
  type Db,
  DAEMON_LOG,
  IMAGE_REF,
  STORE,
  checkBackend,
  checkName,
  checkNewName,
  defaultBackend,
  hasImage,
  imageNames,
  projects,
  readMeta,
  readRegistry,
  requireDb,
  requireImage,
  updateRegistry,
} from "./store.ts";
import { cleanTutorial, tutorial } from "./tutorial.ts";
import { UserError, ago, codeRev, confirm, fail, haltIfInterrupted, localTime, log, parseTime, run, runInterruptCleanups } from "./util.ts";

const HELP = `
pgtr — Postgres with branches and time travel, each database a file in a Linux guest of its own.

Start here
  pgtr setup [--rebuild] [--packages "<apt packages>"]   build the OS layer (Debian + Postgres 18 + pgvector)
             [--backend vm|unkernel]                     what runs databases by default (unkernel; vm: a native VM)
  pgtr new <db> --port N [--dump <file> | --url <postgres://…> | --from <img>] [--user U --db D] [--no-pitr] [--backend …]
                                                         a database, running, with time travel on
  pgtr tutorial [--yes]                                  time travel, tried out on a throwaway database;
                                                         tutorial clean deletes what one left
  pgtr status                                            the daemon, every database, disk, problems

Images (per project: --project, PGTR_PROJECT, or pgtr.json)
  <img|db>: a database's name means the image it serves; image:<name> always means the image
  pgtr image create <name> [--user U --db D]             an empty cluster (default user/db postgres)
                    [--from <img>] [--dump <file> | --url <postgres://…>] [--run "<cmd>"] [--force]
  pgtr image baseline <img>                              let copies start time travel without an extra boot
  pgtr images [--json]                                 the lineage tree
  pgtr branch <new> --from <img|db>                      copy (pauses a database using it)
  pgtr reset <img|db> [--from <img>] [--yes]             fresh copy of its parent
  pgtr rm <img> [--yes] · pin <img> · unpin <img>
  pgtr gc [--older 14d] [--yes]                          unused images; prunes PITR history past retention
  pgtr run <img|db> -- <command…>                        a throwaway guest; the command gets DATABASE_URL

Databases (a name, a port, the image behind it)
  pgtr db add <name> --port N --image <img> [--cpus N] [--mem MiB] [--pg-options "-c k=v …"] [--pitr]
  pgtr db set <name> [--image <img>] [--port N] [--cpus N] [--mem MiB] [--pg-options …] [--pitr | --no-pitr]
                                                         both: --backend vm|unkernel|default
  pgtr db rm <name> · db back <name>                     back: serve the image it served before
  pgtr dbs [--all] [--json] · url [<db>] · up [<db>…] · down [<db>…]
  pgtr restart [<db>…] [--stale]                         stop and start again (default: the running ones);
                                                         --stale: those on guest code from before an update

Time travel (databases added with --pitr)
  pgtr history <db|img> [--json]                         a database's covers every image it served
  pgtr mark <db> "<label>"                               a moment to come back to exactly
  pgtr restore <db|img> --to "<time>" | --to-mark "<label>" [--as <new>] [--checkout]
                                                         "20 min ago", "2026-12-02 14:30", ISO
  pgtr diff <a> [<b>] [--to "<time>" | --to-mark "<label>"] [--rows <table>]… [--schema-only]
                                                         schema, row counts and (--rows) rows: a then b,
                                                         or <a> at a moment then <a> (or <b>) now

Daemon (owns the ports, starts guests on connect, stops them when idle)
  pgtr daemon on | off | status | restart | run [--only a,b]
                                                         restart: onto the code on disk; guests stay up
  pgtr ui                                                the browser view (http://127.0.0.1:7433, PGTR_UI_PORT)

Health
  pgtr doctor [--fix]                                    what's wrong and how to fix it; --fix clears leftovers
  pgtr reindex <db|img>                                  after an OS layer update changed the sort order (doctor says when)
  pgtr completion zsh                                    eval "$(pgtr completion zsh)" in ~/.zshrc
`.trim();

type Config = { project?: string; migrate?: string };

const findConfig = (): Config => {
  for (let dir = resolve(process.cwd()); ; dir = dirname(dir)) {
    const file = join(dir, "pgtr.json");
    if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8")) as Config;
    if (dirname(dir) === dir) return {};
  }
};

const main = async () => {
  const argv = process.argv.slice(2);
  const dash = argv.indexOf("--");
  const { values, positionals } = parseArgs({
    args: dash >= 0 ? argv.slice(0, dash) : argv,
    options: {
      project: { type: "string" },
      from: { type: "string" },
      dump: { type: "string" },
      url: { type: "string" },
      run: { type: "string" },
      user: { type: "string" },
      db: { type: "string" },
      force: { type: "boolean" },
      yes: { type: "boolean" },
      older: { type: "string" },
      json: { type: "boolean" },
      all: { type: "boolean" },
      port: { type: "string" },
      image: { type: "string" },
      cpus: { type: "string" },
      mem: { type: "string" },
      "pg-options": { type: "string" },
      pitr: { type: "boolean" },
      "no-pitr": { type: "boolean" },
      to: { type: "string" },
      "to-mark": { type: "string" },
      as: { type: "string" },
      checkout: { type: "boolean" },
      only: { type: "string" },
      rebuild: { type: "boolean" },
      packages: { type: "string" },
      fix: { type: "boolean" },
      rows: { type: "string", multiple: true },
      "schema-only": { type: "boolean" },
      stale: { type: "boolean" },
      backend: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: true,
    strict: true,
  });
  const rest = dash >= 0 ? argv.slice(dash + 1) : [];
  const [command, sub, third] = positionals;
  // The daemon handles its own signals (it leaves guests for the next one to adopt).
  if (!(command === "daemon" && sub === "run"))
    for (const signal of ["SIGINT", "SIGTERM"] as const)
      process.on(signal, () => {
        console.error("\ninterrupted — undoing what was half done…");
        void runInterruptCleanups().finally(() => process.exit(130));
      });
  if (values.help || !command) return log(HELP);
  // Branches are APFS clones (cp -c) and the login agent is launchd's; elsewhere the first copy would fail cryptically.
  if (process.platform !== "darwin" && command !== "completion")
    fail(`pgtr runs on macOS for now — it needs APFS clones (cp -c) and launchd. This is ${process.platform}.`);

  const config = findConfig();
  // An empty PGTR_PROJECT (exported but blank) means unset, not a project called "".
  const project = checkName("project", values.project || process.env.PGTR_PROJECT || config.project || "default");
  const arg = (what: string, value = sub) => value ?? fail(`usage: pgtr ${command} <${what}>`);

  const imageOf = (name: string) => ops.imageOf(project, name);
  const q = (images: string[], fn: () => Promise<void>) => quiesce(project, images, fn);
  const urlOf = ops.urlOf;
  const backend = values.backend === undefined || values.backend === "default" ? undefined : checkBackend(values.backend);

  switch (command) {
    case "setup":
      return setup({ rebuild: !!values.rebuild, packages: values.packages?.split(/\s+/).filter(Boolean) ?? [], backend });

    case "image": {
      if (sub === "baseline") {
        const image = arg("image", third);
        requireImage(project, image);
        await q([image], () => recordBaseline(project, image));
        return log(`✓ '${image}': its copies start time travel without a baseline boot`);
      }
      if (sub !== "create") fail("usage: pgtr image create <name> … · pgtr image baseline <img>");
      const name = checkNewName("image", arg("name", third));
      if (values.from) requireImage(project, values.from);
      const from = values.from ? readMeta(project, values.from) : null;
      return createImage({
        project,
        name,
        force: !!values.force,
        user: values.user ?? from?.user ?? "postgres",
        db: values.db ?? from?.db ?? "postgres",
        from: values.from,
        dump: values.dump ? resolve(values.dump) : undefined,
        url: values.url,
        run: values.run,
        backend,
        quiesce: q,
      });
    }

    case "images":
      return cmdImages(project, !!values.json);

    case "branch": {
      const done = await ops.branchImage(project, values.from ?? fail("usage: pgtr branch <new> --from <image|db>"), arg("new image"));
      return log(`'${done.image}' ← '${done.from}'`);
    }

    case "reset": {
      const plan = ops.resetPlan(project, arg("image|db"), values.from);
      if (
        !(await confirm(
          `Replace '${plan.image}' with a fresh copy of '${plan.parent}'? Its data${plan.losesHistory ? " and time-travel history" : ""} are lost`,
          !!values.yes,
        ))
      )
        return log("nothing changed");
      await ops.resetImage(project, plan);
      log(`'${plan.image}' ← fresh copy of '${plan.parent}'`);
      if (plan.db && config.migrate) {
        log(`\n${config.migrate}`);
        await run(["sh", "-c", config.migrate], { env: { DATABASE_URL: urlOf(plan.db) } });
      }
      return;
    }

    case "rm": {
      const plan = ops.deletePlan(project, arg("image"));
      const kids = plan.children.length ? ` (${plan.children.join(", ")} can't reset from it after)` : "";
      if (!(await confirm(`Delete image '${plan.image}'${kids}, with its history? This can't be undone`, !!values.yes))) return log("nothing changed");
      await ops.deleteImage(project, plan.image);
      return log(`deleted '${plan.image}'`);
    }

    case "pin":
    case "unpin": {
      const name = arg("image");
      await ops.setPinned(project, name, command === "pin");
      return log(`'${name}' ${command === "pin" ? "pinned — gc leaves it alone" : "unpinned"}`);
    }

    case "gc":
      return cmdGc(project, values.older ?? "14d", !!values.yes);

    case "run": {
      if (!rest.length) fail("usage: pgtr run <image|db> -- <command…>");
      const { image } = imageOf(arg("image|db"));
      let code = 0;
      await q([image], () =>
        withGuest(project, image, `run-${process.pid}`, async (url, port) => {
          const meta = readMeta(project, image);
          log(`DATABASE_URL=${url}`);
          // libpq tools (psql, pg_dump) read PG*, not DATABASE_URL.
          const env = { DATABASE_URL: url, PGHOST: "127.0.0.1", PGPORT: String(port), PGUSER: meta.user, PGDATABASE: meta.db };
          code = await run(rest, { env, allowFailure: true });
        }),
      );
      process.exitCode = code;
      return;
    }

    case "db":
      return cmdDb(project, sub, third, values);

    case "dbs":
      return cmdDbs(project, !!values.all, !!values.json);

    case "url": {
      if (sub) return log(urlOf(requireDb(sub)));
      // No name: the project's only database, so a repository's scripts can use $(pgtr url).
      const mine = Object.values(readRegistry()).filter((d) => d.project === project);
      if (mine.length === 1) return log(urlOf(mine[0]!));
      return fail(
        mine.length
          ? `project '${project}' has ${mine.length} databases (${mine.map((d) => d.name).join(", ")}) — pgtr url <db>`
          : `project '${project}' has no database — pgtr new <db> --port N`,
      );
    }

    case "up": {
      const names = positionals.slice(1).length
        ? positionals.slice(1)
        : Object.values(readRegistry())
            .filter((d) => d.project === project)
            .map((d) => d.name);
      await ensureDaemon();
      await daemon("/reload");
      for (const name of names) {
        const db = requireDb(name);
        await daemon(`/warm?id=${name}`);
        log(`  ${name}  ${urlOf(db)}`);
      }
      return;
    }

    case "down": {
      const names = positionals.slice(1).length
        ? positionals.slice(1)
        : Object.values(readRegistry())
            .filter((d) => d.project === project)
            .map((d) => d.name);
      if (!(await daemonUp())) return log("the daemon isn't running — nothing is up");
      for (const name of names) {
        await daemon(`/stop?id=${requireDb(name).name}`);
        log(`  ${name}  stopped (wakes on the next connection)`);
      }
      return;
    }

    case "restart": {
      const named = positionals.slice(1).map((name) => requireDb(name).name);
      if (!named.length && !(await daemonUp())) return log("the daemon isn't running — nothing to restart");
      await ensureDaemon();
      await daemon("/reload");
      const running = new Map((await runningInstances()).map((i) => [i.id, i]));
      // --stale looks across projects: an update leaves every project's guests behind.
      let names = named.length
        ? named
        : Object.values(readRegistry())
            .filter((d) => (values.stale || d.project === project) && running.has(d.name))
            .map((d) => d.name);
      if (values.stale) names = names.filter((name) => running.has(name) && staleGuest(running.get(name)!));
      if (!names.length) return log(values.stale ? "every running guest is on the current code" : "nothing is running — pgtr up starts databases");
      for (const name of names) {
        const was = running.has(name);
        if (was) await daemon(`/stop?id=${name}`);
        await daemon(`/warm?id=${name}`);
        log(`  ${name}  ${was ? "restarted" : "started"}  ${urlOf(requireDb(name))}`);
      }
      return;
    }

    case "reindex": {
      const done = await ops.reindex(project, arg("db|image"));
      return log(
        done.databases.length
          ? `reindexed ${done.databases.join(", ")} in '${done.image}' and recorded the new sort order`
          : `'${done.image}' needs no reindex — its sort order matches the OS layer`,
      );
    }

    case "mark": {
      const m = await ops.mark(arg("db"), positionals.slice(2).join(" ") || fail('usage: pgtr mark <db> "<label>"'));
      return log(`marked '${m.label}' on ${sub} (${m.point ? `restore point ${m.point}` : `its stopped state, snapshot ${m.snapshot}`})`);
    }

    case "history": {
      const reg = readRegistry()[arg("db|image")];
      if (reg && reg.project === project && !values.json) return printDbHistory(reg.name);
      const { image } = imageOf(arg("db|image"));
      const h = await history(project, image);
      if (values.json) return log(JSON.stringify(h, null, 2));
      if (!h.snapshots.length) return log(`'${image}' has no time-travel history (pgtr db set <db> --pitr turns it on)`);
      log(`'${image}' can go back to any moment from ${localTime(h.from!)} to ${h.live ? "now" : localTime(h.to!)}`);
      const wal = h.wal
        ? `${h.wal.segments} archived WAL segment(s)${h.wal.bytes ? `, ${(h.wal.bytes / 2 ** 20).toFixed(1)} MB gzipped` : ""}${h.live ? " at the last stop" : ""}`
        : "archive figures come at the next stop";
      log(`  ${h.snapshots.length} snapshot(s), ${wal} · kept ${process.env.PGTR_PITR_DAYS ?? 3} days\n`);
      for (const s of h.snapshots) log(`  ${localTime(s.takenAt)}  ${s.reason}`);
      return;
    }

    case "diff": {
      if (values.to && values["to-mark"]) fail("--to or --to-mark, not both");
      const a = arg("a");
      const at = values.to || values["to-mark"];
      if (!third && !at) fail('usage: pgtr diff <a> <b>, or pgtr diff <db> --to-mark "<label>" | --to "<time>"');
      const older = { name: a, ...(values.to ? { to: parseTime(values.to) } : {}), ...(values["to-mark"] ? { mark: values["to-mark"] } : {}) };
      return diff(project, older, { name: third ?? a }, { rows: values.rows ?? [], schemaOnly: !!values["schema-only"] });
    }

    case "restore": {
      const { db } = imageOf(arg("db|image"));
      if (values.checkout && !db) fail("--checkout needs a database, not an image — pgtr db set <db> --image <restored> after");
      if (values.to && values["to-mark"]) fail("--to or --to-mark, not both");
      const done = await ops.restoreTo(project, arg("db|image"), values.to ? parseTime(values.to) : null, values.as, values["to-mark"]);
      if (values.checkout && db) {
        await ops.setDb(db.name, { image: done.image }, "restore");
        return log(`\n${db.name} now serves '${done.image}' (was '${done.source}', kept)`);
      }
      return log(`\n'${done.image}' is ready.${db ? `  pgtr db set ${db.name} --image ${done.image}   to serve it on :${db.port}` : ""}`);
    }

    case "new": {
      const name = checkNewName("database", arg("db"));
      const port = Number(values.port ?? fail("usage: pgtr new <db> --port N …"));
      if (!Number.isInteger(port) || port < 1 || port > 65535) fail("--port takes a port number");
      if (readRegistry()[name]) fail(`database '${name}' already exists — pgtr status lists them`);
      if (hasImage(project, name)) fail(`image '${name}' already exists — pick another name, or pgtr db add ${name} --port ${port} --image ${name}`);
      // Before the import, which can take many minutes; addDb checks again under the registry lock.
      await ops.requireFreePort(port);
      let parent = values.from;
      if (!parent) {
        // A base kept beside it, so `reset` has something to go back to.
        parent = `${name}-base`;
        await createImage({
          project,
          name: parent,
          force: false,
          user: values.user ?? "postgres",
          db: values.db ?? "postgres",
          dump: values.dump ? resolve(values.dump) : undefined,
          url: values.url,
          backend,
          quiesce: q,
        });
      }
      await ops.branchImage(project, values.from ?? `${IMAGE_REF}${parent}`, name);
      const added = await ops.addDb({ name, project, port, image: name, backend, pitr: !values["no-pitr"] });
      await daemon(`/warm?id=${name}`);
      log(`\n✓ ${name} is running${added.pitr ? " with time travel" : ""}: ${urlOf(added)}`);
      return log(`  it stops after ${process.env.PGTR_IDLE_MIN ?? 15} idle minutes and wakes on the next connection · pgtr ui to see it`);
    }

    case "tutorial":
      if (sub === "clean") return cleanTutorial(!!values.yes);
      if (sub) fail("usage: pgtr tutorial [--yes] · pgtr tutorial clean [--yes]");
      return tutorial(!!values.yes);

    case "status":
      return cmdStatus();

    case "completion":
      if (sub !== "zsh") fail('usage: pgtr completion zsh   (then eval "$(pgtr completion zsh)" in ~/.zshrc)');
      return log(ZSH_COMPLETION);

    case "_complete": {
      // Names for the shell's completion; quiet on any problem so a broken store never breaks typing.
      try {
        if (sub === "dbs") log(Object.keys(readRegistry()).join("\n"));
        else if (sub === "images")
          log(
            projects()
              .flatMap((p) => imageNames(p))
              .join("\n"),
          );
      } catch {
        // nothing to offer
      }
      return;
    }

    case "doctor": {
      const live = (await daemonUp()) ? await endpoints() : null;
      const rev = live ? ((await daemonInfo())?.rev ?? null) : undefined;
      if (values.fix) {
        const left = await leftovers();
        for (const item of left) log(`  cleared ${item.path}  (${item.what})`);
        await sweep(left);
      }
      const issues = await checks(live, rev);
      if (!issues.length)
        return log(
          `all good — ${Object.keys(readRegistry()).length} database(s), daemon ${live ? "running" : "not running"}, ${(freeBytes().free / 2 ** 30).toFixed(0)} GB free`,
        );
      for (const i of issues) log(`${i.level === "error" ? "✗" : "!"} ${i.title}${i.fix ? `\n    fix: ${i.fix}` : ""}`);
      if (issues.some((i) => i.level === "error")) process.exitCode = 1;
      return;
    }

    case "ui": {
      await ensureDaemon();
      const url = `http://127.0.0.1:${process.env.PGTR_UI_PORT ?? 7433}/`;
      log(url);
      return void (await run(["open", url], { allowFailure: true, quiet: true }));
    }

    case "daemon":
      switch (sub ?? "status") {
        case "run":
          return runDaemon({ only: values.only ? new Set(values.only.split(",")) : null, idleMin: Number(process.env.PGTR_IDLE_MIN ?? 15) });
        case "on":
          return daemonOn();
        case "off":
          return daemonOff();
        case "restart": {
          await daemonRestart();
          log(`daemon restarted${agentInstalled() ? " by launchd" : ""} — running databases stayed up; their clients reconnect`);
          const stale = (await runningInstances()).filter((i) => readRegistry()[i.id] && staleGuest(i)).map((i) => i.id);
          if (stale.length) log(`${stale.sort().join(", ")} still run older guest code — pgtr restart --stale restarts them`);
          return;
        }
        case "status": {
          if (!(await daemonUp()))
            return log(
              `daemon: not running${agentInstalled() ? ` (its LaunchAgent should restart it — see ${DAEMON_LOG})` : " — pgtr up starts it, pgtr daemon on starts it at login"}`,
            );
          const info = await daemonInfo();
          log(
            `daemon: running${agentInstalled() ? " · starts at login" : ""} · ${STORE}${info?.rev === codeRev() ? "" : " · older code (pgtr daemon restart)"}\n`,
          );
          const running = await runningByName();
          for (const e of await endpoints())
            log(
              `  ${e.name.padEnd(22)} :${String(e.port).padEnd(6)} ${e.state.padEnd(9)} ${e.project}/${e.image}${e.pitr ? " · pitr" : ""}${onVm(running, e)}${e.connections ? `  (${e.connections} conn)` : ""}${olderCode(running, e.name)}`,
            );
          return;
        }
        default:
          return fail("usage: pgtr daemon on|off|status|restart|run");
      }

    default:
      fail(`unknown command '${command}'\n\n${HELP}`);
  }
};

// --- Databases ------------------------------------------------------------------

type Values = Record<string, string | string[] | boolean | undefined>;

const cmdDb = async (project: string, sub: string | undefined, name: string | undefined, v: Values) => {
  const int = (key: string) => {
    const value = v[key];
    if (value === undefined) return undefined;
    const n = Number(value);
    return Number.isInteger(n) && n > 0 ? n : fail(`--${key} takes a positive whole number`);
  };
  const dbs = readRegistry();
  const portClash = (port: number, self: string) => {
    const other = Object.values(dbs).find((d) => d.port === port && d.name !== self);
    if (other) fail(`:${port} is already ${other.name}'s port`);
  };
  switch (sub) {
    case "add": {
      const added = await ops.addDb({
        name: name ?? fail("usage: pgtr db add <name> --port N --image <img>"),
        project,
        port: int("port") ?? fail("--port is required"),
        image: (v.image as string | undefined) ?? fail("--image is required"),
        cpus: int("cpus"),
        mem: int("mem"),
        pgOptions: v["pg-options"] as string | undefined,
        ...(v.backend && v.backend !== "default" ? { backend: checkBackend(v.backend as string) } : {}),
        pitr: !!v.pitr,
      });
      return log(`${added.name}  :${added.port}  ${project}/${added.image}${added.pitr ? "  · time travel on" : ""}  — starts on the first connection`);
    }
    case "set": {
      const db = requireDb(name ?? fail("usage: pgtr db set <name> …"));
      const change: Partial<Db> = {};
      if (v.image !== undefined) {
        requireImage(db.project, v.image as string);
        change.image = v.image as string;
      }
      const port = int("port");
      if (port !== undefined) {
        portClash(port, db.name);
        change.port = port;
      }
      if (v.cpus !== undefined) change.cpus = int("cpus");
      if (v.mem !== undefined) change.mem = int("mem");
      if (v["pg-options"] !== undefined) change.pgOptions = v["pg-options"] as string;
      if (v.backend !== undefined) change.backend = v.backend === "default" ? undefined : checkBackend(v.backend as string);
      if (v.pitr) change.pitr = true;
      if (v["no-pitr"]) change.pitr = false;
      await ops.setDb(db.name, change);
      return log(
        `${db.name}  ${
          Object.entries(change)
            .map(([k, val]) => `${k}=${val ?? "default"}`)
            .join("  ") || "unchanged"
        }`,
      );
    }
    case "back": {
      const done = await ops.serveBack(name ?? fail("usage: pgtr db back <name>"));
      return log(`${done.db} serves '${done.image}' again (was '${done.was}', kept)`);
    }
    case "rm": {
      const db = requireDb(name ?? fail("usage: pgtr db rm <name>"));
      await updateRegistry((now) => void delete now[db.name]);
      await dropJournal(db.name);
      await reloadDaemon();
      return log(`${db.name} removed (its image '${db.image}' is kept — pgtr rm ${db.image})`);
    }
    default:
      return fail("usage: pgtr db add|set|back|rm <name> …");
  }
};

const cmdDbs = async (project: string, all: boolean, json: boolean) => {
  const live = (await daemonUp()) ? new Map((await endpoints()).map((e) => [e.name, e])) : null;
  const list = Object.values(readRegistry()).filter((d) => all || d.project === project);
  if (json)
    return log(
      JSON.stringify(
        list.map((d) => ({ ...d, state: live?.get(d.name)?.state ?? "stopped", connections: live?.get(d.name)?.connections ?? 0 })),
        null,
        2,
      ),
    );
  if (!list.length) return log(`no databases in project '${project}' — pgtr db add <name> --port N --image <img>`);
  for (const d of list) {
    const e = live?.get(d.name);
    log(
      `  ${d.name.padEnd(22)} :${String(d.port).padEnd(6)} ${(e?.state ?? "stopped").padEnd(9)} ${all ? `${d.project}/` : ""}${d.image}${d.pitr ? " · pitr" : ""}${e?.connections ? `  (${e.connections} conn)` : ""}`,
    );
  }
  if (!live) log("\n(daemon not running — pgtr up starts it)");
};

// --- Images -----------------------------------------------------------------------

const cmdImages = async (project: string, json: boolean) => {
  const rows = await ops.listImages(project);
  if (json)
    return log(
      JSON.stringify(
        rows.map(({ treeParent: _t, bytes: _b, parentRebuilt: _p, ...row }) => row),
        null,
        2,
      ),
    );
  if (!rows.length) return log(`no images in project '${project}' — pgtr image create <name>`);
  const size = (bytes: number) => (bytes >= 2 ** 30 ? `${(bytes / 2 ** 30).toFixed(1)}G` : `${Math.round(bytes / 2 ** 20)}M`);
  const line = (row: ops.ImageRow, depth: number) => {
    const tags = [
      ...row.dbs.map((name) => {
        const db = readRegistry()[name]!;
        return `${name} :${db.port}${row.running ? " up" : ""}`;
      }),
      ...(row.running && !row.dbs.length ? ["open"] : []),
      ...(row.snapshots ? [`${row.snapshots} snapshot${row.snapshots > 1 ? "s" : ""}`] : []),
      ...(row.pinned ? ["pinned"] : []),
      ...(row.restoredTo ? [`as of ${localTime(row.restoredTo)}`] : []),
      ...(row.parentRebuilt ? [`${row.treeParent} rebuilt since`] : []),
    ];
    const label = `${"  ".repeat(depth)}${depth ? "└ " : ""}${row.name}`;
    log(`  ${label.padEnd(34)} ${size(row.bytes).padStart(6)}  used ${ago(row.lastUsedAt).padEnd(9)}${tags.length ? `  ${tags.join(" · ")}` : ""}`);
    for (const child of rows.filter((c) => c.treeParent === row.name)) line(child, depth + 1);
  };
  log(`project '${project}'  (copies share blocks, so sizes overcount)`);
  for (const root of rows.filter((r) => !r.treeParent)) line(root, 0);
};

const printDbHistory = async (name: string) => {
  const h = await ops.dbHistory(name);
  const span = (from: string | null, to: string | null) => `${from ? localTime(from) : "the start"} → ${to ? localTime(to) : "now"}`;
  log(`${name} served:`);
  for (const st of h.stretches) {
    const back = st.history?.from ? `restorable from ${localTime(st.history.from)}` : st.exists ? "no history" : "image deleted";
    log(`  ${st.image.padEnd(32)} ${span(st.from, st.to).padEnd(44)} ${back}`);
  }
  if (h.marks.length) {
    log("\nmarks:");
    for (const m of h.marks) log(`  ${localTime(m.at)}  ${m.label}${m.point ? "" : "  (stopped: its snapshot)"}`);
  }
  if (h.previous) log(`\npgtr db back ${name}   serves '${h.previous}' again`);
};

const COMMANDS = [
  "setup",
  "new",
  "tutorial",
  "status",
  "image",
  "images",
  "branch",
  "reset",
  "rm",
  "pin",
  "unpin",
  "gc",
  "run",
  "db",
  "dbs",
  "url",
  "up",
  "down",
  "restart",
  "history",
  "mark",
  "restore",
  "diff",
  "daemon",
  "ui",
  "doctor",
  "reindex",
  "completion",
];

const ZSH_COMPLETION = `#compdef pgtr
_pgtr() {
  local cmd=\${words[2]}
  if (( CURRENT == 2 )); then
    compadd -- ${COMMANDS.join(" ")}
    return
  fi
  case $cmd in
    db) (( CURRENT == 3 )) && compadd -- add set back rm || compadd -- $(pgtr _complete dbs) ;;
    daemon) compadd -- on off status restart run ;;
    url|up|down|restart|mark) compadd -- $(pgtr _complete dbs) ;;
    history|restore|diff|reindex) compadd -- $(pgtr _complete dbs) $(pgtr _complete images) ;;
    rm|pin|unpin|run|branch|reset) compadd -- $(pgtr _complete images) $(pgtr _complete dbs) ;;
    tutorial) compadd -- clean ;;
    completion) compadd -- zsh ;;
  esac
}
compdef _pgtr pgtr`;

/** " · vm" for a database on the native VM: where it runs now, or where it would start. */
const onVm = (running: Map<string, Instance>, db: Db) => {
  const live = running.get(db.name);
  return (live ? (live.backend ?? "unkernel") : (db.backend ?? defaultBackend())) === "vm" ? " · vm" : "";
};

/** Running guests by database name, to mark the ones on older guest code. */
const runningByName = async () => new Map((await runningInstances()).map((i) => [i.id, i]));
const olderCode = (running: Map<string, Instance>, name: string) => {
  const live = running.get(name);
  return live && staleGuest(live) ? "  older code or backend (pgtr restart --stale)" : "";
};

const cmdStatus = async () => {
  const live = (await daemonUp()) ? new Map((await endpoints()).map((e) => [e.name, e])) : null;
  const running = await runningByName();
  log(
    live
      ? `daemon running${agentInstalled() ? ", starts at login" : ""} · http://127.0.0.1:${process.env.PGTR_UI_PORT ?? 7433}/ · ${STORE}`
      : `daemon not running — pgtr up starts it${agentInstalled() ? "" : ", pgtr daemon on starts it at login"}`,
  );
  const dbs = Object.values(readRegistry()).sort((a, b) => a.project.localeCompare(b.project) || a.name.localeCompare(b.name));
  if (dbs.length) log("");
  for (const d of dbs) {
    const e = live?.get(d.name);
    const state = e && !e.listening ? "no port" : e?.lastError ? "failing" : (e?.state ?? "stopped");
    log(
      `  ${d.name.padEnd(22)} :${String(d.port).padEnd(6)} ${state.padEnd(9)} ${`${d.project}/${d.image}`.padEnd(34)}${d.pitr ? " time travel" : ""}${onVm(running, d)}${e?.connections ? `  ${e.connections} conn` : ""}${olderCode(running, d.name)}`,
    );
  }
  if (!dbs.length) log("\nno databases yet — pgtr new <db> --port N");
  const { free } = freeBytes();
  const issues = await checks(live ? [...live.values()] : null, live ? ((await daemonInfo())?.rev ?? null) : undefined);
  log(`\n${(free / 2 ** 30).toFixed(0)} GB free · ${issues.length ? `${issues.length} problem(s) — pgtr doctor` : "no problems"}`);
};

const cmdGc = async (project: string, older: string, yes: boolean) => {
  const stale = await ops.gcPlan(project, older);
  const { pruned } = await ops.gcRun(project, yes ? stale.map((s) => s.name) : []);
  if (pruned)
    log(`pruned ${pruned} snapshot(s) past the ${process.env.PGTR_PITR_DAYS ?? 3}-day time-travel window (their WAL goes at each image's next start)`);
  if (!stale.length) return log(`no image unused for more than ${older}`);
  for (const s of stale) log(`  ${s.name.padEnd(28)} ${s.reason.padEnd(26)} ${s.lastUsedAt ? `used ${ago(s.lastUsedAt)}` : `created ${ago(s.createdAt)}`}`);
  log(yes ? `\ndeleted ${stale.length} image(s)` : `\n${stale.length} image(s) to clean up. --yes deletes them (permanently).`);
};

/** package.json's engines only makes npm warn; this says it plainly. A Node before 22.18 can't run a .ts file, so it never gets here. */
const NODE_MAJOR = Number(process.versions.node.split(".")[0]);

if (import.meta.main && NODE_MAJOR < 24) {
  console.error(`pgtr needs Node 24 or newer; this is Node ${process.version} (${process.execPath})`);
  process.exit(1);
}

if (import.meta.main)
  await main().catch(async (error: unknown) => {
    await haltIfInterrupted();
    console.error(error instanceof UserError ? error.message : error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
