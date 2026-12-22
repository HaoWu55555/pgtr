/**
 * The native VM backend: the same guest on Apple's Virtualization.framework instead of unkernel, so
 * Postgres runs on the real CPU. vm-tr (https://github.com/swuecho/vm-tr) runs the VM: `setup` puts its
 * pinned release, with its Linux kernel and initrd, in vm/<version>/ in the store. pgtr's own part is
 * vm-init.sh, which the initrd starts as PID 1.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, copyFileSync, existsSync, ftruncateSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { STORE } from "./store.ts";
import { fail, log, run } from "./util.ts";

/** The first release with raw disks and --init. */
const VERSION = "0.5.0";
const SHA256 = "58a7884e0e27ddab8866649fdf87bdc38fac7491527e5627aadd8bf30d20a81b";
const PKG = `vm-tr-v${VERSION}-darwin-arm64`;
const URL = `https://github.com/swuecho/vm-tr/releases/download/v${VERSION}/${PKG}.tar.gz`;

/** A vm-tr of your own instead (laid out as its releases: bin/, share/vm-tr/), to try a build. */
const LOCAL = process.env.PGTR_VM_TR;
const INIT = join(dirname(fileURLToPath(import.meta.url)), "vm-init.sh");
const ROOT = join(STORE, "vm");
export const VM_DIR = LOCAL || join(ROOT, VERSION);
export const VM_TR = join(VM_DIR, "bin", "vm-tr");
const KERNEL = join(VM_DIR, "share", "vm-tr", "vmlinuz");
const INITRD = join(VM_DIR, "share", "vm-tr", "initrd.img");
export const vmBuilt = () => [VM_TR, KERNEL, INITRD].every((path) => existsSync(path));

/** Names what boots a guest, so one on older parts can be told apart. */
const localParts = () => [VM_TR, KERNEL, INITRD].map((path) => (existsSync(path) ? statSync(path).mtimeMs : 0));
export const VM_REV = createHash("sha256")
  .update(readFileSync(INIT))
  .update(LOCAL ? JSON.stringify(localParts()) : VERSION)
  .digest("hex")
  .slice(0, 12);

const install = async () => {
  if (process.arch !== "arm64") fail("the native VM backend needs an Apple silicon Mac");
  if (LOCAL) fail(`PGTR_VM_TR=${LOCAL} has no bin/vm-tr, share/vm-tr/vmlinuz and share/vm-tr/initrd.img`);
  log(`Downloading vm-tr ${VERSION} (~13 MB) from ${URL}`);
  const tmp = join(ROOT, `${VERSION}.${process.pid}.tmp`);
  mkdirSync(tmp, { recursive: true });
  try {
    const file = join(tmp, "vm-tr.tar.gz");
    if (await run(["curl", "-fsSL", "--retry", "3", "-o", file, URL], { allowFailure: true })) fail(`couldn't download ${URL}`);
    if (createHash("sha256").update(readFileSync(file)).digest("hex") !== SHA256) fail(`${URL} isn't the file pgtr expects (sha256)`);
    execFileSync("tar", ["-xzf", file, "-C", tmp], { stdio: ["ignore", "ignore", "pipe"] });
    try {
      renameSync(join(tmp, PKG), VM_DIR);
    } catch (error) {
      if (!vmBuilt()) throw error; // else another pgtr installed it meanwhile
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  log(`✓ ${VM_DIR}`);
};

let installing: Promise<void> | null = null;
/** vm-tr, installed when it's missing (the first time, or after an update). */
export const ensureVm = async () => {
  if (vmBuilt()) return;
  installing ??= install().finally(() => (installing = null));
  await installing;
};

export type VmOptions = { os: string; data: string; ctl: string; disks?: string[]; forward?: number; cpus?: number; mem?: number };

/** Prepares the run folder (and a missing data disk, 4 GiB as unkernel makes them) and returns the VM's command. */
export const vmBoot = (o: VmOptions): string[] => {
  copyFileSync(INIT, join(o.ctl, "init.sh"));
  if (!existsSync(o.data)) {
    const fd = openSync(o.data, "wx");
    ftruncateSync(fd, 4 * 2 ** 30);
    closeSync(fd);
    writeFileSync(join(o.ctl, "mkfs"), ""); // only ever for a file made here
  }
  // The same address for the same image: macOS leases one per MAC for a day, from about 250.
  const mac = createHash("sha256").update(o.data).digest().subarray(0, 6);
  mac[0] = (mac[0]! & 0xfc) | 2; // locally administered, unicast
  return [
    VM_TR,
    "run",
    // The order names them: vda, vdb, …
    ...[`${o.os}:ro`, ...(o.disks ?? []), o.data].flatMap((disk) => ["--disk", disk]),
    ...["--kernel", KERNEL, "--initrd", INITRD, "--cmdline", "console=hvc0 quiet"],
    ...["--mount", `${o.ctl}:/ctl`, "--init", "/ctl/init.sh"],
    ...["--host-loopback", "--mac", [...mac].map((byte) => byte.toString(16).padStart(2, "0")).join(":")],
    ...["--stop-timeout", "0"], // a stop takes the time Postgres needs
    ...(o.forward ? ["--port", `${o.forward}:5432`] : []),
    ...["--cpus", String(o.cpus ?? 1), "--memory", String(o.mem ?? 2048)],
  ];
};
