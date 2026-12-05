/**
 * Point-in-time restore. A PITR database archives its WAL to its own disk (wal/<image>.ext4) while
 * it runs and is snapshotted at every stop; a point in time is the newest snapshot at or before it, booted in
 * archive recovery with that WAL up to the target, then promoted — into a new image, leaving the
 * source as it is.
 */

import { existsSync } from "node:fs";
import { open, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { type Instance, freePort, instanceUsing, pgQuery, startInstance, stopInstance } from "./guest.ts";
import { type Snapshot, legacyWal, snapshots } from "./snapshots.ts";
import { RUNS, cloneFile, hasImage, imagePath, readMeta, readWalStat, removeImage, walDir, walDisk, writeMeta } from "./store.ts";
import { fail, localTime, log, onInterrupt, waitFor } from "./util.ts";

/** `wal`: archived segments and their bytes as of the last stop; null before the first stop on a disk. */
export type History = { snapshots: Snapshot[]; wal: { segments: number; bytes: number } | null; from: string | null; to: string | null; live: boolean };

/** The archive's figures are what the guest recorded at its last stop (or a legacy folder's). */
export const history = async (project: string, image: string): Promise<History> => {
  const snaps = snapshots(project, image);
  const stat = readWalStat(project, image);
  const legacy = legacyWal(project, image);
  const live = !!(await instanceUsing(project, image));
  const newestWal = Math.max(stat?.newest ? Date.parse(stat.newest) : 0, legacy.newest);
  const newestSnap = snaps.at(-1) ? Date.parse(snaps.at(-1)!.takenAt) : 0;
  const newest = Math.max(newestWal, newestSnap);
  const to = live ? new Date().toISOString() : newest ? new Date(newest).toISOString() : null;
  const wal = stat ? { segments: stat.segments, bytes: stat.bytes } : legacy.count ? { segments: legacy.count, bytes: 0 } : null;
  return { snapshots: snaps, wal, from: snaps[0]?.takenAt ?? null, to, live };
};

/** The snapshot to start from: the newest taken at or before `target` (the newest of all for none). */
export const pickSnapshot = (snaps: Snapshot[], target: Date | null): Snapshot | null => {
  const eligible = target ? snaps.filter((s) => Date.parse(s.takenAt) <= target.getTime()) : snaps;
  return eligible.at(-1) ?? null;
};

/** Gets the running guest's current WAL segment into the archive, so the newest commits count. */
const flushWal = async (instance: Instance) => {
  const q = <T>(sql: string) => pgQuery<T>(instance.port, instance.user, "postgres", sql);
  try {
    const [row] = await q<{ f: string }>("select pg_walfile_name(pg_switch_wal()) as f");
    // Same timeline, so segment names compare as strings; archive_command synced it before reporting.
    if (row?.f) await waitFor(async () => ((await q<{ w: string | null }>("select last_archived_wal as w from pg_stat_archiver"))[0]?.w ?? "") >= row.f, 30);
  } catch {
    // An idle server has nothing to switch; the archive is already complete.
  }
};

/** recovery_target_time takes Postgres's own format, not ISO's T…Z. */
export const pgTimestamp = (date: Date) => `${date.toISOString().replace("T", " ").replace("Z", "")}+00`;

const recoveryFailedEarly = (error: unknown) => error instanceof Error && /before configured recovery target was reached/.test(error.message);

/**
 * Restores `source` into a new image `as`: to a time, to a named restore point (`point`, exact; its
 * time picks the snapshot), or to exactly one snapshot (`snapshot`, no replay). Returns the newest
 * transaction replayed (null: none after the snapshot).
 */
export const restore = async (o: {
  project: string;
  source: string;
  target: Date | null;
  as: string;
  point?: { name: string; at: Date };
  snapshot?: string;
}): Promise<{ newest: string | null }> => {
  let newest: string | null = null;
  const { project, source, as } = o;
  const snaps = snapshots(project, source);
  if (!snaps.length) fail(`'${source}' has no PITR history — only databases added with --pitr keep one`);
  const live = await instanceUsing(project, source);
  if (live?.pitr) await flushWal(live);

  const base = o.snapshot ? (snaps.find((s) => s.name === o.snapshot) ?? fail(`snapshot ${o.snapshot} of '${source}' is gone (past the time-travel window)`)) : pickSnapshot(snaps, o.point?.at ?? o.target);
  if (!base) fail(`the earliest point '${source}' can go back to is ${localTime(snaps[0]!.takenAt)}`);
  const target = o.point ? null : o.target;
  const when = o.point ? `restore point ${o.point.name}` : o.snapshot ? `its snapshot of ${localTime(base.takenAt)}` : o.target ? localTime(o.target) : "its newest point";

  log(`Restoring '${source}' as of ${when} into '${as}':`);
  log(`  base   snapshot ${localTime(base.takenAt)} (${base.reason})`);

  // The name is ours alone while this runs: a second restore into it stops here rather than
  // deleting this one's work. Everything is built under <as>.building and renamed at the end.
  const lock = `${imagePath(project, as)}.lock`;
  try {
    await writeFile(lock, String(process.pid), { flag: "wx" });
  } catch {
    fail(`a restore into '${as}' is already running (or ${lock} was left behind — delete it if not)`);
  }
  const tmp = `${as}.building`;
  const id = `restore-${project}-${as}`;
  const disk = walDisk(project, source);
  const walFrom = existsSync(disk) ? join(RUNS, `${id}.walsrc.ext4`) : existsSync(walDir(project, source)) ? walDir(project, source) : null;
  const cleanup = async () => {
    await stopInstance(id, { snapshot: false, quiet: true }).catch(() => {});
    await removeImage(project, tmp);
    if (walFrom && walFrom !== walDir(project, source)) await rm(walFrom, { force: true });
    await rm(lock, { force: true });
  };
  const unregister = onInterrupt(cleanup);

  const meta = readMeta(project, source);
  const fresh = async () => {
    await removeImage(project, tmp);
    await cloneFile(base.path, imagePath(project, tmp));
    await writeMeta(project, tmp, {
      parent: source,
      parentBuilt: meta.createdAt,
      createdAt: new Date().toISOString(),
      via: "restore",
      source: meta.source ?? null,
      user: meta.user,
      db: meta.db,
      lastUsedAt: null,
      pinned: false,
      restoredTo: (o.snapshot ? new Date(base.takenAt) : (o.point?.at ?? o.target ?? new Date())).toISOString(),
    });
  };

  const replay = async (to: Date | null) => {
    log(`  replay archived WAL ${o.point ? `up to restore point ${o.point.name}` : to ? `up to ${localTime(to)}` : "to the end of the archive"}…`);
    const recovery = { walFrom: walFrom!, target: to ? pgTimestamp(to) : null, ...(o.point ? { name: o.point.name } : {}) };
    const instance = await startInstance({ id, project, image: tmp, port: await freePort(), quiet: true, recovery });
    try {
      const promoted = await waitFor(async () => {
        const [row] = await pgQuery<{ r: boolean }>(instance.port, instance.user, instance.db, "select pg_is_in_recovery() as r").catch(() => [{ r: true }]);
        return row?.r === false;
      }, 900);
      if (!promoted) fail(`'${as}' was still recovering after 15 minutes — see ${id}'s console log`);
      // Stays at the last transaction recovery applied, after promotion too: what the data is as of.
      const [row] = await pgQuery<{ t: Date | null }>(instance.port, instance.user, instance.db, "select pg_last_xact_replay_timestamp() as t");
      newest = row?.t ? new Date(row.t).toISOString() : null;
      log(newest ? `  newest transaction replayed: ${localTime(newest)}` : "  no transaction replayed after the snapshot");
    } catch (error) {
      await stopInstance(id, { snapshot: false, quiet: true });
      throw error;
    }
    await stopInstance(id, { snapshot: false, quiet: true, cleanup: true });
  };

  try {
    await fresh();
    if (o.snapshot) log("  exactly that snapshot, nothing to replay");
    else if (!walFrom) log("  replay nothing — no archived WAL, so it is that snapshot");
    else {
      if (walFrom !== walDir(project, source)) {
        // What the guest wrote may still be in the Mac's file cache; the clone must see it.
        const fd = await open(disk, "r");
        await fd.sync();
        await fd.close();
        // A clone of the archive disk: the source may be writing to it; ext4's journal makes the copy whole.
        await cloneFile(disk, walFrom);
      }
      try {
        await replay(target);
      } catch (error) {
        // No commit after the target in the archive: the state at the target is the end of the archive.
        if (!target || !recoveryFailedEarly(error)) throw error;
        await fresh();
        await replay(null);
      }
    }
    if (hasImage(project, as)) fail(`image '${as}' appeared while restoring — nothing replaced`);
    const built = readMeta(project, tmp);
    await rename(imagePath(project, tmp), imagePath(project, as));
    await writeMeta(project, as, built);
  } finally {
    await cleanup();
    unregister();
  }
  log("  done");
  return { newest };
};
