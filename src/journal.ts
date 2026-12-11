/**
 * What happened to each database, one JSON line per event in journal/<db>.jsonl: which image it
 * served when, restores, branches, resets and marks. A database's history across images, the undo
 * target and the "never served" cleanup rule all read it. The CLI and the daemon both append.
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { appendFile, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { STORE } from "./store.ts";

export type JournalEvent =
  | { at: string; kind: "serve"; image: string; prev: string | null; why: string }
  | { at: string; kind: "restore"; image: string; from: string; to: string | null; mark?: string }
  | { at: string; kind: "branch"; image: string; from: string }
  | { at: string; kind: "reset"; image: string; parent: string }
  /** `point`: a Postgres restore point (exact); `snapshot`: the state was that snapshot (stopped). */
  | { at: string; kind: "mark"; label: string; image: string; point: string | null; lsn?: string; snapshot?: string };

const DIR = () => join(STORE, "journal");
const file = (db: string) => join(DIR(), `${db}.jsonl`);

/** Events never cross into another database's line, and one line is one write, so appends from two processes don't interleave. */
export const record = async (db: string, event: JournalEvent) => {
  await mkdir(DIR(), { recursive: true });
  await appendFile(file(db), `${JSON.stringify(event)}\n`);
};

export const readJournal = (db: string): JournalEvent[] =>
  existsSync(file(db))
    ? readFileSync(file(db), "utf8")
        .split("\n")
        .filter(Boolean)
        .flatMap((line) => {
          try {
            return [JSON.parse(line) as JournalEvent];
          } catch {
            return [];
          }
        })
        .sort((a, b) => a.at.localeCompare(b.at))
    : [];

export const dropJournal = (db: string) => rm(file(db), { force: true });

/**
 * Drops events from before `cutoff`, keeping the newest switch before it (history still needs to
 * know what was served then). Rewritten in place; returns how many went.
 */
export const trimJournal = async (db: string, cutoff: Date) => {
  const events = readJournal(db);
  const old = events.filter((e) => Date.parse(e.at) < cutoff.getTime());
  const keep = old.filter((e) => e.kind === "serve").at(-1);
  const dropped = old.filter((e) => e !== keep);
  if (!dropped.length) return 0;
  const kept = events.filter((e) => !dropped.includes(e));
  const tmp = `${file(db)}.${process.pid}`;
  await writeFile(tmp, kept.map((e) => `${JSON.stringify(e)}\n`).join(""));
  await rename(tmp, file(db));
  return dropped.length;
};

/** Every journal, for rules that ask whether an image was ever served anywhere. */
export const allJournals = (): Map<string, JournalEvent[]> =>
  new Map(
    existsSync(DIR())
      ? readdirSync(DIR())
          .filter((f) => f.endsWith(".jsonl"))
          .map((f) => [f.slice(0, -6), readJournal(f.slice(0, -6))] as const)
      : [],
  );

export type Stretch = { image: string; from: string | null; to: string | null };

/**
 * The images a database served, in order. The first stretch has no start: history from before the
 * journal began belongs to the image it served first. `current` covers a database with no serve
 * events yet (registered before the journal existed).
 */
export const stretches = (events: JournalEvent[], current: string): Stretch[] => {
  const serves = events.filter((e): e is Extract<JournalEvent, { kind: "serve" }> => e.kind === "serve");
  if (!serves.length) return [{ image: current, from: null, to: null }];
  const out: Stretch[] = [];
  const first = serves[0]!;
  if (first.prev) out.push({ image: first.prev, from: null, to: first.at });
  serves.forEach((s, i) => {
    out.push({ image: s.image, from: out.length ? s.at : null, to: serves[i + 1]?.at ?? null });
  });
  return out;
};

/** The image the database served at `t`. */
export const imageAt = (list: Stretch[], t: Date): string => {
  const at = t.getTime();
  const found = [...list].reverse().find((s) => !s.from || Date.parse(s.from) <= at);
  return (found ?? list[0]!).image;
};

/** What `back` switches to: the image served before the current one. */
export const previousImage = (events: JournalEvent[]): string | null => {
  const serves = events.filter((e) => e.kind === "serve");
  return (serves.at(-1) as { prev: string | null } | undefined)?.prev ?? null;
};

/** Images the database served before, newest first, without the current one. */
export const recentlyServed = (events: JournalEvent[], current: string, limit = 10): { image: string; until: string }[] => {
  const seen = new Set([current]);
  const out: { image: string; until: string }[] = [];
  for (const e of [...events].reverse()) {
    if (e.kind !== "serve" || !e.prev || seen.has(e.prev)) continue;
    seen.add(e.prev);
    out.push({ image: e.prev, until: e.at });
    if (out.length >= limit) break;
  }
  return out;
};

export const marks = (events: JournalEvent[]) => events.filter((e): e is Extract<JournalEvent, { kind: "mark" }> => e.kind === "mark");

/**
 * A mark by `@<its time>` (exact, what the page sends), else by its exact label (the newest wins
 * when labels repeat), else by a unique prefix of its label.
 */
export const findMark = (events: JournalEvent[], query: string) => {
  const all = marks(events).reverse();
  if (query.startsWith("@")) return all.find((m) => m.at === query.slice(1)) ?? null;
  const exact = all.find((m) => m.label === query);
  if (exact) return exact;
  const prefixed = all.filter((m) => m.label.startsWith(query));
  const labels = new Set(prefixed.map((m) => m.label));
  return labels.size === 1 ? prefixed[0]! : labels.size > 1 ? { ambiguous: [...labels] } : null;
};

/** Images some database has served at some point (by any journal). */
export const everServed = (journals: Map<string, JournalEvent[]>): Set<string> => {
  const out = new Set<string>();
  for (const events of journals.values())
    for (const e of events)
      if (e.kind === "serve") {
        out.add(e.image);
        if (e.prev) out.add(e.prev);
      }
  return out;
};
