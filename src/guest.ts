/**
 * Guests: one host process per running database (host.ts, which runs unkernel through its SDK, or
 * vm-tr for a native VM: vm.ts). It
 * boots the shared OS layer read-only with the image as its data disk, mounts run/<id>/ at /ctl
 * (start script, options, stop signal) and, for a PITR database, its WAL archive at /wal. The
 * guest's Postgres port is forwarded to the host.
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, openSync, readFileSync, readdirSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import postgres from "postgres";

import { takeSnapshot, snapshots } from "./snapshots.ts";
import {
  type Backend,
  OS_LAYER,
  PKG,
  RUNS,
  defaultBackend,
  ensureWalDisk,
  imagePath,
  readMeta,
  readRegistry,
  requireImage,
  touchUsed,
  withStartLock,
  writeMeta,
  writeWalStat,
} from "./store.ts";
import { VM_REV, ensureVm, vmBoot } from "./vm.ts";
import { UserError, capture, fail, haltIfInterrupted, isAlive, log, run, waitFor } from "./util.ts";

export const PINNED_UNKERNEL = "0.3.0-261207-8a09fc1";
/** PGTR_UNKERNEL_VERSION is for trying other versions in a scratch store (bench/pg.ts does). */
export const UNKERNEL_VERSION = process.env.PGTR_UNKERNEL_VERSION || PINNED_UNKERNEL;
/** unkernel's SDK, installed at setup; each guest's host process (host.ts) loads it. */
export const SDK = join(PKG, "node_modules", "unkernel", "dist", "node.mjs");
const HOST = fileURLToPath(new URL("./host.ts", import.meta.url));
export const PG_BIN = "/usr/lib/postgresql/18/bin";
export const NODE_ENV = { NODE_USE_ENV_PROXY: "1" };

export const ensureUnkernel = async () => {
  const installed = join(PKG, "node_modules", "unkernel", "package.json");
  if (existsSync(SDK) && readFileSync(installed, "utf8").includes(`"version": "${UNKERNEL_VERSION}"`)) return;
  log(`Installing unkernel ${UNKERNEL_VERSION} into ${PKG}`);
  await mkdir(PKG, { recursive: true });
  await run(["npm", "install", "--prefix", PKG, "--no-audit", "--no-fund", `unkernel@${UNKERNEL_VERSION}`]);
};

/** What a backend needs to boot a guest, installed when it's missing. */
export const ensureBackend = (backend: Backend) => (backend === "vm" ? ensureVm() : ensureUnkernel());

// --- Node -------------------------------------------------------------------

const major = (version: string) => Number(/^v?(\d+)/.exec(version)?.[1] ?? 0);

/** unkernel needs Node >= 24 with WebAssembly JSPI: this Node when it qualifies, else one found. */
const findNodeBinary = async (): Promise<string> => {
  const set = process.env.PGTR_NODE ?? process.env.UNKERNEL_NODE;
  if (set) return set;
  if (major(process.version) >= 24) return process.execPath;
  if (major(await capture(["node", "--version"])) >= 24) return "node";
  const nvm = join(homedir(), ".nvm", "versions", "node");
  const newest = (versions: string[]) =>
    versions.sort((a, b) => {
      const [x, y] = [a, b].map((v) => v.slice(1).split(".").map(Number));
      return y![0]! - x![0]! || y![1]! - x![1]! || y![2]! - x![2]!;
    })[0];
  const found = existsSync(nvm) ? newest(readdirSync(nvm).filter((v) => major(v) >= 24)) : undefined;
  if (found) return join(nvm, found, "bin", "node");
  if (existsSync("/opt/homebrew/bin/node") && major(await capture(["/opt/homebrew/bin/node", "--version"])) >= 24) return "/opt/homebrew/bin/node";
  return fail("pgtr needs Node >= 24 for unkernel — install one or set PGTR_NODE");
};

/** Node 24 needs --experimental-wasm-jspi; newer V8 has JSPI built in and rejects the flag. */
export const findNode = async (): Promise<string[]> => {
  const node = await findNodeBinary();
  const builtIn =
    node === process.execPath
      ? typeof (WebAssembly as { Suspending?: unknown }).Suspending === "function"
      : (await capture([node, "-e", "process.stdout.write(String(typeof WebAssembly.Suspending === 'function'))"])) === "true";
  return builtIn ? [node] : [node, "--experimental-wasm-jspi"];
};

export type BootOptions = {
  backend?: Backend;
  data: string;
  ctl: string;
  forward?: number;
  cpus?: number;
  mem?: number;
  /** The read-only root; only `setup` boots unkernel's stock Debian to build OS_LAYER, always in unkernel. */
  distro?: string;
  disks?: string[];
};

/**
 * A guest's host process, one per guest: vm-tr on the native VM backend (vm.ts), else host.ts, which boots
 * unkernel through its SDK. That guest waits for the 9p mount, then runs /ctl/guest.sh and powers off.
 */
export const bootArgs = async (o: BootOptions): Promise<string[]> => {
  if (!o.distro && (o.backend ?? defaultBackend()) === "vm") return vmBoot({ ...o, os: OS_LAYER });
  return [
    ...(await findNode()),
    HOST,
    "--sdk",
    SDK,
    "--distro",
    o.distro ?? OS_LAYER,
    ...(o.disks ?? []).flatMap((disk) => ["--disk", disk]),
    "--data",
    o.data,
    "--mount",
    `${o.ctl}:/ctl`,
    ...(o.forward ? ["--forward", `${o.forward}:5432`] : []),
    ...(o.cpus ? ["--cpus", String(o.cpus)] : []),
    ...(o.mem ? ["--mem", String(o.mem)] : []),
    "--input",
    "until [ -f /ctl/guest.sh ]; do sleep 0.2; done; sh /ctl/guest.sh; poweroff\n",
  ];
};

// --- Readiness --------------------------------------------------------------

/** Something accepts TCP on the port. */
export const portTaken = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });

/**
 * One query on a fresh connection (trust auth); the connection is closed afterwards. The short
 * default suits polling a guest directly; through the daemon, a first connection waits for a boot.
 */
export const pgQuery = async <T = Record<string, unknown>>(port: number, user: string, db: string, query: string, connectTimeout = 3): Promise<T[]> => {
  const sql = postgres({ host: "127.0.0.1", port, user, database: db, max: 1, connect_timeout: connectTimeout, idle_timeout: 1, onnotice: () => {} });
  try {
    return [...(await sql.unsafe(query))] as T[];
  } finally {
    await sql.end({ timeout: 1 }).catch(() => {});
  }
};

export const pgReady = async (port: number, user: string, db: string) => {
  try {
    await pgQuery(port, user, db, "select 1");
    return true;
  } catch {
    return false;
  }
};

/** A free host port, from the OS. */
export const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });

// --- Instances --------------------------------------------------------------

export type Instance = {
  id: string;
  project: string;
  image: string;
  port: number;
  pid: number;
  pitr: boolean;
  user: string;
  db: string;
  cpus?: number;
  mem?: number;
  pgOptions?: string;
  /** Missing for guests from before there was a choice: unkernel. */
  backend?: Backend;
  /** guestRev of the pgtr that started it; missing for guests from before it was recorded. */
  rev?: string;
};

/** A guest that runs older guest code than this pgtr's, or not on its database's backend: both change only at its next start. */
export const staleGuest = (instance: Instance) => {
  const backend = instance.backend ?? "unkernel";
  return instance.rev !== guestRev(backend) || backend !== (readRegistry()[instance.id]?.backend ?? defaultBackend());
};

const instanceDir = (id: string) => join(RUNS, id);

export const readInstance = async (id: string): Promise<Instance | null> => {
  const file = join(instanceDir(id), "instance.json");
  if (!existsSync(file)) return null;
  const instance = JSON.parse(await readFile(file, "utf8")) as Instance;
  if (!isAlive(instance.pid)) return null;
  // After a reboot the pid may belong to something else now; only our unkernel run for this ctl counts.
  const command = await capture(["ps", "-o", "command=", "-p", String(instance.pid)]);
  return command.includes(`${instanceDir(id)}:/ctl`) ? instance : null;
};

export const runningInstances = async (): Promise<Instance[]> => {
  if (!existsSync(RUNS)) return [];
  const found = await Promise.all(readdirSync(RUNS).map(readInstance));
  return found.filter((i): i is Instance => !!i);
};

export const instanceUsing = async (project: string, image: string) => (await runningInstances()).find((i) => i.project === project && i.image === image);

/**
 * Each finished segment goes gzipped to the archive disk (mostly empty or full-page images, it
 * shrinks 5–600×). `sync -f` commits the file system — data, rename and journal — before Postgres
 * may recycle the segment, and before a restore clones the disk. `test -f` keeps a segment archived
 * before a restart from failing forever.
 */
const ARCHIVE_COMMAND =
  "test -f /walarchive/%f.gz || (gzip -1 -c %p > /walarchive/%f.gz.tmp && mv /walarchive/%f.gz.tmp /walarchive/%f.gz && sync -f /walarchive)";
/** A missing segment must fail without leaving a file behind. */
const RESTORE_COMMAND = "test -f /walsrc/%f.gz && gunzip -c /walsrc/%f.gz > %p";
// No archive_timeout: a stop and a restore switch segments themselves, and a crashed guest's unarchived
// WAL is still in its pg_wal. A timed switch only archives a mostly empty 16 MB segment every minute.
const PITR_OPTIONS = `-c wal_level=replica -c archive_mode=on -c "archive_command=${ARCHIVE_COMMAND}"`;

/**
 * /ctl/wal-mount names where the one --disk (/dev/wdb: the OS layer is wda) goes: /walarchive for a
 * PITR database's own archive, /walsrc for the archive a restore replays. A blank disk is formatted.
 * /ctl starts empty but for what launch wrote; a stop file already there asks for a stop during the boot, and counts.
 * At a PITR stop, the guest records the snapshot's first WAL segment and what the archive holds.
 */
const GUEST_SH = `
export PATH="$PATH:/sbin:/usr/sbin:${PG_BIN}"
sudo mkdir -p /run/postgresql && sudo chown postgres:postgres /run/postgresql
if [ -f /ctl/wal-mount ]; then
  W=$(cat /ctl/wal-mount)
  # Format only a blank disk: blkid -p exits 2 when it finds no signature; any other failure stops here.
  sudo blkid -p /dev/wdb >/dev/null 2>&1; found=$?
  if [ $found -eq 2 ]; then sudo mkfs.ext4 -q -L pgtrwal -T largefile -J size=32 /dev/wdb || exit 1
  elif [ $found -ne 0 ]; then echo "can't read the WAL disk (blkid $found)" > /ctl/pg.log; exit 1; fi
  sudo mkdir -p $W && sudo mount /dev/wdb $W && sudo chown postgres:postgres $W || exit 1
fi
[ -f /ctl/prune-redo ] && sudo -u postgres env PATH="$PATH" pg_archivecleanup -x .gz /walarchive "$(cat /ctl/prune-redo)"
[ -f /ctl/recovery ] && sudo -u postgres touch /data/pg/recovery.signal
if ! sudo -u postgres ${PG_BIN}/pg_ctl -D /data/pg -l /data/pg/log -o "$(cat /ctl/pg-options)" -w -t 900 start; then
  sudo tail -n 40 /data/pg/log > /ctl/pg.log
  exit 1
fi
# Jobs pgtr drops in /ctl/exec (pg_dump, pg_restore…) run here, beside Postgres, so the Mac needs
# no Postgres tools of its own. Each writes <job>.out, .err and, last, .code.
mkdir -p /ctl/exec && touch /ctl/exec-ready
while [ ! -e /ctl/stop ]; do
  for job in /ctl/exec/*.sh; do
    [ -e "$job" ] || continue
    base="\${job%.sh}"; mv "$job" "$base.running"
    sh "$base.running" > "$base.out" 2> "$base.err"; echo $? > "$base.code.tmp"; mv "$base.code.tmp" "$base.code"
  done
  sleep 0.2
done
rm -f /ctl/exec-ready
# The current WAL segment goes to the archive before the snapshot this stop is followed by.
[ -f /ctl/pitr ] && psql -h 127.0.0.1 -U "$(cat /ctl/pg-user)" -d postgres -qAtc "select pg_switch_wal()" >/dev/null 2>&1
sudo -u postgres ${PG_BIN}/pg_ctl -D /data/pg -m fast -w -t 120 stop && touch /ctl/clean-stop
if [ -f /ctl/pitr ]; then
  sudo -u postgres ${PG_BIN}/pg_controldata /data/pg | sed -n "s/^Latest checkpoint's REDO WAL file: *//p" > /ctl/redo
  sudo find /walarchive -name '*.gz' -printf '%T@ %s\\n' | awk '{ n++; b += $2; if ($1 > m) m = $1 } END { printf "%d %d %d\\n", n, m, b }' > /ctl/walstat
fi
[ -f /ctl/wal-mount ] && sudo umount "$(cat /ctl/wal-mount)"
sync
`;

/**
 * What a guest runs, as a short hash: its host process, its script and the unkernel (or kernel) behind them.
 * Recorded with each guest, so one started before an update can be told apart (pgtr restart).
 */
const GUEST_REVS: Record<Backend, string> = {
  unkernel: createHash("sha256").update(readFileSync(HOST)).update(GUEST_SH).update(UNKERNEL_VERSION).digest("hex").slice(0, 12),
  vm: createHash("sha256").update(VM_REV).update(GUEST_SH).digest("hex").slice(0, 12),
};
export const guestRev = (backend: Backend) => GUEST_REVS[backend];

/** A job's result from inside a guest. */
export type ExecResult = { code: number; out: string; err: string };

/**
 * Runs a shell script inside a running guest, beside its Postgres (as the guest's default user;
 * Postgres is at 127.0.0.1:5432 with trust auth), and waits for it. Files in the guest's /ctl are
 * this guest's run folder on the Mac.
 */
export const guestExec = async (id: string, script: string, { timeoutMs = 6 * 3_600_000 } = {}): Promise<ExecResult> => {
  const ctl = instanceDir(id);
  if (!(await readInstance(id))) throw new UserError(`${id} isn't running`);
  if (!existsSync(join(ctl, "exec-ready")))
    throw new UserError(`${id}'s guest was started by an older pgtr and can't run tools — restart it once: pgtr restart ${id}`);
  const base = join(ctl, "exec", `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  await writeFile(`${base}.tmp`, `export PATH="$PATH:${PG_BIN}"\n${script}\n`);
  await rename(`${base}.tmp`, `${base}.sh`);
  const finished = await waitFor(() => existsSync(`${base}.code`) || !existsSync(join(ctl, "exec-ready")), timeoutMs / 1000);
  const read = (ext: string) => readFile(`${base}.${ext}`, "utf8").catch(() => "");
  if (!finished || !existsSync(`${base}.code`))
    throw new UserError(
      `a job in ${id} ${finished ? "was cut off: the guest stopped" : "timed out"}${(await read("err")) ? `:\n${(await read("err")).trim()}` : ""}`,
    );
  const result = { code: Number((await read("code")).trim()), out: await read("out"), err: await read("err") };
  for (const ext of ["running", "out", "err", "code"]) await rm(`${base}.${ext}`, { force: true });
  return result;
};

/** A guest's view of a host address: the Mac's 127.0.0.1 is 10.0.2.2 from inside. */
export const forGuest = (url: string) => url.replace(/(\/\/(?:[^@/]*@)?)(localhost|127\.0\.0\.1)(?=[:/]|$)/, "$110.0.2.2");

/**
 * Databases whose recorded collation version no longer matches the OS layer's glibc — after a
 * rebuild with a newer glibc, text indexes there may be in the wrong order until reindexed. Kept in
 * the image's lineage, so doctor can say so without waking anything.
 */
const recordCollationDrift = async (project: string, image: string, port: number, user: string) => {
  try {
    const rows = await pgQuery<{ d: string }>(
      port,
      user,
      "postgres",
      "select datname as d from pg_database where datallowconn and datcollversion is distinct from pg_database_collation_actual_version(oid) order by 1",
    );
    const drift = rows.map((r) => r.d);
    const meta = readMeta(project, image);
    const before = meta.collationDrift ?? [];
    if (drift.join() === before.join()) return;
    const { collationDrift: _old, ...rest } = meta;
    await writeMeta(project, image, drift.length ? { ...rest, collationDrift: drift } : rest);
  } catch {
    // Best effort: a failed check never stops a database from starting.
  }
};

export type StartSpec = {
  /** Missing: the store's default. */
  backend?: Backend;
  id: string;
  project: string;
  image: string;
  port: number;
  cpus?: number;
  mem?: number;
  /** postgres -c flags for this run only; they never reach the image's postgresql.conf. */
  pgOptions?: string;
  pitr?: boolean;
  /**
   * Archive recovery to a time (null: to the end of the archive), from a WAL disk (a clone; the
   * caller owns it).
   */
  recovery?: { walFrom: string; target: string | null; name?: string };
  quiet?: boolean;
  /** The run that makes a PITR database's first snapshot. */
  baseline?: boolean;
};

/** Boots a guest and waits until Postgres answers. Throws (never exits): the daemon calls it. */
export const startInstance = async (spec: StartSpec): Promise<Instance> => {
  const running = await readInstance(spec.id);
  if (running) return running;
  if (!existsSync(imagePath(spec.project, spec.image))) throw new Error(`no image '${spec.image}' in project '${spec.project}'`);
  const instance = await withStartLock(spec.project, spec.image, async () => {
    await requireUnused(spec);
    await ensureBaseline(spec);
    return launch(spec);
  });
  return untilReady(spec, instance);
};

const requireUnused = async (spec: StartSpec) => {
  const user = await instanceUsing(spec.project, spec.image);
  if (user) throw new Error(`image '${spec.image}' is running as ${user.id} on :${user.port}`);
};

/** A PITR database's first snapshot. The caller holds the image's start lock. */
const ensureBaseline = async (spec: StartSpec) => {
  // Recovery needs a base whose last run had WAL for it (a fast-load build runs with wal_level=minimal),
  // so a PITR database's first snapshot comes from one clean run with archiving on — unless the image
  // is still as such a run left it (inherited from what it was copied from), when it is the baseline.
  if (spec.pitr && !spec.baseline && !snapshots(spec.project, spec.image).length) {
    const redo = readMeta(spec.project, spec.image).baselineRedo;
    if (redo) await takeSnapshot(spec.project, spec.image, "inherited baseline", redo);
    else {
      const first = { ...spec, baseline: true, quiet: true };
      await untilReady(first, await launch(first));
      await stopInstance(spec.id, { quiet: true, reason: "first start" });
    }
  }
};

/** Spawns the guest and records it; it counts as running from here. The caller holds the start lock. */
const launch = async (spec: StartSpec): Promise<Instance> => {
  await haltIfInterrupted();
  if (!existsSync(OS_LAYER)) throw new Error(`no OS layer at ${OS_LAYER} — run pgtr setup`);
  if (await portTaken(spec.port)) throw new Error(`something already listens on :${spec.port}`);
  const backend = spec.backend ?? defaultBackend();
  await ensureBackend(backend);

  const meta = readMeta(spec.project, spec.image);
  if (meta.baselineRedo) await writeMeta(spec.project, spec.image, { ...meta, baselineRedo: null });
  const ctl = instanceDir(spec.id);
  await rm(ctl, { recursive: true, force: true });
  await mkdir(ctl, { recursive: true });
  const disks: string[] = [];
  let options = spec.pgOptions ?? "";
  if (spec.pitr && spec.recovery) throw new Error("a restore runs without time travel of its own");
  if (spec.pitr) {
    disks.push(await ensureWalDisk(spec.project, spec.image));
    await writeFile(join(ctl, "wal-mount"), "/walarchive");
    const redo = snapshots(spec.project, spec.image)[0]?.redo;
    if (redo) await writeFile(join(ctl, "prune-redo"), redo);
    options = `${options} ${PITR_OPTIONS}`;
    await writeFile(join(ctl, "pitr"), "");
  }
  if (spec.recovery) {
    disks.push(spec.recovery.walFrom);
    await writeFile(join(ctl, "wal-mount"), "/walsrc");
    const target = spec.recovery.name
      ? ` -c "recovery_target_name=${spec.recovery.name}"`
      : spec.recovery.target
        ? ` -c "recovery_target_time=${spec.recovery.target}"`
        : "";
    options = `${options} -c "restore_command=${RESTORE_COMMAND}"${target} -c recovery_target_action=promote`;
    await writeFile(join(ctl, "recovery"), "");
  }
  await writeFile(join(ctl, "guest.sh"), GUEST_SH);
  await writeFile(join(ctl, "pg-options"), options.trim());
  await writeFile(join(ctl, "pg-user"), meta.user);

  const out = openSync(join(ctl, "console.log"), "a");
  const [node, ...args] = await bootArgs({
    backend,
    data: requireImage(spec.project, spec.image),
    ctl,
    forward: spec.port,
    cpus: spec.cpus,
    mem: spec.mem,
    disks,
  });
  const child = spawn(node as string, args, { detached: true, stdio: ["ignore", out, out], env: { ...process.env, ...NODE_ENV } });
  child.unref();
  if (!child.pid) throw new Error(`could not start ${spec.id}`);
  const instance: Instance = {
    id: spec.id,
    project: spec.project,
    image: spec.image,
    port: spec.port,
    pid: child.pid,
    pitr: !!spec.pitr,
    user: meta.user,
    db: meta.db,
    ...(spec.cpus ? { cpus: spec.cpus } : {}),
    ...(spec.mem ? { mem: spec.mem } : {}),
    ...(spec.pgOptions ? { pgOptions: spec.pgOptions } : {}),
    backend,
    rev: guestRev(backend),
  };
  await writeFile(join(ctl, "instance.json"), `${JSON.stringify(instance)}\n`);
  return instance;
};

const untilReady = async (spec: StartSpec, instance: Instance): Promise<Instance> => {
  const ctl = instanceDir(spec.id);
  const meta = readMeta(spec.project, spec.image);
  // A guest that dies at launch fails now, not after the timeout. Archive recovery can take minutes.
  const ready = () => pgReady(spec.port, meta.user, meta.db);
  await waitFor(async () => !isAlive(instance.pid) || (await ready()), spec.recovery ? 900 : 90);
  if (!(await ready())) {
    await stopInstance(spec.id, { snapshot: false });
    const tail = async (file: string) => (await readFile(join(ctl, file), "utf8").catch(() => "")).trim().split("\n").slice(-8).join("\n");
    const pgLog = await tail("pg.log");
    throw new Error(`${spec.id} did not come up on :${spec.port}\n${pgLog || (await tail("console.log"))}\n(${join(ctl, "console.log")})`);
  }
  if (!spec.recovery) await recordCollationDrift(spec.project, spec.image, spec.port, meta.user);
  if (!spec.quiet) log(`  ${spec.id}  :${spec.port}  image ${spec.image}  pid ${instance.pid}`);
  return instance;
};

/**
 * Asks the guest to stop Postgres cleanly and power off; kills it only if that hangs. A PITR
 * database's image is then snapshotted.
 */
/** `cleanup` also deletes run/<id>/ — for throwaway guests that stopped after doing their job. */
export const stopInstance = async (id: string, { snapshot = true, quiet = false, reason = "stop", cleanup = false } = {}): Promise<Instance | null> => {
  const instance = await readInstance(id);
  if (!instance) return null;
  await writeFile(join(instanceDir(id), "stop"), "");
  const clean = await waitFor(() => !isAlive(instance.pid), 150);
  if (!clean) {
    log(`  ${id} did not shut down in 150s — killing it (Postgres recovers on the next start)`);
    process.kill(instance.pid, "SIGKILL");
    await waitFor(() => !isAlive(instance.pid), 5);
  }
  await touchUsed(instance.project, instance.image);
  if (instance.pitr) {
    const read = (file: string) =>
      readFile(join(instanceDir(id), file), "utf8").then(
        (t) => t.trim(),
        () => "",
      );
    const [segments = 0, newest = 0, bytes = 0] = (await read("walstat")).split(/\s+/).map(Number);
    if (segments) await writeWalStat(instance.project, instance.image, { segments, newest: new Date(newest * 1000).toISOString(), bytes });
    const redo = (await read("redo")) || undefined;
    if (clean && redo && existsSync(join(instanceDir(id), "clean-stop")))
      await writeMeta(instance.project, instance.image, { ...readMeta(instance.project, instance.image), baselineRedo: redo });
    if (snapshot) await takeSnapshot(instance.project, instance.image, reason, redo);
  }
  if (cleanup) await rm(instanceDir(id), { recursive: true, force: true });
  if (!quiet) log(`  ${id}  stopped`);
  return instance;
};
