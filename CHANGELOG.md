# Changelog

## Unreleased

- **`pgtr tutorial`** walks through time travel on a real throwaway database: mark, a bad migration, diff,
  restore to the mark and to a second, and going back.
- **A second backend: databases on a native VM.** `pgtr setup --backend vm` runs guests on Apple's
  Virtualization.framework, on the real CPU, through [vm-tr](https://github.com/swuecho/vm-tr), instead of
  unkernel's emulated one; `pgtr db set <db> --backend vm` tries it on one database. Same OS layer, images,
  branches and time travel, and an image moves between the two freely. Queries ran 14–47× faster than on unkernel in
  `bench/pg.ts`, small writes 2.6×. unkernel stays the default. Apple silicon only.
- **A database's name always means the database.** `pgtr new` names the image after the database, and
  commands took the image: `restore --to-mark` refused, and after a switch `branch`, `reset`, `diff`
  and `restore` worked on the old image. `image:<name>` names the image when both exist.
- **Time travel keeps its whole window.** Pruning deleted the last snapshot from before the 3 days, which
  the window's first stretch is restored from. A database woken after a few idle days lost everything
  up to its next stop.
- **A crashed guest is noticed**, and the next connection (or `pgtr up`) starts it again, instead of
  the database staying "running" and dropping every connection.
- **An image is never open in two guests**, also when two databases serving it wake at once.
- **A mark after an unclean stop is exact**: it starts the database rather than pointing at the last
  clean stop's snapshot.
- **`pgtr new` checks its port first**, not after the import.
- **Ports are 1024 to 65535 everywhere.** `db set --port` saved one above 65535, which the daemon can't listen
  on, and all three commands took ports below 1024, which macOS keeps for root.
- **Ctrl-C works while a guest is booting.** `pgtr run` (and anything else with a throwaway guest) waited
  for its command to end, or 150 s, because the booting guest deleted the request to stop.
- **`PGTR_INTERNAL_PORT`** moves the ports the daemon reaches its guests on, for two stores in use at once.
- **Node 24 or newer runs pgtr**, not only its guests; on Node 22 or 23, pgtr says so and stops.
  The guests use the same Node unless `PGTR_NODE` names another, and pgtr no longer searches nvm or
  Homebrew for one.

## 0.3.0 — 2026-12-19

- **Restarts after an update.** `pgtr daemon restart` puts the daemon on the code on disk (through
  launchd when the login agent runs it) and keeps every database up; `pgtr restart [<db>…]` stops
  and starts databases. Each guest now records which guest code it runs, so `status`, `doctor` and
  the browser view's banner name databases still on code from before an update, and a daemon that
  is — `pgtr restart --stale` restarts just those databases.
- **Guests run on unkernel's SDK, not its CLI.** Each guest is still its own process, now
  `src/host.ts`, which boots unkernel through its JavaScript API with the same disks, mount, port
  and options. Nothing changes for databases; it opens the SDK's snapshots, block devices and host
  commands to pgtr.
- **Sturdier locks and edges.** The registry lock survives a release mid-check and two processes
  clearing one stale lock; a restore that died no longer leaves a lock to delete by hand. The login
  agent's plist is escaped, so paths with `&`, `<` or `>` work; the browser view stops reading
  oversized requests; a long `PGTR_HOME` puts the control socket in your own temp folder, not `/tmp`.
- **No Postgres tools needed on the Mac.** A small job channel in the guest script runs `pg_dump` and
  `pg_restore` beside the guest's Postgres. `diff` dumps schemas there (always the server's version);
  imports (`image create`/`new` with `--dump`/`--url`) use the Mac's `pg_restore` 18+ when present —
  far faster on big dumps — and the guest otherwise. (`run` and `--run` still use your tools.)
- **Branches start time travel ~10 s sooner.** A clean time-travel stop records its REDO segment in
  the image's lineage, and copies inherit it, so a branch's first time-travel start snapshots itself
  instead of booting once just to make a baseline. Built images end with one such run; the new
  `pgtr image baseline <img>` gives an existing image one.
- **Sort-order drift is caught.** Every start records databases whose collation version no longer
  matches the OS layer's glibc; `doctor` warns, and the new `pgtr reindex` fixes it.

## 0.2.0 — first public release

- **Databases as files.** Each database is an ext4 image served by its own unkernel guest (Debian 13,
  PostgreSQL 18, pgvector, glibc `en_US.UTF-8`). Images are grouped by project and carry their
  lineage.
- **Branches in milliseconds**: `branch`, `reset`, `images`, `pin`, `gc`, `run`.
- **The daemon** owns every database's port, starts a guest on the first connection and stops it
  when idle; restarted, it adopts running guests. `daemon on` starts it at login.
- **Time travel**: WAL archived gzipped to a per-image disk, a snapshot at every stop; `restore` to any
  second of the last three days or exactly to a `mark`; history follows the database across every
  image it served; `db back` undoes a switch.
- **`diff`**: schema, row counts and rows between databases, images or moments.
- **Browser view** on `127.0.0.1:7433`: databases, the image tree, a time-travel timeline, storage
  and the live log.
- **Ease of use and stability**: `new`, `status`, `doctor [--fix]`, zsh completion; self-healing of
  interrupted runs, a free-space floor, start backoff, a locked registry, log rotation, and safe
  Ctrl-C.
