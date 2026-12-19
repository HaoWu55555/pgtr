/** Talking to the daemon, starting it when needed, and its LaunchAgent. */

import { spawn } from "node:child_process";
import { existsSync, openSync, readFileSync, realpathSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { DaemonInfo, EndpointStatus } from "./daemon.ts";
import { runningInstances, stopInstance } from "./guest.ts";
import { DAEMON_LOG, DAEMON_OUT, DAEMON_SOCK, STORE } from "./store.ts";
import { fail, log, onInterrupt, run, waitFor } from "./util.ts";

const CLI_PATH = join(dirname(fileURLToPath(import.meta.url)), "cli.ts");

/** HTTP over the daemon's unix socket; a JSON body, or the daemon's error. */
export const daemon = (path: string, method = "POST"): Promise<unknown> =>
  new Promise((resolve, reject) => {
    const req = http.request({ socketPath: DAEMON_SOCK, path, method }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (text += chunk));
      res.on("end", () => {
        try {
          const body = JSON.parse(text) as { error?: string };
          if ((res.statusCode ?? 500) >= 400) reject(new Error(body.error ?? `daemon ${path}: HTTP ${res.statusCode}`));
          else resolve(body);
        } catch {
          reject(new Error(`daemon ${path}: bad response`));
        }
      });
    });
    req.on("error", reject);
    req.end();
  });

export const daemonUp = async (): Promise<boolean> => {
  if (!existsSync(DAEMON_SOCK)) return false;
  try {
    await daemon("/status", "GET");
    return true;
  } catch {
    return false;
  }
};

export const endpoints = async () => (await daemon("/status", "GET")) as EndpointStatus[];

/** Which code the daemon runs, and its pid; null when it isn't running or is too old to say. */
export const daemonInfo = async (): Promise<DaemonInfo | null> => {
  try {
    return (await daemon("/info", "GET")) as DaemonInfo;
  } catch {
    return null;
  }
};

/** The daemon, started in the background when it isn't running (and no LaunchAgent restarts it). */
export const ensureDaemon = async () => {
  if (await daemonUp()) return;
  await mkdir(STORE, { recursive: true });
  const out = openSync(DAEMON_OUT, "a");
  const child = spawn(process.execPath, [CLI_PATH, "daemon", "run"], { detached: true, stdio: ["ignore", out, out], env: process.env });
  child.unref();
  if (!(await waitFor(daemonUp, 15))) fail(`the daemon didn't come up — see ${DAEMON_LOG}`);
};

/** Tells a running daemon the registry changed. */
export const reloadDaemon = async () => {
  if (await daemonUp()) await daemon("/reload");
};

/**
 * Runs `fn` while no guest has these images open. The daemon pauses the databases using them
 * (connections wait, the guest stops and, for PITR, is snapshotted) and resumes them after. A guest
 * outside the daemon (a build, `pgtr run`) makes it refuse.
 */
export const quiesce = async (project: string, images: string[], fn: () => Promise<void>): Promise<void> => {
  const paused: string[] = [];
  const resume = async () => {
    for (const name of paused.splice(0)) await daemon(`/resume?id=${name}`).catch(() => {});
  };
  const unregister = onInterrupt(resume);
  try {
    if (await daemonUp())
      for (const e of await endpoints())
        if (e.project === project && images.includes(e.image)) {
          await daemon(`/pause?id=${e.name}`);
          paused.push(e.name);
        }
    for (const i of await runningInstances())
      if (i.project === project && images.includes(i.image)) fail(`image '${i.image}' is open in ${i.id} on :${i.port} — stop it first`);
    await fn();
  } finally {
    await resume();
    unregister();
  }
};

// --- LaunchAgent --------------------------------------------------------------

const LABEL = "com.pgtr.daemon";
const plistPath = join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
const domain = () => `gui/${process.getuid?.() ?? 501}`;
const bootout = () => run(["launchctl", "bootout", `${domain()}/${LABEL}`], { quiet: true, allowFailure: true });

/** Text for a plist <string>: paths may hold &, < or >, which would break the XML. */
export const xmlEscape = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
export const xmlUnescape = (text: string) =>
  text.replace(/&(lt|gt|quot|apos|amp);/g, (_, name: string) => ({ lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" })[name]!);

/** The PGTR_HOME a plist's EnvironmentVariables give, if any. */
export const plistHome = (plist: string): string | null => {
  const home = /<key>PGTR_HOME<\/key><string>([^<]*)<\/string>/.exec(plist)?.[1];
  return home === undefined ? null : xmlUnescape(home);
};

/** The store the login agent serves: its PGTR_HOME, else the default. */
const agentStore = (): string | null => {
  if (!existsSync(plistPath)) return null;
  return resolve(plistHome(readFileSync(plistPath, "utf8")) ?? join(homedir(), ".pgtr"));
};

/** The login agent runs this store's daemon. */
export const agentInstalled = () => agentStore() === resolve(STORE);

/** There is one agent per Mac; a scratch PGTR_HOME must not replace the real one. */
const requireOwnAgent = () => {
  const other = agentStore();
  if (other && other !== resolve(STORE)) fail(`the login agent runs the daemon for ${other}, not ${STORE} — use pgtr daemon run for this store`);
};

/** This Node by a path that survives upgrades: Homebrew's own link rather than its versioned Cellar path. */
const stableNode = (): string => {
  const real = realpathSync(process.execPath);
  return ["/opt/homebrew/bin/node", "/usr/local/bin/node"].find((link) => existsSync(link) && realpathSync(link) === real) ?? process.execPath;
};

/** The LaunchAgent: every value escaped, so a path with &, < or > still makes a valid plist. */
export const agentPlist = (node: string, env: Record<string, string>): string => {
  const str = (text: string) => `<string>${xmlEscape(text)}</string>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${str(LABEL)}
  <key>ProgramArguments</key>
  <array>${[node, CLI_PATH, "daemon", "run"].map(str).join("")}</array>
  <key>EnvironmentVariables</key>
  <dict>${Object.entries(env)
    .map(([k, v]) => `<key>${xmlEscape(k)}</key>${str(v)}`)
    .join("")}</dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>AbandonProcessGroup</key><true/>
  <key>StandardOutPath</key>${str(DAEMON_OUT)}
  <key>StandardErrorPath</key>${str(DAEMON_OUT)}
</dict>
</plist>
`;
};

/** KeepAlive restarts it if it dies; AbandonProcessGroup keeps guests alive across its restarts. */
export const daemonOn = async () => {
  requireOwnAgent();
  if ((await daemonUp()) && !agentInstalled()) await daemon("/shutdown").catch(() => {});
  await waitFor(async () => !(await daemonUp()), 10);
  const node = stableNode();
  const path = [dirname(node), "/opt/homebrew/opt/libpq/bin", "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":");
  const env: Record<string, string> = {
    PATH: path,
    PGTR_HOME: resolve(STORE),
    ...(process.env.PGTR_IDLE_MIN ? { PGTR_IDLE_MIN: process.env.PGTR_IDLE_MIN } : {}),
    ...(process.env.PGTR_NODE ? { PGTR_NODE: process.env.PGTR_NODE } : {}),
  };
  const plist = agentPlist(node, env);
  await mkdir(dirname(plistPath), { recursive: true });
  await mkdir(STORE, { recursive: true });
  await bootout();
  await writeFile(plistPath, plist);
  // bootout returns before launchd has let go of the label; bootstrap fails (I/O error) until it has.
  const loaded = await waitFor(async () => (await run(["launchctl", "bootstrap", domain(), plistPath], { quiet: true, allowFailure: true })) === 0, 10);
  if (!loaded) await run(["launchctl", "bootstrap", domain(), plistPath]);
  if (!(await waitFor(daemonUp, 15))) fail(`the daemon didn't come up — see ${DAEMON_LOG}`);
  log(`daemon on — starts at login\n  ${plistPath}\n  log: ${DAEMON_LOG}`);
};

export const daemonOff = async () => {
  requireOwnAgent();
  await bootout();
  await rm(plistPath, { force: true });
  if (await daemonUp()) await daemon("/shutdown?guests=stop").catch(() => {});
  await waitFor(async () => !(await daemonUp()), 30);
  for (const i of await runningInstances()) if (!i.id.startsWith("build-") && !i.id.startsWith("run-")) await stopInstance(i.id);
  log("daemon off — databases stopped; any pgtr command that needs one starts the daemon again (without login start)");
};

/**
 * A new daemon on the code on disk now. Running guests are left for it to adopt, so databases stay
 * up; their clients reconnect. Through launchd when the login agent runs it, so launchd keeps owning it.
 */
export const daemonRestart = async () => {
  const before = (await daemonUp()) ? ((await daemonInfo())?.pid ?? 0) : null;
  const kicked = agentInstalled() && (await run(["launchctl", "kickstart", "-k", `${domain()}/${LABEL}`], { quiet: true, allowFailure: true })) === 0;
  if (!kicked) {
    if (before !== null) {
      await daemon("/shutdown").catch(() => {});
      if (!(await waitFor(async () => !(await daemonUp()), 30))) fail(`the daemon didn't shut down — see ${DAEMON_LOG}`);
    }
    await ensureDaemon();
  }
  const fresh = async () => {
    const info = await daemonInfo();
    return !!info && info.pid !== before;
  };
  if (!(await waitFor(fresh, 30))) fail(`the daemon didn't come back — see ${DAEMON_LOG}`);
};
