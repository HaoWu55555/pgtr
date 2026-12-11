/**
 * Keeping the store tidy and saying what's wrong: leftovers an interrupted run left behind (swept
 * at daemon start and by `pgtr doctor --fix`), the free-space guard, and the checks behind
 * `pgtr doctor` and the browser view's banner.
 */

import { existsSync, readFileSync, readdirSync, statSync, statfsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { SDK, UNKERNEL_VERSION, findNode, readInstance, runningInstances, staleGuest } from "./guest.ts";
import {
  DAEMON_SOCK,
  OS_LAYER,
  PKG,
  RUNS,
  STORE,
  hasImage,
  imageNames,
  imageRef,
  imagesDir,
  portRetrySec,
  projects,
  readMeta,
  readRegistry,
  usesVm,
} from "./store.ts";
import { vmBuilt } from "./vm.ts";
import { codeRev, fail, isAlive } from "./util.ts";

// --- Leftovers -----------------------------------------------------------------

/** A half-made image older than this, open in no guest, is an interrupted build (a base build takes ~15 min). */
const STALE_BUILD_MS = 6 * 3_600_000;

export type Leftover = { path: string; what: string };

const age = (path: string) => Date.now() - statSync(path).mtimeMs;
const pidIn = (file: string) => Number(readFileSync(file, "utf8").trim()) || 0;

/** What interrupted runs left behind; nothing here belongs to anything running. */
export const leftovers = async (): Promise<Leftover[]> => {
  const out: Leftover[] = [];
  const registered = new Set(Object.keys(readRegistry()));
  const open = new Set((await runningInstances()).map((i) => `${i.project}/${i.image}`));
  if (existsSync(RUNS))
    for (const entry of readdirSync(RUNS)) {
      const path = join(RUNS, entry);
      if (entry.endsWith(".walsrc.ext4")) {
        if (!(await readInstance(entry.slice(0, -".walsrc.ext4".length)))) out.push({ path, what: "WAL disk clone of a finished restore" });
      } else if (entry.endsWith(".dump")) {
        if (age(path) > STALE_BUILD_MS) out.push({ path, what: "dump of an interrupted image build" });
      } else if (statSync(path).isDirectory() && !registered.has(entry) && !(await readInstance(entry))) {
        out.push({ path, what: "folder of a guest that's gone" });
      }
    }
  for (const p of projects()) {
    const dir = imagesDir(p);
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir)) {
      const path = join(dir, file);
      if (file.endsWith(".img.lock") && !isAlive(pidIn(path))) out.push({ path, what: "lock of a restore that's no longer running" });
      if (file.endsWith(".img.starting") && !isAlive(pidIn(path))) out.push({ path, what: "lock of a guest start that's no longer running" });
      const building = /^(.+\.building)\.(img|json)$/.exec(file);
      if (building && !open.has(`${p}/${building[1]}`) && age(path) > STALE_BUILD_MS)
        out.push({ path, what: "half-made image of an interrupted build, reset or restore" });
    }
  }
  return out;
};

export const sweep = async (items: Leftover[]) => {
  for (const item of items) await rm(item.path, { recursive: true, force: true });
  return items.length;
};

// --- Disk space ------------------------------------------------------------------

export const freeBytes = () => {
  const fs = statfsSync(existsSync(STORE) ? STORE : "/");
  return { free: fs.bavail * fs.bsize, total: fs.blocks * fs.bsize };
};

/** Below this much free space (PGTR_MIN_FREE_GB, default 5), branching, restoring and building stop. */
export const minFreeBytes = () => Number(process.env.PGTR_MIN_FREE_GB ?? 5) * 2 ** 30;

const gb = (bytes: number) => `${(bytes / 2 ** 30).toFixed(1)} GB`;

/** A full disk is the likeliest way to corrupt an image; refuse new copies before it gets there. */
export const requireSpace = (action: string) => {
  const { free } = freeBytes();
  if (free < minFreeBytes())
    fail(
      `only ${gb(free)} free on the volume holding ${STORE} — ${action} needs at least ${gb(minFreeBytes())}. Free some space (pgtr gc) or lower PGTR_MIN_FREE_GB.`,
    );
};

// --- Checks -------------------------------------------------------------------------

export type Issue = { level: "error" | "warn"; title: string; fix?: string };

/**
 * What's wrong right now, worst first. `endpoints` is the daemon's view (null: not running) so the
 * daemon can check itself without calling itself. `daemonRev` is the code it runs (its /info; null:
 * a daemon too old to say); left out, it isn't checked.
 */
export const checks = async (
  endpoints: { name: string; listening?: boolean; lastError?: string | null }[] | null,
  daemonRev?: string | null,
): Promise<Issue[]> => {
  const issues: Issue[] = [];
  if (!existsSync(OS_LAYER)) issues.push({ level: "error", title: `no OS layer at ${OS_LAYER}`, fix: "pgtr setup" });
  const pkg = join(PKG, "node_modules", "unkernel", "package.json");
  if (!existsSync(SDK)) issues.push({ level: "error", title: "unkernel isn't installed", fix: "pgtr setup" });
  else if (!readFileSync(pkg, "utf8").includes(`"version": "${UNKERNEL_VERSION}"`))
    issues.push({ level: "warn", title: `unkernel isn't the pinned ${UNKERNEL_VERSION}`, fix: "pgtr setup" });
  if (usesVm() && !vmBuilt())
    issues.push({
      level: "warn",
      title: "vm-tr, which runs the native VM backend, isn't installed for this pgtr (the next start installs it)",
      fix: "pgtr setup",
    });
  try {
    await findNode();
  } catch (error) {
    issues.push({ level: "error", title: error instanceof Error ? error.message : String(error), fix: "point PGTR_NODE at Node 24 or newer, or unset it" });
  }

  const registry = Object.values(readRegistry());
  if (registry.length && !endpoints)
    issues.push({
      level: "warn",
      title: "the daemon isn't running — databases won't answer",
      fix: existsSync(DAEMON_SOCK) ? "pgtr daemon on (a stale socket is left)" : "pgtr up",
    });
  if (endpoints && daemonRev !== undefined && daemonRev !== codeRev())
    issues.push({ level: "warn", title: "the daemon runs pgtr code from before an update", fix: "pgtr daemon restart" });
  const registered = new Set(registry.map((db) => db.name));
  const stale = (await runningInstances()).filter((i) => registered.has(i.id) && staleGuest(i)).map((i) => i.id);
  if (stale.length)
    issues.push({
      level: "warn",
      title: `${stale.sort().join(", ")} run${stale.length === 1 ? "s" : ""} guest code from before an update, or not on the chosen backend (it changes at the next start)`,
      fix: "pgtr restart --stale",
    });
  for (const db of registry) {
    if (!hasImage(db.project, db.image))
      issues.push({
        level: "error",
        title: `${db.name} serves '${db.image}', which doesn't exist`,
        fix: `pgtr db set ${db.name} --image <another image of ${db.project}>`,
      });
    const ep = endpoints?.find((e) => e.name === db.name);
    if (endpoints && !ep) issues.push({ level: "warn", title: `the daemon doesn't know ${db.name} yet`, fix: "pgtr up" });
    if (ep && ep.listening === false)
      issues.push({
        level: "error",
        title: `${db.name} can't listen on :${db.port} — something else has it`,
        fix: `lsof -nP -iTCP:${db.port} -sTCP:LISTEN shows what; free it (the daemon takes the port within ${portRetrySec()} s) or pgtr db set ${db.name} --port <another>`,
      });
    if (ep?.lastError)
      issues.push({
        level: "error",
        title: `${db.name} failed to start: ${ep.lastError}`,
        fix: `pgtr up ${db.name}, then the guest's console: ${join(RUNS, db.name, "console.log")}`,
      });
  }
  const ports = new Map<number, string[]>();
  for (const db of registry) ports.set(db.port, [...(ports.get(db.port) ?? []), db.name]);
  for (const [port, names] of ports)
    if (names.length > 1) issues.push({ level: "error", title: `${names.join(" and ")} share :${port}`, fix: `pgtr db set ${names[1]} --port <another>` });

  const { free } = freeBytes();
  if (free < minFreeBytes())
    issues.push({
      level: "error",
      title: `only ${gb(free)} free — branching, restoring and building are blocked`,
      fix: "pgtr gc --yes, or free space elsewhere",
    });
  else if (free < 2 * minFreeBytes()) issues.push({ level: "warn", title: `${gb(free)} free — getting low`, fix: "pgtr gc" });

  // Recorded at each start, so this never wakes anything.
  for (const p of projects())
    for (const image of imageNames(p)) {
      const drift = readMeta(p, image).collationDrift ?? [];
      if (drift.length)
        issues.push({
          level: "warn",
          title: `${p}/${image}: the sort order changed under ${drift.join(", ")} (a newer glibc in the OS layer) — text indexes may be out of order`,
          fix: `pgtr reindex ${imageRef(p, image)}${p === "default" ? "" : ` --project ${p}`}`,
        });
    }

  const left = await leftovers();
  if (left.length) issues.push({ level: "warn", title: `${left.length} leftover(s) from interrupted runs`, fix: "pgtr doctor --fix" });
  return issues.sort((a, b) => (a.level === b.level ? 0 : a.level === "error" ? -1 : 1));
};
