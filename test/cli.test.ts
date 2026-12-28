/** The CLI as a process: what it prints and how it exits, against a throwaway store (no daemon, no guests). */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.ts");
const home = mkdtempSync(join(tmpdir(), "pgtr-cli-"));
const images = join(home, "projects", "t", "images");
mkdirSync(images, { recursive: true });
const image = (name: string, parent: string | null) => {
  writeFileSync(join(images, `${name}.img`), name);
  writeFileSync(
    join(images, `${name}.json`),
    JSON.stringify({ parent, parentBuilt: null, createdAt: "2026-12-01T00:00:00Z", via: parent ? "branch" : "create", user: "dev", db: "devdb" }),
  );
};
image("base", null);
image("work", "base");
// A second project with one database, for `url` without a name.
mkdirSync(join(home, "projects", "solo", "images"), { recursive: true });
writeFileSync(join(home, "projects", "solo", "images", "only.img"), "only");
writeFileSync(
  join(home, "projects", "solo", "images", "only.json"),
  JSON.stringify({ parent: null, parentBuilt: null, createdAt: "2026-12-01T00:00:00Z", via: "create", user: "app", db: "app" }),
);
writeFileSync(
  join(home, "dbs.json"),
  JSON.stringify({
    "t-dev": { name: "t-dev", project: "t", port: 25998, internal: 39998, image: "work", pitr: true },
    plain: { name: "plain", project: "t", port: 25997, internal: 39997, image: "base", pitr: false },
    "solo-dev": { name: "solo-dev", project: "solo", port: 25996, internal: 39996, image: "only", pitr: false },
  }),
);

const pgtr = (...args: string[]): Promise<{ code: number; out: string; err: string }> =>
  new Promise((resolve) => {
    execFile(process.execPath, [CLI, "--project", "t", ...args], { env: { ...process.env, PGTR_HOME: home, PGTR_PROJECT: "" } }, (error, out, err) =>
      resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, out: String(out), err: String(err) }),
    );
  });

describe("cli", () => {
  test("help with no command", async () => {
    const r = await pgtr();
    assert.equal(r.code, 0);
    assert.match(r.out, /pgtr — Postgres with branches and time travel/);
  });
  test("an unknown command fails with the help", async () => {
    const r = await pgtr("frobnicate");
    assert.equal(r.code, 1);
    assert.match(r.err, /unknown command 'frobnicate'/);
  });
  test("an unknown option fails clearly", async () => {
    const r = await pgtr("images", "--nope");
    assert.equal(r.code, 1);
    assert.match(r.err, /nope/);
  });
  test("images --json lists the tree's data", async () => {
    const r = await pgtr("images", "--json");
    assert.equal(r.code, 0);
    const rows = JSON.parse(r.out) as { name: string; parent: string | null; dbs: string[] }[];
    assert.deepEqual(
      rows.map((x) => [x.name, x.parent, x.dbs]),
      [
        ["base", null, ["plain"]],
        ["work", "base", ["t-dev"]],
      ],
    );
  });
  test("images draws the tree", async () => {
    const r = await pgtr("images");
    assert.match(r.out, /base[\s\S]*└ work/);
    assert.match(r.out, /t-dev :25998/);
  });
  test("the tutorial needs a terminal or --yes, and says when there's nothing to clean", async () => {
    const r = await pgtr("tutorial");
    assert.equal(r.code, 1);
    assert.match(r.err, /run it in a terminal, or with --yes/);
    assert.match((await pgtr("tutorial", "--yes")).err, /run pgtr setup once/);
    assert.match((await pgtr("tutorial", "clean")).out, /nothing left/);
    assert.match((await pgtr("tutorial", "nope")).err, /usage: pgtr tutorial/);
  });
  test("deleting without a terminal needs --yes", async () => {
    image("spare", "base");
    const r = await pgtr("rm", "spare");
    assert.equal(r.code, 1);
    assert.match(r.err, /pass --yes to confirm/);
    assert.ok(existsSync(join(images, "spare.img")));
    assert.equal((await pgtr("rm", "spare", "--yes")).code, 0);
    assert.ok(!existsSync(join(images, "spare.img")));
  });
  test("a served image can't be deleted, even with --yes", async () => {
    const r = await pgtr("rm", "work", "--yes");
    assert.equal(r.code, 1);
    assert.match(r.err, /behind t-dev/);
  });
  test("bad names are refused", async () => {
    const r = await pgtr("branch", "Bad Name", "--from", "base");
    assert.equal(r.code, 1);
    assert.match(r.err, /bad image name/);
  });
  test("branch copies and pin marks", async () => {
    assert.equal((await pgtr("branch", "copy1", "--from", "t-dev")).code, 0);
    assert.equal((await pgtr("pin", "copy1")).code, 0);
    const rows = JSON.parse((await pgtr("images", "--json")).out) as { name: string; parent: string; pinned?: boolean }[];
    assert.deepEqual(
      rows.find((x) => x.name === "copy1"),
      { ...rows.find((x) => x.name === "copy1"), parent: "work", pinned: true },
    );
  });
  test("history of a database before its journal exists", async () => {
    const r = await pgtr("history", "t-dev");
    assert.equal(r.code, 0);
    assert.match(r.out, /t-dev served:\s+work\s+the start → now/);
  });
  test("mark needs time travel, then a snapshot", async () => {
    assert.match((await pgtr("mark", "plain", "x")).err, /no time travel/);
    assert.match((await pgtr("mark", "t-dev", "x")).err, /no history yet/);
  });
  test("restore validates before booting anything", async () => {
    assert.match((await pgtr("restore", "t-dev", "--to", "in 5 minutes")).err, /isn't a time/);
    assert.match((await pgtr("restore", "t-dev", "--to", "1 min ago", "--to-mark", "x")).err, /not both/);
    assert.match((await pgtr("restore", "work", "--to-mark", "x")).err, /needs a database/);
    assert.match((await pgtr("restore", "base", "--checkout")).err, /--checkout needs a database/);
  });
  test("db back with nothing earlier", async () => {
    const r = await pgtr("db", "back", "t-dev");
    assert.equal(r.code, 1);
    assert.match(r.err, /nothing to go back to/);
  });
  test("gc lists nothing to do on a fresh store", async () => {
    const r = await pgtr("gc");
    assert.equal(r.code, 0);
    assert.match(r.out, /no image unused for more than 14d/);
  });
  test("a blank PGTR_PROJECT counts as unset", async () => {
    const r = await new Promise<{ code: number; out: string }>((resolve) =>
      execFile(process.execPath, [CLI, "images", "--json"], { env: { ...process.env, PGTR_HOME: home, PGTR_PROJECT: "" } }, (error, out) =>
        resolve({ code: error ? 1 : 0, out: String(out) }),
      ),
    );
    assert.equal(r.code, 0);
    assert.deepEqual(JSON.parse(r.out), []);
  });
  test("doctor names each problem with its fix, and fails on errors", async () => {
    const r = await pgtr("doctor");
    assert.equal(r.code, 1);
    assert.match(r.out, /✗ no OS layer at .*\n\s+fix: pgtr setup/);
    assert.match(r.out, /! the daemon isn't running/);
  });
  test("status lists every database and points at doctor", async () => {
    const r = await pgtr("status");
    assert.equal(r.code, 0);
    assert.match(r.out, /daemon not running/);
    assert.match(r.out, /t-dev\s+:25998\s+stopped\s+t\/work\s+time travel/);
    assert.match(r.out, /problem\(s\) — pgtr doctor/);
  });
  test("new checks its arguments before making anything", async () => {
    assert.match((await pgtr("new", "x")).err, /usage: pgtr new <db> --port N/);
    assert.match((await pgtr("new", "t-dev", "--port", "26001")).err, /'t-dev' already exists/);
    assert.match((await pgtr("new", "work", "--port", "26001")).err, /image 'work' already exists/);
    assert.match((await pgtr("new", "y", "--port", "99999")).err, /--port takes a port number/);
  });
  test("new checks its port before making anything", async () => {
    assert.match((await pgtr("new", "z", "--from", "base", "--port", "25998")).err, /:25998 is already t-dev's port/);
    const holder = net.createServer();
    await new Promise<void>((r) => holder.listen(0, "127.0.0.1", r));
    try {
      const { port } = holder.address() as net.AddressInfo;
      assert.match((await pgtr("new", "z", "--from", "base", "--port", String(port))).err, /something else listens on/);
    } finally {
      await new Promise((r) => holder.close(r));
    }
    assert.ok(!existsSync(join(images, "z.img")), "no image is left to block the next try");
  });
  test("new, db add and db set refuse a port the daemon can't listen on", async () => {
    const before = readFileSync(join(home, "dbs.json"), "utf8");
    for (const port of ["80", "1023", "65536", "70000"])
      for (const args of [
        ["new", "z", "--from", "base"],
        ["db", "add", "z", "--image", "base"],
        ["db", "set", "plain"],
      ]) {
        const r = await pgtr(...args, "--port", port);
        assert.equal(r.code, 1, `${args.join(" ")} --port ${port}`);
        assert.match(r.err, /--port takes a port number from 1024 to 65535/);
      }
    assert.equal(readFileSync(join(home, "dbs.json"), "utf8"), before, "nothing was registered or changed");
  });
  test("completion for zsh, and the names it asks for", async () => {
    assert.match((await pgtr("completion", "zsh")).out, /compdef _pgtr pgtr/);
    assert.deepEqual((await pgtr("_complete", "dbs")).out.trim().split("\n").sort(), ["plain", "solo-dev", "t-dev"]);
    assert.ok((await pgtr("_complete", "images")).out.includes("work"));
  });
  test("url of a database", async () => {
    assert.equal((await pgtr("url", "t-dev")).out.trim(), "postgresql://dev@127.0.0.1:25998/devdb");
  });
  test("url without a name: the project's only database, and only the URL", async () => {
    const r = await pgtr("url", "--project", "solo");
    assert.equal(r.code, 0);
    assert.equal(r.out, "postgresql://app@127.0.0.1:25996/app\n");
  });
  test("url without a name names the choices, or says there are none", async () => {
    const several = await pgtr("url");
    assert.equal(several.code, 1);
    assert.match(several.err, /project 't' has 2 databases \(t-dev, plain\) — pgtr url <db>/);
    const none = await pgtr("url", "--project", "empty");
    assert.equal(none.code, 1);
    assert.match(none.err, /project 'empty' has no database — pgtr new <db> --port N/);
  });
});
