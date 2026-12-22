# How it works

## The guest

[unkernel](https://github.com/pithings/unkernel) is a real Linux kernel compiled to WebAssembly.
Node loads it like a module; programs inside are ordinary arm64 Linux binaries, run by its built-in
CPU emulator with a JIT. Each running database is one Node process — a *guest* — that runs
unkernel through its JavaScript SDK (`src/host.ts`), so a database is as cheap to start and stop as a
process, a guest that crashes takes no other with it, and nothing is needed on the Mac but Node.

A guest boots three things:

| | Inside the guest | On the Mac |
|---|---|---|
| **OS layer**, read-only | `/` | `~/.pgtr/os/pg18.ext4`, shared by every guest |
| **Data disk** | `/data` (the Postgres data directory) | the image, `projects/<p>/images/<name>.img` |
| **Control folder** (9p) | `/ctl` | `~/.pgtr/run/<db>/` |

plus, for a time-travel database, its **WAL disk** (`projects/<p>/wal/<image>.ext4`, mounted at
`/walarchive`).

The OS layer is Debian 13 with PostgreSQL 18 and pgvector from the official PostgreSQL apt
repository and glibc's `en_US.UTF-8` — so text sorts the way it does on a Linux production server.
`pgtr setup` builds it by booting unkernel's stock Debian, installing the packages, and copying the
result into an ext4 image labelled `kwroot`.

The guest runs `/ctl/guest.sh`, which starts Postgres with the database's options, waits for a
`stop` file to appear in `/ctl`, then stops Postgres cleanly and powers off. Postgres listens inside
the guest on port 5432, which unkernel forwards to an internal port on the Mac's `127.0.0.1`.

### The native VM backend

`pgtr setup --backend vm` makes a native VM run the guests instead: Linux on Apple's
Virtualization.framework, on the real CPU, run by [vm-tr](https://github.com/swuecho/vm-tr). The OS layer, the
images, `guest.sh` and everything built on them are the same, so an image can move between backends.

- `src/vm.ts` puts vm-tr's pinned release (the program, a Linux kernel and an initrd) in `vm/<version>/` and
  starts one `vm-tr run` process per guest; macOS runs the VM itself in a helper process of its own. Only
  `setup` still boots unkernel, to make the OS layer.
- The disks are the same ext4 files, attached as they are (`--disk`, not vm-tr's own `.vmtr` format). A flush in
  the guest is `F_FULLFSYNC` on the Mac, as in unkernel: a commit Postgres has reported is on the drive.
- vm-tr's initrd runs `src/vm-init.sh` from the run folder as PID 1 (`--init`). It mounts the disks the way
  unkernel does, runs `guest.sh` and closes the file system before powering off.
- vm-tr forwards the port, passes connections to `10.0.2.2` to the Mac's `127.0.0.1` (`--host-loopback`), and
  keeps the clock right, which stands still in a VM while the Mac sleeps. Outbound traffic goes through macOS's
  NAT, with one address per image.

### Tools inside the guest

`guest.sh` also watches `/ctl/exec/` for job scripts. pgtr drops `pg_dump`, `pg_restore` and the like
there to run them beside the guest's own Postgres and reads back their output and exit code. `diff`
always dumps schemas this way, so the tool matches the server. Imports use the Mac's `pg_restore` 18+
when there is one, because a big restore is many times faster with the client's work done natively
rather than on the guest's emulated CPUs alongside Postgres; without one they run in the guest (a
dump file reaches it as an APFS clone in its control folder).

### Sort order

Text sorts by glibc's `en_US.UTF-8` rules, like a Linux production server. Postgres records the
collation version each database was created with; a rebuilt OS layer with a newer glibc may sort
differently, which leaves text indexes out of order. At every start pgtr asks Postgres which
databases' recorded version no longer matches, keeps the answer in the image's lineage, and
`pgtr doctor` reports it; `pgtr reindex` rebuilds those databases' indexes and records the new
version.

## Images and branches

An image is an ext4 disk image holding one Postgres data directory. It's a sparse file: it takes
what the data takes. A branch, a snapshot and a restore all start with `cp -c` — an APFS clone,
which is instant and shares every block until one side writes. Lineage (parent, how, when, pinned)
lives beside each image in a `.json` file.

Copies are only taken of a stopped image, so they're consistent: the daemon pauses a running
database for the moment it takes.

## The daemon

```
app ──► 127.0.0.1:5432 (daemon listens) ──► 127.0.0.1:39000 (guest, forwarded) ──► Postgres
```

The daemon reads the registry (`dbs.json`) and listens on each database's port itself, holding it
even while the database is stopped. A port something else already holds is tried again every
`PGTR_PORT_RETRY_SEC` (30 s) and on every reload, so the database comes up once it's free. The first
connection to a stopped database boots its guest on an internal port (39000 and up) and the daemon
relays bytes both ways; later connections go straight through. After `PGTR_IDLE_MIN` minutes with
none, it stops the guest.

It's controlled over HTTP on a unix socket (`~/.pgtr/daemon.sock`): the CLI asks it to reload the
registry, pause and resume a database around a copy, warm or stop one. Pauses are counted (the last
release lets connections through) and lapse after 15 minutes in case the process that asked died.
A restarted daemon adopts the guests that are still running. A guest that dies on its own leaves its
database stopped, and the next connection starts it again. Starting one takes a lock on its image, so
two guests never write the same disk. It also serves the
[browser view](browser-view.md).

## Time travel

A time-travel database starts Postgres with `archive_mode=on`. Each finished WAL segment is gzipped
by `archive_command` onto the WAL disk, and the file system is synced before Postgres may recycle
the segment. When the database stops, pgtr records which segment the shutdown checkpoint needs
(`pg_controldata`) and takes a snapshot of the image (an APFS clone).

To restore to time T:

1. If the database is running, force the current segment into the archive (`pg_switch_wal`) and
   wait until Postgres reports it archived.
2. Clone the newest snapshot taken at or before T, and clone the WAL disk.
3. Boot the copy in archive recovery with `recovery_target_time = T` (or `recovery_target_name` for
   a mark) and `restore_command` reading from the cloned WAL disk.
4. Wait for promotion, read `pg_last_xact_replay_timestamp()` — what the copy now ends at — stop
   it, and rename it to the new image.

If recovery reaches the end of the archive before T, nothing was committed after T, so the end of
the archive *is* the state at T; pgtr replays to the end instead.

A database's journal (`journal/<db>.jsonl`) records which image it served when, so a restore to T
uses the image the database was serving at T. Pruning happens inside the guest at start:
`pg_archivecleanup` removes segments older than the oldest kept snapshot needs.

## Files

```
~/.pgtr/                         PGTR_HOME
  os/pg18.ext4                   the read-only root every guest boots
  pkg/                           unkernel, pinned
  vm/<version>/                  vm-tr, for the native VM backend, when it's used
  settings.json                  the default backend, once chosen
  dbs.json                       the registry (written under a lock)
  daemon.sock                    the daemon's control socket
  daemon.log(.1), daemon.out     its log (rotated at 5 MB) and crash output
  journal/<db>.jsonl             what each database served, restores, branches, marks
  run/<db>/                      a running guest: console.log, instance.json, guest.sh
  projects/<p>/images/           <name>.img + <name>.json
  projects/<p>/snapshots/<i>/    time-travel snapshots
  projects/<p>/wal/<i>.ext4      archived WAL; <i>.json its size at the last stop
```

## Security model

pgtr is for development data on your own machine.

- Databases listen on `127.0.0.1` only, with trust authentication.
- The control socket is a unix socket in your home folder.
- The browser view listens on `127.0.0.1` only; every API call needs a token minted at daemon start,
  and requests must carry the server's own `Host`/`Origin` (no cross-site calls, no DNS rebinding);
  it can't be framed.
- Guests can reach the network through the Mac (`10.0.2.2` is the Mac's `127.0.0.1`), like any
  local process.
- Names (images, databases, projects) are restricted to `a-z 0-9 . _ -`, so none can escape the store.

## Why it's slower

The guest's CPU is emulated: every arm64 instruction is translated to WebAssembly, and every memory
access goes through a software MMU. Short queries are dominated by I/O and feel native; heavy joins
and sorts take 20–30× as long as on the real CPU. More guest CPUs (`--cpus`) let Postgres spread heavy queries across
parallel workers, which helps. The [native VM backend](#the-native-vm-backend) has no emulation at all.

### Speed of the two backends

`bench/pg.ts` on an Apple M4 (macOS 26.0, 22 December 2026): 2 guest CPUs, 2 GB of memory, 200,000 orders
with about 600,000 lines (106 MB), median of three runs.

| | Native VM | unkernel | VM is faster by |
|---|---|---|---|
| Join four tables and aggregate | 331 ms | 9.3 s | 28× |
| Sort all the order lines | 183 ms | 3.7 s | 20× |
| Exact vector search (20,000 vectors) | 5.2 ms | 242 ms | 47× |
| CPU math | 71 ms | 1.9 s | 27× |
| Load the data | 1.8 s | 37 s | 21× |
| Build the indexes | 0.26 s | 5.5 s | 21× |
| 2,000 single-row lookups, one by one | 0.32 s | 1.2 s | 3.7× |
| Small write transactions, 4 clients | 552/s | 211/s | 2.6× |
| Start a database | 0.9 s | 1.8 s | 2× |

The benchmark's other queries were 14–39× faster on the VM, and both backends returned the same rows. The Mac had
its usual apps open; a second round gave the VM about the same times and unkernel mostly slower ones.
Your own numbers will differ: `npm run bench`, and `PGTR_BACKEND=vm npm run bench`, measure them.
