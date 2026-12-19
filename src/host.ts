/**
 * One guest's host process: boots unkernel through its SDK, in-process. pgtr spawns one per guest
 * (detached), so a guest that crashes or hangs takes nothing else with it, and the daemon can stop
 * one by its pid. The arguments are the subset of unkernel's CLI that pgtr used; the run folder
 * stays visible as `--mount <ctl>:/ctl` in `ps`, which is how pgtr recognises its guests.
 *
 *   node host.ts --sdk <unkernel/dist/node.mjs> --distro <os layer | debian> [--disk <img>]…
 *     --data <img> --mount <dir>:/ctl [--forward <host>:<guest>] [--cpus N] [--mem MiB] [--input <text>]
 *
 * Exits with the guest's code: 0 when it powers off, 1 for a boot failure.
 */

import { existsSync } from "node:fs";
import { enableCompileCache } from "node:module";
import { type Socket, createServer } from "node:net";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

enableCompileCache?.();

// The few SDK calls used here. unkernel is installed at setup into the store, not into pgtr's
// node_modules, so it is imported by path and typed by hand.
type GuestSocket = { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array>; close(): Promise<void> };
type Vm = {
  write(data: Uint8Array | string): void;
  connect(port: number): Promise<GuestSocket>;
  exited: Promise<{ code: number; reason: string }>;
};
type Sdk = {
  createKernel(options: Record<string, unknown>): Promise<Vm>;
  loadKernelModule(src: URL, options?: { smp?: boolean }): Promise<WebAssembly.Module>;
  bundledKernelUrl: URL;
  bundledBoot(module: WebAssembly.Module): { datadisk?: Uint8Array };
  createImageFromKwsparse(path: string, bytes: Uint8Array): Promise<{ size: number }>;
  fetchDistro(name: string): Promise<string>;
  nodeFs(dir: string): unknown;
};

const log = (message: string) => process.stderr.write(`[host] ${message}\n`);
const die = (message: string): never => {
  log(message);
  process.exit(1);
};

const { values: o } = parseArgs({
  options: {
    sdk: { type: "string" },
    distro: { type: "string" },
    disk: { type: "string", multiple: true },
    data: { type: "string" },
    mount: { type: "string" },
    forward: { type: "string" },
    cpus: { type: "string" },
    mem: { type: "string" },
    input: { type: "string" },
  },
  strict: true,
});

if (!o.sdk || !o.distro || !o.data) die("--sdk, --distro and --data are required");
const mount = o.mount ? /^(.+):(\/[^:]*)$/.exec(o.mount) : null;
if (o.mount && !mount) die(`--mount DIR:GUESTPATH, not ${o.mount}`);
const forward = o.forward ? /^(\d+):(\d+)$/.exec(o.forward) : null;
if (o.forward && !forward) die(`--forward HOSTPORT:GUESTPORT, not ${o.forward}`);
const cpus = Number(o.cpus ?? 1);
const memoryMiB = Number(o.mem ?? 2048);
if (!Number.isInteger(cpus) || cpus < 1) die(`--cpus: a whole number of CPUs, not ${o.cpus}`);
if (!(memoryMiB > 0)) die(`--mem: MiB, not ${o.mem}`);

const sdk = (await import(pathToFileURL(o.sdk!).href)) as Sdk;

// More than one CPU needs the SMP kernel (patched from the bundle) and CPU threads, which the SDK
// starts from a worker.
const kernel = await sdk.loadKernelModule(sdk.bundledKernelUrl, { smp: cpus > 1 });
// A bare name is one of unkernel's own distros (setup boots its Debian); anything else is a file.
const distro = /^[a-z0-9]+$/.test(o.distro!) && !existsSync(o.distro!) ? await sdk.fetchDistro(o.distro!) : o.distro!;
if (!existsSync(o.data!)) {
  const template = sdk.bundledBoot(kernel).datadisk ?? die("the kernel carries no data disk template");
  const made = await sdk.createImageFromKwsparse(o.data!, template);
  log(`data disk: created ${o.data} (${made.size / 1048576} MiB)`);
}

let resolveVm: (vm: Vm) => void = () => {};
const booted = new Promise<Vm>((resolve) => (resolveVm = resolve));

/** One host connection relayed to the guest's loopback over vsock, half-closes included. */
const relay = async (sock: Socket, guestPort: number) => {
  sock.on("error", () => {});
  let guest: GuestSocket;
  try {
    guest = await (await booted).connect(guestPort);
  } catch (error) {
    log(`forward to guest port ${guestPort}: ${(error as Error).message}`);
    sock.resetAndDestroy();
    return;
  }
  const writer = guest.writable.getWriter();
  const reader = guest.readable.getReader();
  sock.on("close", (hadError) => {
    if (hadError) writer.abort().catch(() => {});
    else guest.close().catch(() => {});
  });
  sock.on("data", (chunk: Buffer) => {
    sock.pause();
    writer.write(new Uint8Array(chunk)).then(
      () => sock.resume(),
      () => sock.destroy(),
    );
  });
  sock.on("end", () => void writer.close().catch(() => {}));
  sock.resume();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!sock.write(value)) await new Promise((resolve) => sock.once("drain", resolve).once("close", resolve));
    }
    sock.end();
  } catch {
    sock.resetAndDestroy();
  }
};

// Listen before booting, so a port already taken fails at once rather than after the boot.
if (forward) {
  const [hostPort, guestPort] = [Number(forward[1]), Number(forward[2])];
  const server = createServer({ allowHalfOpen: true, pauseOnConnect: true }, (sock) => void relay(sock, guestPort));
  await new Promise<void>((resolve) => {
    server.once("error", (error) => die(`--forward ${o.forward}: ${error.message}`));
    server.listen(hostPort, "127.0.0.1", () => resolve());
  });
  server.on("error", (error) => log(`forward ${hostPort}: ${error.message}`));
  server.unref();
}

let vm: Vm;
try {
  vm = await sdk.createKernel({
    kernel,
    distro,
    memoryMiB,
    cpus,
    worker: cpus > 1,
    // The order sets the device names: the distro is wda, then the extra disks, then the data disk.
    disks: [...(o.disk ?? []).map((path) => ({ kind: "file", path })), { kind: "file", path: o.data }],
    // 10.0.2.2 is the host's 127.0.0.1, for setup's proxy and imports from a local server.
    net: { kind: "net", backend: { kind: "direct" }, hostLoopback: true },
    mounts: mount ? { [mount[2]!]: { fs: sdk.nodeFs(mount[1]!) } } : {},
    onOutput: (bytes: Uint8Array) => process.stdout.write(bytes),
    log: (message: string) => process.stderr.write(`${message}\n`),
  });
} catch (error) {
  die(`boot failed: ${(error as Error).stack ?? error}`);
}
resolveVm(vm!);
if (o.input) vm!.write(o.input);

const { code, reason } = await vm!.exited;
log(`kernel exited: ${reason} (code ${code})`);
process.exit(code);
