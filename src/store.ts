/**
 * The store (~/.pgtr, PGTR_HOME): one shared OS layer, the pinned unkernel package, the database
 * registry and the daemon at the top; images, their snapshots and archived WAL per project.
 *
 *   os/pg18.ext4                       read-only root every guest boots
 *   pkg/                               unkernel, pinned
 *   vm/<version>/                      vm-tr, for the native VM backend, when it's used
 *   settings.json                      the default backend
 *   dbs.json                           the registry: name → port, image, resources, pitr
 *   run/<id>/                          a running guest: instance.json, console.log, guest.sh, stop
 *   projects/<p>/images/<i>.img|.json  data disk + lineage
 *   projects/<p>/snapshots/<i>/<t>.img clean copies taken at each stop of a PITR database
 *   projects/<p>/wal/<i>/              its archived WAL
 */

import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readdirSync, statSync } from "node:fs";
import { link, mkdir, rename, rm, truncate, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { UserError, fail, isAlive, sleep } from "./util.ts";

export const STORE = process.env.PGTR_HOME ?? join(homedir(), ".pgtr");
export const OS_LAYER = join(STORE, "os", "pg18.ext4");
export const PKG = join(STORE, "pkg");
export const RUNS = join(STORE, "run");
export const REGISTRY = join(STORE, "dbs.json");
const SETTINGS = join(STORE, "settings.json");
/**
 * The user's own temporary folder (/var/folders/…/T), from the system rather than $TMPDIR, so the CLI
 * and the login agent agree; /tmp, which any user can write to, only if there is none.
 */
const userTempDir = (): string => {
  try {
    const dir = execFileSync("getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (dir && existsSync(dir)) return dir;
  } catch {
    // Not macOS, or no getconf: fall through.
  }
  return "/tmp";
};

/** macOS cuts unix socket paths at 104 bytes, so a deep PGTR_HOME gets its socket in the user's temp folder. */
export const DAEMON_SOCK =
  Buffer.byteLength(join(STORE, "daemon.sock")) < 100
    ? join(STORE, "daemon.sock")
    : join(userTempDir(), `pgtr-${createHash("sha256").update(STORE).digest("hex").slice(0, 12)}.sock`);
export const DAEMON_LOG = join(STORE, "daemon.log");
/** What the daemon process prints itself (crash traces); its log lines go to DAEMON_LOG. */
export const DAEMON_OUT = join(STORE, "daemon.out");

const NAME = /^[a-z0-9][a-z0-9._-]*$/;

export const checkName = (kind: string, name: string): string => (NAME.test(name) ? name : fail(`bad ${kind} name '${name}' (a-z 0-9 . _ -)`));

/** A name the user picks for something new; `.building` is what an image is called while it's made. */
export const checkNewName = (kind: string, name: string): string =>
  checkName(kind, name).endsWith(".building") ? fail(`'${name}': names can't end in .building`) : name;

const projectDir = (project: string) => join(STORE, "projects", checkName("project", project));
export const imagesDir = (project: string) => join(projectDir(project), "images");
export const imagePath = (project: string, name: string) => join(imagesDir(project), `${name}.img`);
const metaPath = (project: string, name: string) => join(imagesDir(project), `${name}.json`);
export const snapshotsDir = (project: string, image: string) => join(projectDir(project), "snapshots", image);
/** The archive: an ext4 disk the guest mounts at /walarchive, and what it held at the last stop. */
export const walDisk = (project: string, image: string) => join(projectDir(project), "wal", `${image}.ext4`);
const walStatPath = (project: string, image: string) => join(projectDir(project), "wal", `${image}.json`);

// --- Images -----------------------------------------------------------------

/**
 * Where an image came from. `parentBuilt` is the parent's createdAt when this was copied, so a
 * rebuilt base shows its children as behind. `user`/`db` are what to connect as.
 */
export type ImageMeta = {
  parent: string | null;
  parentBuilt: string | null;
  createdAt: string;
  via: string;
  source?: string | null;
  user: string;
  db: string;
  lastUsedAt?: string | null;
  pinned?: boolean;
  restoredTo?: string | null;
  /** Databases whose sort order changed under them (an OS layer with a newer glibc): reindex them. */
  collationDrift?: string[];
  /**
   * Set while the image is exactly as a clean time-travel stop left it: that stop's REDO WAL segment.
   * Copies inherit it, so a copy's first time-travel start snapshots itself instead of booting once
   * just to make a baseline. Any start clears it.
   */
  baselineRedo?: string | null;
};

export const imageNames = (project: string): string[] =>
  existsSync(imagesDir(project))
    ? readdirSync(imagesDir(project))
        .filter((f) => f.endsWith(".img") && !f.endsWith(".building.img"))
        .map((f) => f.slice(0, -4))
        .sort()
    : [];

/** `image:<name>` always means the image, also when a database of that name serves another one. */
export const IMAGE_REF = "image:";

/** How to name an image in a command: with `image:` when its bare name means a database serving another. */
export const imageRef = (project: string, name: string): string => {
  const db = readRegistry()[name];
  return db && db.project === project && db.image !== name ? `${IMAGE_REF}${name}` : name;
};

export const hasImage = (project: string, name: string) => existsSync(imagePath(project, name));

export const requireImage = (project: string, name: string): string => {
  const path = imagePath(project, checkName("image", name));
  if (!existsSync(path)) fail(`no image '${name}' in project '${project}' — pgtr images lists them`);
  return path;
};

export const readMeta = (project: string, name: string): ImageMeta => {
  const file = metaPath(project, name);
  if (existsSync(file)) return { user: "postgres", db: "postgres", ...(JSON.parse(readFileSync(file, "utf8")) as Partial<ImageMeta>) } as ImageMeta;
  const created = existsSync(imagePath(project, name)) ? statSync(imagePath(project, name)).birthtime.toISOString() : new Date().toISOString();
  return { parent: null, parentBuilt: null, createdAt: created, via: "unknown", user: "postgres", db: "postgres" };
};

export const writeMeta = async (project: string, name: string, meta: ImageMeta) => {
  await mkdir(imagesDir(project), { recursive: true });
  const tmp = `${metaPath(project, name)}.${process.pid}`;
  await writeFile(tmp, `${JSON.stringify(meta, null, 2)}\n`);
  await rename(tmp, metaPath(project, name));
};

export const touchUsed = async (project: string, name: string) => {
  if (hasImage(project, name)) await writeMeta(project, name, { ...readMeta(project, name), lastUsedAt: new Date().toISOString() });
};

/** An APFS clone: instant, and blocks are shared until either side writes. */
export const cloneFile = (from: string, to: string): Promise<void> =>
  new Promise((resolve, reject) =>
    execFile("cp", ["-c", from, to], (error, _out, stderr) =>
      error ? reject(new UserError(`copying ${from} failed: ${String(stderr).trim() || error.message}`)) : resolve(),
    ),
  );

/** Copies an image's data and records the lineage; the caller makes sure `from` isn't running. */
export const copyImage = async (project: string, from: string, to: string, via: string, extra: Partial<ImageMeta> = {}) => {
  await mkdir(imagesDir(project), { recursive: true });
  await cloneFile(requireImage(project, from), imagePath(project, to));
  const parent = readMeta(project, from);
  await writeMeta(project, to, {
    parent: from,
    parentBuilt: parent.createdAt,
    createdAt: new Date().toISOString(),
    via,
    source: parent.source ?? null,
    user: parent.user,
    db: parent.db,
    lastUsedAt: null,
    pinned: false,
    baselineRedo: parent.baselineRedo ?? null,
    ...extra,
  });
};

/** Forgets an image's time-travel history: its snapshots and archived WAL. */
export const clearHistory = async (project: string, name: string) => {
  await rm(snapshotsDir(project, name), { recursive: true, force: true });
  await rm(walDisk(project, name), { force: true });
  await rm(walStatPath(project, name), { force: true });
};

/** Deletes an image with everything that belongs to it: lineage, snapshots, archived WAL. */
export const removeImage = async (project: string, name: string) => {
  await rm(imagePath(project, name), { force: true });
  await rm(metaPath(project, name), { force: true });
  await clearHistory(project, name);
};

/** Sparse: it takes what the archive holds, up to its high-water mark (no TRIM gives space back). */
const WAL_DISK_BYTES = 64 * 2 ** 30;

/** The image's archive disk, created empty (the guest formats it) the first time. */
export const ensureWalDisk = async (project: string, image: string): Promise<string> => {
  const disk = walDisk(project, image);
  if (!existsSync(disk)) {
    await mkdir(join(projectDir(project), "wal"), { recursive: true });
    await writeFile(disk, "");
    await truncate(disk, WAL_DISK_BYTES);
  }
  return disk;
};

export type WalStat = { segments: number; newest: string | null; bytes: number };

export const readWalStat = (project: string, image: string): WalStat | null =>
  existsSync(walStatPath(project, image)) ? (JSON.parse(readFileSync(walStatPath(project, image), "utf8")) as WalStat) : null;

export const writeWalStat = (project: string, image: string, stat: WalStat) => writeFile(walStatPath(project, image), `${JSON.stringify(stat)}\n`);

export const projects = (): string[] => (existsSync(join(STORE, "projects")) ? readdirSync(join(STORE, "projects")).sort() : []);

// --- Registry ---------------------------------------------------------------

/** What runs a guest: unkernel (Linux in WebAssembly) or a native VM (see vm.ts). */
export type Backend = "unkernel" | "vm";
export const BACKENDS: readonly Backend[] = ["unkernel", "vm"];
export const checkBackend = (name: string): Backend => BACKENDS.find((b) => b === name) ?? fail(`no backend '${name}' — ${BACKENDS.join(" or ")}`);

/** The store's default, for throwaway guests and databases that don't name one. PGTR_BACKEND is for scratch stores. */
export const defaultBackend = (): Backend => {
  const set = process.env.PGTR_BACKEND || (existsSync(SETTINGS) && (JSON.parse(readFileSync(SETTINGS, "utf8")) as { backend?: string }).backend);
  return set ? checkBackend(set) : "unkernel";
};
export const setDefaultBackend = async (backend: Backend) => {
  await mkdir(STORE, { recursive: true });
  await writeFile(`${SETTINGS}.tmp`, `${JSON.stringify({ backend })}\n`);
  await rename(`${SETTINGS}.tmp`, SETTINGS);
};

export type Db = {
  name: string;
  project: string;
  port: number;
  /** Where the guest listens behind the daemon. */
  internal: number;
  image: string;
  cpus?: number;
  mem?: number;
  pgOptions?: string;
  /** Missing: the store's default. */
  backend?: Backend;
  pitr: boolean;
};

export const readRegistry = (): Record<string, Db> => (existsSync(REGISTRY) ? (JSON.parse(readFileSync(REGISTRY, "utf8")) as Record<string, Db>) : {});

/** Whether anything here runs on the native VM: the store's default, or a database that asks for it. */
export const usesVm = () => defaultBackend() === "vm" || Object.values(readRegistry()).some((db) => db.backend === "vm");

export const writeRegistry = async (dbs: Record<string, Db>) => {
  await mkdir(STORE, { recursive: true });
  const tmp = `${REGISTRY}.${process.pid}`;
  await writeFile(tmp, `${JSON.stringify(dbs, null, 2)}\n`);
  await rename(tmp, REGISTRY);
};

const errno = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code;

/**
 * Who holds a lock file, read through one descriptor so the pid, inode and age are the same file's;
 * null when there is no lock (its owner released it meanwhile). pgtr writes a lock whole, so an
 * empty one (pid 0) only comes from an older pgtr, and counts as held until it's 10 s old.
 */
export const readLock = (lock: string): { pid: number; ino: number; ageMs: number } | null => {
  let fd: number;
  try {
    fd = openSync(lock, "r");
  } catch (error) {
    if (errno(error) === "ENOENT") return null;
    throw error;
  }
  try {
    const st = fstatSync(fd);
    return { pid: Number(readFileSync(fd, "utf8").trim() || 0), ino: st.ino, ageMs: Date.now() - st.mtimeMs };
  } finally {
    closeSync(fd);
  }
};

/** Its owner is gone: a dead pid, or an empty lock older than 10 s. */
const stale = (held: { pid: number; ageMs: number }) => (held.pid ? !isAlive(held.pid) : held.ageMs > 10_000);

/**
 * Creates `lock` holding this pid, or returns false if it exists. The pid is written to a file of
 * our own first and linked into place, so a lock is never seen empty.
 */
const createLock = async (lock: string): Promise<boolean> => {
  const mine = `${lock}.${process.pid}.${Math.random().toString(36).slice(2)}`;
  await writeFile(mine, String(process.pid));
  try {
    await link(mine, lock);
    return true;
  } catch (error) {
    if (errno(error) === "EEXIST") return false;
    throw error;
  } finally {
    await rm(mine, { force: true });
  }
};

/**
 * Deletes a lock whose owner is gone, and only that one. Deleting by path is unsafe when two
 * processes see the same dead owner: the second would delete the lock the first just took. So
 * clearing takes `<lock>.clearing` first, and under it deletes the lock only if it is still the same
 * file (inode) with the same owner; nobody else can replace a lock that exists. Returns whether it
 * got to look; if another process is clearing, the caller waits and tries again.
 */
export const clearStaleLock = async (lock: string, held: { pid: number; ino: number }): Promise<boolean> => {
  const guard = `${lock}.clearing`;
  if (!(await createLock(guard))) {
    // A clearer that died mid-way leaves its guard; the next one drops it.
    const clearer = readLock(guard);
    if (clearer?.pid && !isAlive(clearer.pid)) await rm(guard, { force: true });
    return false;
  }
  try {
    const now = readLock(lock);
    if (now && now.ino === held.ino && now.pid === held.pid) await rm(lock, { force: true });
    return true;
  } finally {
    await rm(guard, { force: true });
  }
};

/**
 * Takes `lock` for this process: null once it's ours, else the pid of the live process holding it
 * after `waitSec`. A lock whose owner is gone is cleared and taken.
 */
export const acquireLock = async (lock: string, waitSec = 0): Promise<number | null> => {
  const deadline = Date.now() + waitSec * 1000;
  for (;;) {
    if (await createLock(lock)) return null;
    const held = readLock(lock);
    if (!held) continue; // released meanwhile: try again at once
    if (stale(held)) {
      if (!(await clearStaleLock(lock, held))) await sleep(10);
      continue;
    }
    if (Date.now() >= deadline) return held.pid;
    await sleep(50);
  }
};

/**
 * Runs `fn` as the only one starting a guest on this image. Two guests writing one disk would corrupt
 * it, and a guest shows up as running only once it's spawned, so checking alone leaves a gap. The
 * wait covers a first start's baseline run.
 */
export const withStartLock = async <T>(project: string, image: string, fn: () => Promise<T>): Promise<T> => {
  const lock = `${imagePath(project, image)}.starting`;
  const holder = await acquireLock(lock, 240);
  if (holder !== null) throw new UserError(`image '${image}' is being started by process ${holder} — ${lock} (delete it if that process is gone)`);
  try {
    return await fn();
  } finally {
    await rm(lock, { force: true });
  }
};

/**
 * Read, change and write the registry under a lock, so the CLI and the browser view changing it at
 * once can't lose an edit. A lock whose owner is gone is taken over; `fn` may throw to change nothing.
 */
export const updateRegistry = async <T>(fn: (dbs: Record<string, Db>) => T | Promise<T>): Promise<T> => {
  await mkdir(STORE, { recursive: true });
  const lock = `${REGISTRY}.lock`;
  const holder = await acquireLock(lock, 10);
  if (holder !== null) fail(`the registry is locked by process ${holder} — ${lock} (delete it if that process is gone)`);
  try {
    const dbs = readRegistry();
    const result = await fn(dbs);
    await writeRegistry(dbs);
    return result;
  } finally {
    await rm(lock, { force: true });
  }
};

/** Where the daemon reaches its guests: 1000 ports from PGTR_INTERNAL_PORT (default 39000). Stores in use at once need their own. */
const firstInternal = Number(process.env.PGTR_INTERNAL_PORT) || 39000;
export const INTERNAL_PORTS = { from: firstInternal, to: firstInternal + 999 };

/** Seconds between the daemon's tries at a port something else holds (PGTR_PORT_RETRY_SEC, default 30). */
export const portRetrySec = () => Math.max(1, Number(process.env.PGTR_PORT_RETRY_SEC) || 30);

/** The lowest internal port no database has and `taken` (something listening on the host) doesn't rule out. */
export const freeInternalPort = async (dbs: Record<string, Db>, taken: (port: number) => Promise<boolean> = async () => false): Promise<number> => {
  const used = new Set(Object.values(dbs).map((d) => d.internal));
  for (let port = INTERNAL_PORTS.from; port <= INTERNAL_PORTS.to; port++) if (!used.has(port) && !(await taken(port))) return port;
  return fail("no internal port left");
};

export const requireDb = (name: string): Db => readRegistry()[name] ?? fail(`no database '${name}' — pgtr dbs lists them`);
