/**
 * Making images: the OS layer every guest boots (`setup`), and base images — an empty cluster, a
 * pg_dump restored, a live database copied, or another image changed by a command.
 */

import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import { copyFile } from "node:fs/promises";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import {
  type ExecResult,
  NODE_ENV,
  PG_BIN,
  bootArgs,
  ensureBackend,
  ensureUnkernel,
  forGuest,
  freePort,
  guestExec,
  pgQuery,
  startInstance,
  stopInstance,
} from "./guest.ts";
import {
  type Backend,
  OS_LAYER,
  RUNS,
  clearHistory,
  cloneFile,
  copyImage,
  defaultBackend,
  hasImage,
  imagePath,
  imagesDir,
  readMeta,
  removeImage,
  setDefaultBackend,
  usesVm,
  writeMeta,
} from "./store.ts";
import { VM_DIR, ensureVm, vmBuilt } from "./vm.ts";
import { requireSpace } from "./health.ts";
import { snapshots } from "./snapshots.ts";
import { capture, fail, haltIfInterrupted, log, onInterrupt, run, shellQuote as sq } from "./util.ts";

const DATA_DISK = "32g";
// The OS layer's build disk; its size is also how the guest tells it apart from the 4 GiB data disk.
const OS_DISK_MIB = 3072;

// A one-off bulk load into a throwaway copy: crash safety buys nothing, and one emulated CPU runs
// index builds one at a time.
export const BUILD_CPUS = Math.max(2, Math.min(8, navigator.hardwareConcurrency - 2));
const BUILD_MEM = 3072; // wasm32: the guest tops out under 4 GiB
const BUILD_PG_OPTIONS = [
  "fsync=off",
  "full_page_writes=off",
  "synchronous_commit=off",
  "autovacuum=off",
  "wal_level=minimal",
  "max_wal_senders=0",
  "max_wal_size=8GB",
  "checkpoint_timeout=1h",
  "maintenance_work_mem=256MB",
  `max_parallel_maintenance_workers=${BUILD_CPUS}`,
]
  .map((o) => `-c ${o}`)
  .join(" ");

/** The host's proxy as the guest sees it: 10.0.2.2 is the host's 127.0.0.1. */
const guestProxy = (): string | null => {
  const proxy = process.env.HTTPS_PROXY ?? process.env.https_proxy;
  return proxy ? proxy.replace(/\/\/(localhost|127\.0\.0\.1)(?=[:/]|$)/, "//10.0.2.2") : null;
};

/** Boots, runs `script` in the guest, powers off. A failure throws with the script's output. */
const runInGuest = async (data: string, script: string, title: string, boot: { distro?: string; disks?: string[]; backend?: Backend } = {}) => {
  const ctl = join(RUNS, `oneshot-${process.pid}`);
  await rm(ctl, { recursive: true, force: true });
  await mkdir(ctl, { recursive: true });
  await writeFile(join(ctl, "guest.sh"), "sh /ctl/script.sh > /ctl/out.log 2>&1; echo $? > /ctl/exit\n");
  await writeFile(join(ctl, "script.sh"), script);
  log(`  ${title}…`);
  const [node, ...args] = await bootArgs({ data, ctl, ...boot });
  const consoleFd = openSync(join(ctl, "console.log"), "a");
  await new Promise<void>((resolve) => {
    const child = spawn(node as string, args, { env: { ...process.env, ...NODE_ENV }, stdio: ["ignore", consoleFd, consoleFd] });
    child.on("close", () => resolve());
    child.on("error", () => resolve());
  });
  closeSync(consoleFd);
  const read = (f: string) => readFile(join(ctl, f), "utf8").catch(() => "");
  const out = await read("out.log");
  if ((await read("exit")).trim() !== "0") fail(`${title} failed\n${out}\n--- console ---\n${(await read("console.log")).slice(-3000)}`);
  if (out.trim()) log(out.replace(/^/gm, "    ").trimEnd());
  await rm(ctl, { recursive: true, force: true });
};

/** In unkernel's stock Debian: install Postgres, then copy the root into an ext4 labelled kwroot. */
const OS_SH = (proxy: string | null, packages: string[]) => `
set -e
export PATH=$PATH:/sbin:/usr/sbin
P="${proxy ? `env http_proxy=${proxy} https_proxy=${proxy}` : ""}"
sudo mkdir -p /etc/postgresql-common /usr/share/postgresql-common/pgdg
echo "create_main_cluster = false" | sudo tee /etc/postgresql-common/createcluster.conf >/dev/null
sudo $P curl -fsSL --retry 5 -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc https://www.postgresql.org/media/keys/ACCC4CF8.asc
echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt trixie-pgdg main" | sudo tee /etc/apt/sources.list.d/pgdg.list >/dev/null
sudo $P apt-get -o Acquire::Retries=5 update -qq
sudo $P DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::Retries=5 install -y -qq --no-install-recommends postgresql-18 postgresql-18-pgvector locales e2fsprogs ${packages.join(" ")} >/dev/null
echo "en_US.UTF-8 UTF-8" | sudo tee /etc/locale.gen >/dev/null
sudo locale-gen >/dev/null
OS=$(for d in /sys/block/wd*; do [ $(( $(cat $d/size) / 2048 )) -eq ${OS_DISK_MIB} ] && basename $d; done; true)
[ -n "$OS" ] || { echo "no ${OS_DISK_MIB} MiB disk attached"; exit 1; }
sudo mkfs.ext4 -q -F -L kwroot /dev/$OS
sudo mkdir -p /mnt/os && sudo mount /dev/$OS /mnt/os
sudo cp -ax / /mnt/os/
sudo rm -rf /mnt/os/data/* /mnt/os/tmp/*
echo "OS layer: $(sudo du -sh /mnt/os | cut -f1)"
sudo umount /mnt/os && sync
`;

/** The OS layer (built in unkernel, whatever runs the guests), the native VM's parts if used, and the default backend. */
export const setup = async ({ rebuild = false, packages = [] as string[], backend = undefined as Backend | undefined } = {}) => {
  await ensureUnkernel();
  if (existsSync(OS_LAYER) && !rebuild) log(`OS layer present: ${OS_LAYER}  (--rebuild to make it again)`);
  else await buildOsLayer(packages);
  if (backend === "vm" || usesVm()) {
    if (vmBuilt()) log(`native VM backend present: ${VM_DIR}`);
    else await ensureVm();
  }
  if (!backend) return;
  await setDefaultBackend(backend);
  log(`✓ databases run on ${backend === "vm" ? "the native VM" : "unkernel"} from their next start, unless they have a --backend of their own`);
};

const buildOsLayer = async (packages: string[]) => {
  await mkdir(dirname(OS_LAYER), { recursive: true });
  await mkdir(RUNS, { recursive: true });
  const tmp = `${OS_LAYER}.tmp`;
  const scratch = join(dirname(OS_LAYER), "build-data.tmp");
  await rm(tmp, { force: true });
  await rm(scratch, { force: true });
  await run(["truncate", "-s", `${OS_DISK_MIB}m`, tmp]);
  log("Building the OS layer (Debian 13, Postgres 18 + pgvector, en_US.UTF-8):");
  await runInGuest(scratch, OS_SH(guestProxy(), packages), "installing Postgres", { distro: "debian", disks: [tmp] });
  await rm(scratch, { force: true });
  await rename(tmp, OS_LAYER);
  log(`✓ ${OS_LAYER}`);
};

const EMPTY_SH = (user: string, db: string) => `
set -e
sudo mkdir -p /data/pg /run/postgresql
sudo chown postgres:postgres /data/pg /run/postgresql
sudo -u postgres ${PG_BIN}/initdb -D /data/pg -U ${user} --auth=trust -E UTF8 --locale=en_US.UTF-8 >/dev/null
printf "listen_addresses = '127.0.0.1'\\nunix_socket_directories = '/run/postgresql'\\n" | sudo -u postgres tee -a /data/pg/postgresql.conf >/dev/null
sudo -u postgres ${PG_BIN}/pg_ctl -D /data/pg -l /data/pg/log -w start >/dev/null
${db === "postgres" ? "" : `psql -U ${user} -h 127.0.0.1 -d postgres -qc 'create database "${db}"'`}
psql -U ${user} -h 127.0.0.1 -d ${db} -Atc "select version()"
sudo -u postgres ${PG_BIN}/pg_ctl -D /data/pg -m fast -w stop >/dev/null
`;

/**
 * Builds the image as <name>.building, then swaps it in: only the swap pauses a database that uses
 * the old one. Replacing an existing image needs `force`.
 */
const atomically = async (o: CreateOptions, build: (tmp: string) => Promise<void>) => {
  if (hasImage(o.project, o.name) && !o.force) fail(`image '${o.name}' already exists — --force replaces it`);
  await mkdir(imagesDir(o.project), { recursive: true });
  const tmp = `${o.name}.building`;
  await removeImage(o.project, tmp);
  try {
    await build(tmp);
  } catch (error) {
    await stopInstance(`build-${o.project}-${o.name}`, { snapshot: false, quiet: true }).catch(() => {});
    await removeImage(o.project, tmp);
    throw error;
  }
  const meta = readMeta(o.project, tmp);
  await o.quiesce([o.name], async () => {
    await removeImage(o.project, o.name); // the old data, lineage, snapshots and WAL
    await rename(imagePath(o.project, tmp), imagePath(o.project, o.name));
    await writeMeta(o.project, o.name, meta);
  });
  await removeImage(o.project, tmp);
};

/** "pg_restore (PostgreSQL) 18.1" → 18. */
export const toolMajor = (versionLine: string) => Number(/\(PostgreSQL\) (\d+)/.exec(versionLine)?.[1] ?? 0);

/**
 * A Postgres client tool on the Mac (PATH, then Homebrew's libpq) at least as new as the guests'
 * Postgres, or null. Imports prefer it: a big pg_restore runs many times faster natively than
 * beside Postgres on the guest's emulated CPUs.
 */
const hostTools = new Map<string, string | null>();
export const hostTool = async (name: string): Promise<string | null> => {
  if (hostTools.has(name)) return hostTools.get(name)!;
  let found: string | null = null;
  for (const candidate of [name, `/opt/homebrew/opt/libpq/bin/${name}`, `/usr/local/opt/libpq/bin/${name}`])
    if (toolMajor(await capture([candidate, "--version"])) >= 18) {
      found = candidate;
      break;
    }
  hostTools.set(name, found);
  return found;
};

/** An APFS clone when the file is on the same volume, else a plain copy. */
const cloneOrCopy = async (from: string, to: string) => {
  try {
    await cloneFile(from, to);
  } catch {
    await copyFile(from, to);
  }
};

export type CreateOptions = {
  project: string;
  name: string;
  force: boolean;
  user: string;
  db: string;
  from?: string;
  dump?: string;
  url?: string;
  run?: string;
  /** What runs the guests that build it; missing: the store's default. */
  backend?: Backend;
  /** Runs `fn` while no guest has these images open (the daemon pauses their databases). */
  quiesce: (images: string[], fn: () => Promise<void>) => Promise<void>;
};

/**
 * A temporary guest on a free port, `fn` gets its URL; stopped afterwards whatever happens, also
 * when the CLI is interrupted. An image with time-travel history keeps it whole: the run archives
 * its WAL and takes its snapshot like the database would, so its changes leave no gap.
 */
export const withGuest = async <T>(
  project: string,
  image: string,
  id: string,
  fn: (url: string, port: number, exec: (script: string) => Promise<ExecResult>) => Promise<T>,
  tuning: { bulk?: boolean; backend?: Backend } = {},
): Promise<T> => {
  const port = await freePort();
  const meta = readMeta(project, image);
  const pitr = !tuning.bulk && snapshots(project, image).length > 0;
  const unregister = onInterrupt(() => stopInstance(id, { snapshot: pitr, quiet: true }));
  try {
    await startInstance({
      id,
      project,
      image,
      port,
      quiet: true,
      pitr,
      backend: tuning.backend,
      ...(tuning.bulk ? { cpus: BUILD_CPUS, mem: BUILD_MEM, pgOptions: BUILD_PG_OPTIONS } : {}),
    }).finally(haltIfInterrupted);
    const exec = (script: string) => guestExec(id, script);
    const result = await fn(`postgresql://${meta.user}@127.0.0.1:${port}/${meta.db}`, port, exec).catch(async (error: unknown) => {
      await haltIfInterrupted();
      await stopInstance(id, { snapshot: pitr, quiet: true });
      throw error;
    });
    await haltIfInterrupted();
    await stopInstance(id, { snapshot: pitr, quiet: true, cleanup: true });
    return result;
  } finally {
    unregister();
  }
};

export const createImage = async (o: CreateOptions) => {
  const sources = [o.dump, o.url, o.run && !o.dump && !o.url ? "run" : undefined].filter(Boolean);
  if (sources.length > 1) fail("pick one of --dump, --url, or --from + --run");
  if (o.run && !o.from && !o.dump && !o.url) fail("--run needs --from <image> (or --dump/--url)");
  if (o.dump && !existsSync(o.dump)) fail(`no such dump: ${o.dump}`);
  requireSpace("building an image");
  await ensureBackend(o.backend ?? defaultBackend());

  const id = `build-${o.project}-${o.name}`;
  const build = async (tmp: string) => {
    if (o.from) {
      const from = o.from;
      await o.quiesce([from], () => copyImage(o.project, from, tmp, "create"));
    } else {
      log(`\nInitialising an empty cluster (user ${o.user}, database ${o.db}):`);
      const data = imagePath(o.project, tmp);
      // The first boot creates the 4 GiB data disk; the kernel grows it to the file's size on the next mount.
      await runInGuest(data, "true\n", "creating the data disk", { backend: o.backend });
      await run(["truncate", "-s", DATA_DISK, data]);
      await runInGuest(data, EMPTY_SH(o.user, o.db), "initdb", { backend: o.backend });
      await writeMeta(o.project, tmp, { parent: null, parentBuilt: null, createdAt: new Date().toISOString(), via: "create", user: o.user, db: o.db });
    }
    if (!o.dump && !o.url && !o.run) return;
    const meta0 = readMeta(o.project, tmp);
    await withGuest(
      o.project,
      tmp,
      id,
      async (url, port, exec) => {
        // pg_dump and pg_restore run inside the guest, beside its Postgres: the Mac needs no
        // Postgres tools, and their version always matches the server's.
        const local = `-h 127.0.0.1 -U ${sq(meta0.user)} -d ${sq(meta0.db)}`;
        if (o.dump || o.url) {
          const inGuest = join(RUNS, id, "in.dump");
          const [hostDump, hostRestore] = await Promise.all([hostTool("pg_dump"), hostTool("pg_restore")]);
          if (o.url) {
            log(`\nDumping the source database (pg_dump -Fc${hostDump ? "" : ", in the guest"}):`);
            if (hostDump) await run([hostDump, "-Fc", "--no-owner", "--no-privileges", "-f", inGuest, o.url]);
            else {
              const dumped = await exec(`pg_dump -Fc --no-owner --no-privileges -f /ctl/in.dump ${sq(forGuest(o.url))}`);
              if (dumped.code !== 0) fail(`pg_dump of --url failed:\n${dumped.err.trim()}`);
            }
          } else if (!hostRestore) await cloneOrCopy(o.dump!, inGuest);
          const file = o.dump && hostRestore ? o.dump : inGuest;
          let code: number;
          if (hostRestore) {
            log(`\nRestoring ${o.dump ? basename(o.dump) : "the dump"} (${BUILD_CPUS} guest CPUs):`);
            code = await run([hostRestore, "--no-owner", "--no-privileges", "-j", String(BUILD_CPUS), "-d", url, file], { allowFailure: true });
          } else {
            // Its workers share the guest's emulated CPUs with Postgres, so half of them; no tools on the Mac, at a cost.
            const jobs = Math.max(2, Math.floor(BUILD_CPUS / 2));
            log(
              `\nRestoring ${o.dump ? basename(o.dump) : "the dump"} inside the guest (${jobs} jobs; no pg_restore 18+ on the Mac — installing libpq makes big restores much faster)…`,
            );
            const restored = await exec(`pg_restore --no-owner --no-privileges -j ${jobs} ${local} /ctl/in.dump`);
            if (restored.err.trim()) log(restored.err.trim().replace(/^/gm, "    "));
            code = restored.code;
          }
          if (code !== 0) log("pg_restore reported errors (above) — usually roles or extensions; check the data");
          await rm(inGuest, { force: true });
        }
        if (o.run) {
          log(`\nRunning: ${o.run}`);
          await run(["sh", "-c", o.run], { env: { DATABASE_URL: url } });
        }
        // autovacuum is off for the load, so the planner has no statistics yet.
        if (o.dump || o.url) await pgQuery(port, meta0.user, meta0.db, "vacuum analyze", 60);
      },
      { bulk: true, backend: o.backend },
    );
    const meta = readMeta(o.project, tmp);
    await writeMeta(o.project, tmp, {
      ...meta,
      parent: o.from ?? null,
      parentBuilt: o.from ? readMeta(o.project, o.from).createdAt : null,
      createdAt: new Date().toISOString(),
      via: "create",
      source: o.dump ? basename(o.dump) : o.url ? "a pg_dump of a URL" : (o.from ?? null),
    });
    await recordBaseline(o.project, tmp, id, o.backend);
  };
  await atomically(o, build);
  log(`\n✓ image '${o.name}' in project '${o.project}'`);
};

/**
 * One clean run with archiving on, so the image's copies start time travel without a baseline boot of
 * their own (see ImageMeta.baselineRedo). The run's own archive is dropped unless the image had history.
 */
export const recordBaseline = async (project: string, image: string, id = `baseline-${project}-${image}`, backend?: Backend) => {
  log("\nRecording a time-travel baseline (one clean run with archiving on)…");
  const hadHistory = snapshots(project, image).length > 0;
  await startInstance({ id, project, image, port: await freePort(), quiet: true, pitr: true, baseline: true, backend });
  await stopInstance(id, { snapshot: false, quiet: true, cleanup: true });
  if (!hadHistory) await clearHistory(project, image);
  if (!readMeta(project, image).baselineRedo) fail(`'${image}' stopped without a clean shutdown — no baseline recorded`);
};
