/**
 * PITR's two halves: clean snapshots of a database's image, taken at each stop, and the WAL its
 * guest archives meanwhile. A point in time is the newest snapshot before it plus the WAL after.
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { cloneFile, imagePath, snapshotsDir, walDir } from "./store.ts";
import { stamp } from "./util.ts";

/** `redo`: the first WAL segment recovery from this snapshot reads (pg_controldata's REDO file). */
export type Snapshot = { name: string; path: string; takenAt: string; reason: string; redo?: string };

/** How long snapshots and WAL are kept (PGTR_PITR_DAYS, default 3); the newest snapshot always stays. */
export const retentionMs = () => Number(process.env.PGTR_PITR_DAYS ?? 3) * 86_400_000;

export const snapshots = (project: string, image: string): Snapshot[] => {
  const dir = snapshotsDir(project, image);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => {
      const meta = JSON.parse(readFileSync(join(dir, f), "utf8")) as { takenAt: string; reason: string; redo?: string };
      const name = f.slice(0, -5);
      return { name, path: join(dir, `${name}.img`), ...meta };
    })
    .filter((s) => existsSync(s.path))
    .sort((a, b) => a.takenAt.localeCompare(b.takenAt));
};

/** Copies a stopped image into its snapshots (an APFS clone), then prunes past the retention. */
export const takeSnapshot = async (project: string, image: string, reason: string, redo?: string): Promise<Snapshot> => {
  const dir = snapshotsDir(project, image);
  await mkdir(dir, { recursive: true });
  const now = new Date();
  let name = stamp(now);
  for (let i = 2; existsSync(join(dir, `${name}.img`)); i++) name = `${stamp(now)}-${i}`;
  const path = join(dir, `${name}.img`);
  await cloneFile(imagePath(project, image), path);
  const snapshot = { takenAt: now.toISOString(), reason, ...(redo ? { redo } : {}) };
  await writeFile(join(dir, `${name}.json`), `${JSON.stringify(snapshot)}\n`);
  await prune(project, image);
  return { name, path, ...snapshot };
};

/** Which snapshots fall out of the retention window; the newest always stays. */
export const prunePlan = (snaps: Snapshot[], now: number, keepMs: number): Snapshot[] =>
  snaps.slice(0, -1).filter((s) => Date.parse(s.takenAt) < now - keepMs);

/**
 * Drops snapshots past the retention. The WAL they needed goes at the image's next start, when the
 * guest runs pg_archivecleanup up to the oldest kept snapshot's first segment (`redo`).
 */
export const prune = async (project: string, image: string, now = Date.now()) => {
  const old = prunePlan(snapshots(project, image), now, retentionMs());
  for (const s of old) {
    await rm(s.path, { force: true });
    await rm(s.path.replace(/\.img$/, ".json"), { force: true });
  }
  return old;
};

/** Legacy host-folder archives (before WAL disks): what history shows until the image's next start. */
export const legacyWal = (project: string, image: string): { count: number; newest: number } => {
  const dir = walDir(project, image);
  if (!existsSync(dir)) return { count: 0, newest: 0 };
  const files = readdirSync(dir).filter((f) => !f.endsWith(".tmp"));
  return { count: files.length, newest: Math.max(0, ...files.map((f) => statSync(join(dir, f)).mtimeMs)) };
};
