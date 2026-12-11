/**
 * The daemon with stand-in guests: PGTR_NODE is a script whose "guest" holds its image for a moment and
 * exits without ever serving Postgres. Enough to see what gets started, when, and never twice at once.
 */

import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const home = mkdtempSync(join(tmpdir(), "pgtr-fake-"));
process.env.PGTR_HOME = home;
const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.ts");
const P = "t";
const opened = join(home, "opened");

const { daemon, daemonUp, endpoints } = await import("../src/client.ts");
const { UNKERNEL_VERSION, freePort } = await import("../src/guest.ts");
const { readJournal } = await import("../src/journal.ts");
const ops = await import("../src/ops.ts");
const { takeSnapshot } = await import("../src/snapshots.ts");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const write = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const image = (name: string) => write(join(home, "projects", P, "images", `${name}.img`), name);
/** "open <image>", or "overlap <image>" when another stand-in still had it, one per start. */
const starts = (name: string) => (existsSync(opened) ? readFileSync(opened, "utf8") : "").split("\n").filter((l) => l.endsWith(`/${name}.img`));

const FAKE_HOST = `
import { appendFileSync, rmSync, writeFileSync } from "node:fs";
const data = process.argv[process.argv.indexOf("--data") + 1];
let what = "open";
try { writeFileSync(data + ".held", "", { flag: "wx" }); } catch { what = "overlap"; }
appendFileSync(${JSON.stringify(opened)}, what + " " + data + "\\n");
setTimeout(() => { rmSync(data + ".held", { force: true }); }, 1500);
`;

let child: ChildProcess;
let guest: ChildProcess;
const ports: Record<string, number> = {};

/** Connects and resolves with what came back before the close. */
const connect = (name: string) =>
  new Promise<string>((resolve) => {
    let got = "";
    const s = net.connect({ host: "127.0.0.1", port: ports[name]! });
    s.on("data", (d) => {
      got += d;
      s.destroy();
    });
    s.on("error", () => {});
    s.on("close", () => resolve(got));
  });
const stateOf = async (name: string) => (await endpoints()).find((e) => e.name === name)?.state;

before(async () => {
  write(join(home, "os", "pg18.ext4"), "");
  write(join(home, "pkg", "node_modules", "unkernel", "dist", "node.mjs"), "");
  write(join(home, "pkg", "node_modules", "unkernel", "package.json"), `{ "version": "${UNKERNEL_VERSION}" }`);
  write(join(home, "host.mjs"), FAKE_HOST);
  const node = join(home, "node");
  write(
    node,
    `#!/bin/sh\n[ "$1" = --version ] && { echo ${process.version}; exit; }\n[ "$1" = -e ] && { printf true; exit; }\nexec "${process.execPath}" "${join(home, "host.mjs")}" "$@"\n`,
  );
  chmodSync(node, 0o755);

  const dbs: Record<string, unknown> = {};
  for (const [name, img, pitr] of [
    ["crash", "crash", false],
    ["one", "shared", false],
    ["two", "shared", false],
    ["tt", "unclean", true],
  ] as const) {
    image(img);
    ports[name] = await freePort();
    dbs[name] = { name, project: P, port: ports[name], internal: await freePort(), image: img, pitr };
  }
  writeFileSync(join(home, "dbs.json"), JSON.stringify(dbs));

  // A guest already running for `crash`, which the daemon adopts.
  const internal = (dbs.crash as { internal: number }).internal;
  const serve = `require("node:net").createServer((s) => s.write("hi")).listen(${internal}, "127.0.0.1", () => console.log("up"))`;
  guest = spawn(process.execPath, ["-e", serve, `${join(home, "run", "crash")}:/ctl`], { stdio: ["ignore", "pipe", "ignore"] });
  await new Promise((r) => guest.stdout!.once("data", r));
  const instance = { id: "crash", project: P, image: "crash", port: internal, pid: guest.pid, pitr: false, user: "postgres", db: "postgres" };
  write(join(home, "run", "crash", "instance.json"), JSON.stringify(instance));

  child = spawn(process.execPath, [CLI, "daemon", "run"], {
    env: { ...process.env, PGTR_UI_PORT: String(await freePort()), PGTR_NODE: node },
    stdio: "ignore",
  });
  for (let i = 0; i < 100 && !(await daemonUp()); i++) await sleep(100);
  assert.ok(await daemonUp(), "the daemon came up");
});

after(() => {
  guest?.kill("SIGKILL");
  child?.kill("SIGTERM");
});

describe("stand-in guests", () => {
  test("a guest that dies is noticed, and the next connection starts another", async () => {
    assert.equal(await stateOf("crash"), "running");
    assert.equal(await connect("crash"), "hi");
    const exited = new Promise((r) => guest.once("exit", r));
    guest.kill("SIGKILL");
    await exited;
    assert.equal(await stateOf("crash"), "stopped");
    await connect("crash");
    assert.equal(starts("crash").length, 1, "a new guest was started");
  });

  test("two databases on one image never have it open at once", async () => {
    await Promise.all([connect("one"), connect("two")]);
    const seen = starts("shared");
    assert.ok(seen.length >= 1);
    assert.ok(
      seen.every((l) => l.startsWith("open ")),
      seen.join("\n"),
    );
    assert.ok(!existsSync(join(home, "projects", P, "images", "shared.img.starting")), "the start lock is released");
  });

  test("a mark after an unclean stop starts the database rather than pointing at an older snapshot", async () => {
    // A start cleared baselineRedo and no clean stop set it again: the image is ahead of its snapshot.
    await takeSnapshot(P, "unclean", "stop", "000000010000000000000003");
    await assert.rejects(ops.mark("tt", "before migrate"), /did not come up/);
    assert.equal(starts("unclean").length, 1, "it was started");
    assert.deepEqual(readJournal("tt"), [], "no mark is recorded when it can't be exact");
  });
});
