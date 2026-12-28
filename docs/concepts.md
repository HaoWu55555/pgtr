# Concepts

pgtr has four ideas: **images**, **databases**, **projects** and the **daemon**.

## Images

An image is a Postgres data directory in a single file (an ext4 disk image), for example
`~/.pgtr/projects/myapp/images/main.img`. Beside it, `main.json` records its lineage: which image
it was copied from, how (`create`, `branch`, `reset`, `restore`), when it was last used, whether
it's pinned, and which user and database to connect as.

Copying an image is an APFS clone: it takes milliseconds whatever the size, and the copy shares
every block with the original until one of them changes. So a branch of a 5 GB database costs
almost nothing until you write to it.

```bash
pgtr images                         # the family tree
pgtr branch experiment --from main  # a copy
pgtr reset experiment --yes         # back to a fresh copy of its parent
pgtr pin experiment                 # gc leaves it alone
pgtr rm experiment --yes
pgtr gc                             # list images unused for 14 days (and restores nobody served); --yes deletes
```

Images don't run by themselves. To query one, a database serves it — or `pgtr run <image> -- <cmd>`
boots it in a throwaway guest for one command.

## Databases

A database is a name, a port on your Mac (1024 to 65535) and the image behind it, recorded in
`~/.pgtr/dbs.json`:

```bash
pgtr db add app-dev --port 5432 --image main --pitr
pgtr db set app-dev --image experiment    # serve another image (a "checkout")
pgtr db back app-dev                      # serve the one before
pgtr dbs
```

Changing the image a database serves is how you switch between branches: your app keeps the same
URL. The database's open connections drop for a moment; connection pools reconnect.

A database with **time travel** (`--pitr`, on by default with `pgtr new`) keeps a history you can
restore from — see [Time travel](time-travel.md). Each database also keeps a journal of which images
it served when.

Options per database: `--cpus` and `--mem` for its guest (unkernel's defaults are one CPU and 2 GB;
more CPUs let Postgres run heavy queries in parallel), and `--pg-options "-c work_mem=64MB …"` for
Postgres settings that apply to that database's runs only. `--backend vm` runs it on a native VM instead
of unkernel (see [How it works](how-it-works.md#the-native-vm-backend)).

## Projects

A namespace for images, so unrelated repositories don't collide. See
[Getting started](getting-started.md#projects). Databases have globally unique names and ports; the
images they serve belong to their project.

## The daemon

One background process owns every database's port. When a connection arrives for a stopped
database, it boots the guest (about 2 s), then relays the connection; after 15 idle minutes
(`PGTR_IDLE_MIN`) it stops the guest cleanly. Commands start the daemon when they need it;
`pgtr daemon on` also starts it at login.

While a database is being copied (branch, reset, restore with checkout), the daemon **pauses** it:
it stops the guest so the copy is consistent, holds new connections, and lets them through when the
copy is done.

A database's state is one of `stopped`, `starting`, `running`, `stopping`, `paused`, or `failing`
(its last start failed; it retries with a growing delay so a reconnect loop can't hammer it).

## Guests

Every running database is its own Linux guest: an unkernel process (or a native VM) booting the shared, read-only
OS layer (Debian + PostgreSQL 18) with the image as its data disk. Guests share nothing but that
read-only file, and each can use a different number of CPUs. See [How it works](how-it-works.md).
