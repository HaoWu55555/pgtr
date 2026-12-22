/** The native VM backend without booting one: the backend setting, and what the daemon starts. */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, test } from "node:test";

const home = mkdtempSync(join(tmpdir(), "pgtr-vm-"));
process.env.PGTR_HOME = home;
delete process.env.PGTR_BACKEND;
delete process.env.PGTR_VM_TR;

const store = await import("../src/store.ts");
const guest = await import("../src/guest.ts");
const vm = await import("../src/vm.ts");
const { checks } = await import("../src/health.ts");

const fakeParts = () => {
  mkdirSync(join(vm.VM_DIR, "bin"), { recursive: true });
  mkdirSync(join(vm.VM_DIR, "share", "vm-tr"), { recursive: true });
  for (const part of ["bin/vm-tr", "share/vm-tr/vmlinuz", "share/vm-tr/initrd.img"]) writeFileSync(join(vm.VM_DIR, part), "");
};

describe("the native VM backend", () => {
  beforeEach(() => {
    for (const path of ["settings.json", "dbs.json", "vm"]) rmSync(join(home, path), { recursive: true, force: true });
  });

  test("unkernel is the default until the store says otherwise; PGTR_BACKEND wins", async () => {
    assert.equal(store.defaultBackend(), "unkernel");
    await store.setDefaultBackend("vm");
    assert.equal(store.defaultBackend(), "vm");
    process.env.PGTR_BACKEND = "unkernel";
    assert.equal(store.defaultBackend(), "unkernel");
    delete process.env.PGTR_BACKEND;
    assert.throws(() => store.checkBackend("docker"), /unkernel or vm/);
  });

  test("a guest boots in vm-tr or host.ts by its backend; setup's Debian always in unkernel", async () => {
    const ctl = join(home, "run", "a");
    mkdirSync(ctl, { recursive: true });
    const data = join(home, "d.img");
    writeFileSync(data, "kept");
    const boot = { data, ctl, disks: ["/wal.img"], forward: 5 };
    const onVm = (await guest.bootArgs({ ...boot, backend: "vm" })).join(" ");
    assert.ok(onVm.startsWith(`${vm.VM_TR} run --disk ${store.OS_LAYER}:ro --disk /wal.img --disk ${data} `), onVm);
    assert.ok(onVm.includes(`--mount ${ctl}:/ctl --init /ctl/init.sh`) && onVm.includes("--port 5:5432"));
    assert.equal(onVm, (await guest.bootArgs({ ...boot, backend: "vm" })).join(" "), "the same MAC every time");
    assert.ok(existsSync(join(ctl, "init.sh")));
    for (const args of [await guest.bootArgs(boot), await guest.bootArgs({ ...boot, backend: "vm", distro: "debian" })])
      assert.ok(args.some((a) => a.endsWith("host.ts")) && !args.includes(vm.VM_TR));
  });

  test("a missing data disk is made and marked for formatting; one that's there never is", async () => {
    const ctl = join(home, "run", "b");
    mkdirSync(ctl, { recursive: true });
    const data = join(home, "there.img");
    writeFileSync(data, "kept");
    await guest.bootArgs({ data, ctl, backend: "vm" });
    assert.equal(readFileSync(data, "utf8"), "kept");
    assert.equal(existsSync(join(ctl, "mkfs")), false);
    await guest.bootArgs({ data: join(home, "new.img"), ctl, backend: "vm" });
    assert.equal(statSync(join(home, "new.img")).size, 4 * 2 ** 30);
    assert.ok(existsSync(join(ctl, "mkfs")));
  });

  test("a running guest is stale when its backend isn't the one its database should have", async () => {
    const instance = { id: "a", project: "p", image: "a", port: 1, pid: 1, pitr: false, user: "u", db: "d" };
    const old = { ...instance, rev: guest.guestRev("unkernel") }; // from before there was a choice
    const native = { ...instance, backend: "vm" as const, rev: guest.guestRev("vm") };
    assert.deepEqual([guest.staleGuest(old), guest.staleGuest(native)], [false, true]);
    await store.setDefaultBackend("vm");
    assert.deepEqual([guest.staleGuest(old), guest.staleGuest(native)], [true, false]);
    await store.writeRegistry({ a: { name: "a", project: "p", port: 1, internal: 2, image: "a", pitr: false, backend: "unkernel" } });
    assert.deepEqual([guest.staleGuest(old), guest.staleGuest(native)], [false, true]);
  });

  test("doctor asks for the parts only when something runs on the VM", async () => {
    const missing = async () => (await checks(null)).some((i) => i.title.includes("vm-tr"));
    assert.equal(await missing(), false);
    await store.writeRegistry({ a: { name: "a", project: "p", port: 1, internal: 2, image: "a", pitr: false, backend: "vm" } });
    assert.equal(await missing(), true);
    fakeParts();
    assert.equal(await missing(), false);
  });
});
