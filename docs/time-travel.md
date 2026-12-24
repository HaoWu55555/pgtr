# Time travel

A database with time travel on (`--pitr`; `pgtr new` turns it on) can be restored to **any second
of the last three days**, or exactly to a **mark** you set. A restore always makes a **new image**:
the database keeps running untouched until you choose to serve the restored copy, and you can always
switch back.

To try it first on a throwaway database, one step at a time: `pgtr tutorial`.

## Undo a migration

```bash
pgtr mark app-dev "before migrate"
npm run db:migrate                                   # …it went wrong
pgtr restore app-dev --to-mark "before migrate" --checkout
```

`--checkout` serves the restored image on `app-dev` right away. Without it you get the image's
name and can look at it first (`pgtr run <image> -- psql`), compare it (`pgtr diff`), or serve it
later with `pgtr db set app-dev --image <image>`.

A unique start of the label is enough: `--to-mark "before m"`.

## Undo a bad write

```bash
pgtr history app-dev                                 # how far back you can go
pgtr restore app-dev --to "20 min ago" --checkout
pgtr restore app-dev --to "2026-12-02 14:20" --as before-oops
```

Times: `"20 min ago"`, `"2h ago"`, `"3 days ago"`, `"90s ago"`, local `"YYYY-MM-DD HH:MM[:SS]"`, or
ISO 8601. A restore reports the newest transaction it replayed, so you know exactly where it landed.

## Go back

```bash
pgtr db back app-dev        # serve the image it served before the last switch
```

The browser view shows the same as a **Switch back** banner after every switch, and lists the
images a database served before.

## History follows the database

A database's history covers **every image it has served**. If you restored `app-dev` at 15:00 and
served the restored copy, restoring `app-dev` to 14:20 still works: pgtr uses the image `app-dev` was
serving at 14:20. `pgtr history app-dev` lists each image with the time it was served and the marks.

Each database keeps a journal (`~/.pgtr/journal/<db>.jsonl`) of what it served when, its restores,
branches, resets and marks. Removing a database removes its journal.

## Marks

```bash
pgtr mark app-dev "before backfill"
```

On a running database a mark is a Postgres restore point — restoring to it is exact to the
transaction. On a stopped database the mark points at its newest snapshot, which is exactly its
state, without waking it. If it didn't stop cleanly (a crash, a reboot), that snapshot may be behind, so
pgtr starts the database and marks it running.

Two marks may share a label; `--to-mark` picks the newest. The browser view picks the exact one you
click.

## What changed: diff

```bash
pgtr diff app-dev --to-mark "before migrate"         # what the migration did
pgtr diff app-dev --to "1h ago" --rows orders        # the last hour, and orders row by row
pgtr diff main experiment --schema-only              # any two images or databases
```

It prints, the older side (`a`) first:

- **Schema** — a unified diff of `pg_dump --schema-only` of both sides. Exact, but textual: a rename
  reads as a drop and an add.
- **Row counts** — an exact `count(*)` of every table on both sides, and which tables changed or
  exist on one side only. Inserts and deletes show; updates don't change a count. On a big database
  this takes a while; `--schema-only` skips it.
- **Rows** (`--rows <table>`, repeatable) — every row hashed on both sides and matched by primary
  key: how many were added, removed and changed, with the first keys of each.

A moment or mark is restored into a temporary image for the comparison and deleted afterwards.
Nothing is paused or changed. The schema dump runs inside the guests, so it always matches the
server and the Mac needs no Postgres tools.

## How it works

While a time-travel database runs, Postgres archives its write-ahead log (WAL) — gzipped, to a disk
image of its own — and every time the database stops, pgtr takes a snapshot of its image (an APFS
clone, so it's free). To restore to a moment, pgtr clones the newest snapshot before it, boots that
copy in archive recovery, replays the WAL up to the moment, and promotes the result into the new
image. See [How it works](how-it-works.md#time-travel) for the details.

## Retention and disk use

- History is kept for **3 days** (`PGTR_PITR_DAYS`). Older snapshots are pruned at each new snapshot
  and by `pgtr gc`, except the newest of them: the oldest moments you can go back to are replayed
  from it, so history can reach further back than 3 days. The WAL the pruned ones needed is removed
  at the image's next start.
- Archived WAL is small: a 16 MB segment is usually a few KB to a few MB gzipped. Heavy writes (a
  big backfill) archive roughly 1.5–2× the data they write.
- The WAL disk is a sparse file. It only grows on the Mac (pruned space is reused inside it), so it
  levels off at the largest the archive has been. Deleting the image deletes it.
- Every restore leaves an image. `pgtr gc` offers restored images nobody served within a day
  (`PGTR_RESTORE_UNUSED`), and the browser view has a **Clean up** button per database.

## Things to know

- **Restores are accurate to the second** on a running database: pgtr first forces the WAL in
  progress into the archive.
- **A database's first start with time travel takes a few seconds longer**: pgtr boots it once to
  take a base snapshot recovery can use.
- **Turning time travel off and on again starts a fresh history** — the time in between couldn't be
  restored anyway.
- **A database that never idles** has one snapshot per start, so a restore replays everything since
  then; that's correct, just slower for long uptimes.
