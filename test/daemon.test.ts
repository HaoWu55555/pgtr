/** The daemon as a process, with databases that never boot: its control routes and their bookkeeping. */

import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const home = mkdtempSync(join(tmpdir(), "pgtr-daemon-"));
process.env.PGTR_HOME = home;
const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.ts");

const freePort = () =>
  new Promise<number>((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });

const { daemon, daemonInfo, daemonRestart, daemonUp } = await import("../src/client.ts");
const { codeRev } = await import("../src/util.ts");
type Status = { name: string; state: string }[];
const status = async () => (await daemon("/status", "GET")) as Status;
const stateOf = async (name: string) => (await status()).find((e) => e.name === name)?.state;

let child: ChildProcess;
const ports: number[] = [];

before(async () => {
  ports.push(await freePort(), await freePort(), await freePort());
  const db = (name: string, port: number, internal: number) => ({ name, project: "t", port, internal, image: "nothing", pitr: false });
  writeFileSync(join(home, "dbs.json"), JSON.stringify({ a: db("a", ports[0]!, 39901), b: db("b", ports[1]!, 39902) }));
  child = spawn(process.execPath, [CLI, "daemon", "run"], {
    env: { ...process.env, PGTR_HOME: home, PGTR_UI_PORT: String(ports[2]), PGTR_PORT_RETRY_SEC: "1" },
    stdio: "ignore",
  });
  for (let i = 0; i < 100 && !(await daemonUp()); i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(await daemonUp(), "the daemon came up");
});

after(() => {
  if (child.exitCode === null) child.kill("SIGTERM");
});

describe("daemon", () => {
  test("lists every registered database, stopped", async () => {
    assert.deepEqual((await status()).map((e) => [e.name, e.state]).sort(), [
      ["a", "stopped"],
      ["b", "stopped"],
    ]);
  });

  test("pauses are counted: the database stays paused until the last one is released", async () => {
    await daemon("/pause?id=a");
    await daemon("/pause?id=a");
    assert.equal(await stateOf("a"), "paused");
    await daemon("/resume?id=a");
    assert.equal(await stateOf("a"), "paused", "one pause still holds it");
    await daemon("/resume?id=a");
    assert.equal(await stateOf("a"), "stopped");
    await daemon("/resume?id=a");
    assert.equal(await stateOf("a"), "stopped", "an extra resume is harmless");
  });

  test("a connection during a pause waits; resuming lets it try to start", async () => {
    await daemon("/pause?id=b");
    const socket = net.connect({ host: "127.0.0.1", port: ports[1]! });
    await new Promise((r) => socket.once("connect", r));
    const closed = new Promise<number>((resolve) => socket.once("close", () => resolve(Date.now())));
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(socket.destroyed, false, "held while paused");
    const resumed = Date.now();
    await daemon("/resume?id=b");
    // There's no image behind it, so the start fails and the connection is closed — after the resume.
    assert.ok((await closed) >= resumed);
    assert.equal(await stateOf("b"), "stopped");
  });

  test("many reloads at once leave one endpoint per database", async () => {
    await Promise.all(Array.from({ length: 8 }, () => daemon("/reload")));
    const names = (await status()).map((e) => e.name).sort();
    assert.deepEqual(names, ["a", "b"]);
  });

  test("a database taken out of the registry goes away", async () => {
    writeFileSync(join(home, "dbs.json"), JSON.stringify({ a: { name: "a", project: "t", port: ports[0], internal: 39901, image: "nothing", pitr: false } }));
    await daemon("/reload");
    assert.deepEqual(
      (await status()).map((e) => e.name),
      ["a"],
    );
    const refused = await new Promise<boolean>((resolve) => {
      const s = net.connect({ host: "127.0.0.1", port: ports[1]! });
      s.once("connect", () => {
        s.destroy();
        resolve(false);
      });
      s.once("error", () => resolve(true));
    });
    assert.ok(refused, "its port is closed");
  });

  test("failed starts are reported and backed off; asking to wake tries anyway", async () => {
    const connect = () =>
      new Promise<void>((resolve) => {
        const s = net.connect({ host: "127.0.0.1", port: ports[0]! });
        s.on("close", () => resolve());
        s.on("error", () => resolve());
      });
    await connect();
    await connect();
    const a = ((await daemon("/status", "GET")) as { name: string; lastError: string | null; retryIn: number }[]).find((e) => e.name === "a")!;
    assert.match(a.lastError ?? "", /no image 'nothing'/);
    assert.ok(a.retryIn > 5_000, "two failures in a row wait ~10 s");
    const started = Date.now();
    await connect();
    assert.ok(Date.now() - started < 2_000, "a connection during the wait is closed at once");
    await assert.rejects(daemon("/warm?id=a"), /no image 'nothing'/, "a wake tries now, not after the wait");
  });

  test("a port something else holds is reported, not fatal, and taken once it's free", async () => {
    const holder = net.createServer();
    await new Promise<void>((r) => holder.listen(ports[1]!, "127.0.0.1", r));
    writeFileSync(
      join(home, "dbs.json"),
      JSON.stringify({
        a: { name: "a", project: "t", port: ports[0], internal: 39901, image: "nothing", pitr: false },
        c: { name: "c", project: "t", port: ports[1], internal: 39903, image: "nothing", pitr: false },
      }),
    );
    await daemon("/reload");
    let open = true;
    const closeHolder = () => {
      if (!open) return Promise.resolve();
      open = false;
      return new Promise<void>((r) => holder.close(() => r()));
    };
    try {
      type Listening = { name: string; listening: boolean; listenError: string | null }[];
      const c = async () => ((await daemon("/status", "GET")) as Listening).find((e) => e.name === "c")!;
      assert.equal((await c()).listening, false);
      assert.match((await c()).listenError ?? "", /EADDRINUSE/);
      await daemon("/reload");
      assert.equal((await c()).listening, false, "a reload tries again, and it's still taken");
      await closeHolder();
      // No reload: the daemon's own retry (every second here) takes the port.
      for (let i = 0; i < 50 && !(await c()).listening; i++) await new Promise((r) => setTimeout(r, 100));
      assert.equal((await c()).listening, true);
      assert.equal((await c()).listenError, null);
      const accepted = await new Promise<boolean>((resolve) => {
        const s = net.connect({ host: "127.0.0.1", port: ports[1]! });
        s.once("connect", () => {
          s.destroy();
          resolve(true);
        });
        s.once("error", () => resolve(false));
      });
      assert.ok(accepted, "the daemon answers on it");
    } finally {
      // A failure above mustn't leave the port held, which would keep the test process alive.
      await closeHolder();
    }
  });

  test("/info says which code it runs", async () => {
    assert.deepEqual(await daemonInfo(), { rev: codeRev(), pid: child.pid });
  });

  test("unknown routes and databases are errors", async () => {
    await assert.rejects(daemon("/nope"), /unknown \/nope/);
    await assert.rejects(daemon("/pause?id=zzz"), /no database 'zzz'/);
  });

  test("shutdown removes the control socket and exits", async () => {
    const { DAEMON_SOCK } = await import("../src/store.ts");
    await daemon("/shutdown");
    const code = await new Promise<number | null>((resolve) => child.once("exit", resolve));
    assert.equal(code, 0);
    assert.ok(!existsSync(DAEMON_SOCK));
  });
});

describe("daemon restart", () => {
  after(async () => {
    if (await daemonUp()) await daemon("/shutdown?guests=stop").catch(() => {});
  });

  test("starts one when none runs, and replaces a running one", async () => {
    // Not the login agent's store, so this goes through the socket, never launchd.
    process.env.PGTR_UI_PORT = String(ports[2]);
    await daemonRestart();
    const first = await daemonInfo();
    assert.ok(first, "a daemon came up");
    await daemonRestart();
    const second = await daemonInfo();
    assert.ok(second && second.pid !== first.pid, "a new daemon, not the same one");
    assert.equal(second.rev, codeRev());
  });
});
