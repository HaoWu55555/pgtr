import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";

export class UserError extends Error {}

export const log = (message = "") => console.info(message);

/** A failure the user can act on: the CLI prints the message alone, without a stack. */
// A declaration, not an arrow: only that lets `if (!x) fail(…)` narrow `x`.
export function fail(message: string): never {
  throw new UserError(message);
}

export const run = (
  command: string[],
  options: { cwd?: string; env?: Record<string, string>; allowFailure?: boolean; quiet?: boolean } = {},
): Promise<number> =>
  new Promise((resolve, reject) => {
    const [cmd, ...args] = command;
    const child = spawn(cmd!, args, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: options.quiet ? "ignore" : "inherit",
    });
    child.on("error", (error) => reject(new UserError(`${cmd}: ${error.message}`)));
    child.on("close", (code) => {
      if (code !== 0 && !options.allowFailure) reject(new UserError(`${command.join(" ")} failed (exit ${code})`));
      else resolve(code ?? 1);
    });
  });

/** stdout, trimmed; "" if the command can't run. */
export const capture = (command: string[], env?: Record<string, string>): Promise<string> =>
  new Promise((resolve) => {
    const [cmd, ...args] = command;
    execFile(cmd!, args, { env: { ...process.env, ...env }, maxBuffer: 16 * 1024 * 1024 }, (_error, stdout) => resolve(String(stdout ?? "").trim()));
  });

/** A word quoted for sh. */
export const shellQuote = (word: string) => `'${word.replace(/'/g, "'\\''")}'`;

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Work to undo if the CLI is interrupted (Ctrl-C, SIGTERM): resume a paused database, stop a
 * throwaway guest, remove a half-made image. Returns the unregister to call once it's done.
 */
const cleanups = new Set<() => Promise<unknown>>();
export const onInterrupt = (fn: () => Promise<unknown>) => {
  cleanups.add(fn);
  return () => void cleanups.delete(fn);
};
let interrupted = false;
export const runInterruptCleanups = async () => {
  interrupted = true;
  for (const fn of [...cleanups].reverse()) await fn().catch(() => {});
  cleanups.clear();
};

/** Once interrupted, never returns: the clean-up ends the process, and work still under way mustn't race it. */
export const haltIfInterrupted = async (): Promise<void> => {
  if (interrupted) await new Promise(() => {});
};

/** EPERM means the process exists but isn't ours to signal: alive, all the same. */
export const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

// A wall-clock deadline: a check that is itself slow (a connect timing out on a loaded machine) must
// not stretch the wait, as counting polls did — 90 s of polls once took 20 minutes.
export const waitFor = async (check: () => boolean | Promise<boolean>, seconds: number): Promise<boolean> => {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    if (await check()) return true;
    if (Date.now() >= deadline) return false;
    await sleep(200);
  }
};

export const ago = (iso: string | null | undefined, now = Date.now()): string => {
  if (!iso) return "never";
  const minutes = (now - Date.parse(iso)) / 60_000;
  if (minutes < 60) return `${Math.max(0, Math.round(minutes))}m ago`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)}h ago`;
  return `${Math.round(minutes / 1440)}d ago`;
};

export const confirm = async (question: string, yes: boolean): Promise<boolean> => {
  if (yes) return true;
  if (!process.stdin.isTTY) fail(`${question} — pass --yes to confirm`);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(`${question} [y/N] `);
  rl.close();
  return answer.trim().toLowerCase().startsWith("y");
};

/** "14d", "36h", "90m" → milliseconds. */
export const parseDuration = (text: string): number => {
  const match = /^(\d+(?:\.\d+)?)(m|h|d)$/.exec(text) ?? fail(`'${text}' isn't a duration — e.g. 90m, 36h or 14d`);
  return Number(match[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2] as "m" | "h" | "d"];
};

/**
 * A point in time: "20 min ago", "2h ago", "3 days ago", an ISO timestamp, or a local
 * "YYYY-MM-DD HH:MM[:SS]". Returns a Date.
 */
export const parseTime = (text: string, now = new Date()): Date => {
  const relative = /^(\d+(?:\.\d+)?)\s*(s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?|d|days?)\s+ago$/i.exec(text.trim());
  if (relative) {
    const unit = relative[2]!.toLowerCase()[0] as "s" | "m" | "h" | "d";
    const ms = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[unit];
    return new Date(now.getTime() - Number(relative[1]) * ms);
  }
  const local = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(text.trim());
  if (local) {
    const [, y, mo, d, h, mi, s] = local;
    return new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s ?? 0));
  }
  const parsed = Date.parse(text);
  if (Number.isNaN(parsed)) fail(`'${text}' isn't a time — e.g. "20 min ago", "2026-12-02 14:30" or an ISO timestamp`);
  return new Date(parsed);
};

/** 20261202-143000 in local time, for names. */
export const stamp = (date: Date): string => {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
};

export const localTime = (iso: string | Date): string => {
  const d = typeof iso === "string" ? new Date(iso) : iso;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

/**
 * A short hash of pgtr's own source (every .ts under src/), as it is on disk now. A daemon records
 * it when it starts, so the CLI can tell one that runs code from before a pull.
 */
export const codeRev = (): string => {
  const src = dirname(fileURLToPath(import.meta.url));
  const hash = createHash("sha256");
  for (const file of (readdirSync(src, { recursive: true }) as string[]).filter((f) => f.endsWith(".ts")).sort())
    hash
      .update(file)
      .update("\0")
      .update(readFileSync(join(src, file)))
      .update("\0");
  return hash.digest("hex").slice(0, 12);
};
