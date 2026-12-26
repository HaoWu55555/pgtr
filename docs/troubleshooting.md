# Troubleshooting

## Start with `status` and `doctor`

```bash
pgtr status        # the daemon, every database, free space, a count of problems
pgtr doctor        # each problem, worst first, with the command that fixes it
pgtr doctor --fix  # also removes leftovers of interrupted runs
```

`doctor` checks the OS layer, unkernel's pinned version and a Node that can run it; whether the
daemon runs; databases whose image is gone, that share a port, can't take their port, or whose last
start failed; free space; and leftovers. The browser view shows the same checks as a banner.

## Logs

| | |
|---|---|
| `~/.pgtr/daemon.log` | Starts, stops, pauses, snapshots, failures (the browser view's **Log** shows it live). |
| `~/.pgtr/daemon.out` | Anything the daemon printed when it crashed. |
| `~/.pgtr/run/<db>/console.log` | A guest's boot and Postgres startup. |
| `~/.pgtr/run/<db>/pg.log` | Postgres's own log, written when its start fails. |

## Common problems

**The first query takes a few seconds.** The database was asleep and is booting (about 2 s; a
time-travel database's very first start takes about 7 s). Set a connect timeout of 10 s or more in
your app.

**"can't listen on :5432 — something else has it".** Another process owns the port:
`lsof -nP -iTCP:5432 -sTCP:LISTEN`. Stop it, and the daemon takes the port within 30 seconds (it
tries again every `PGTR_PORT_RETRY_SEC`, and on `pgtr up`); `pgtr status` shows the database as
`no port` until then. Or move the database: `pgtr db set <db> --port <other>`.

**A database is `failing`.** Its last starts failed; the daemon waits 10 s, 20 s, 40 s… (at most a
minute) between tries. Read its `console.log` and `pg.log`, fix the cause, then `pgtr up <db>` to try
at once.

**"pgtr needs Node 24 or newer".** pgtr and its guests run on Node 24 or newer: install one
(`nvm install 24`, `brew install node`) and run pgtr with it. If the message names `PGTR_NODE`, point
it at Node 24 or newer, or unset it so the guests use the Node that runs pgtr. A Node older than 22.18
can't run TypeScript, so it stops with its own `Unknown file extension ".ts"` before pgtr can say this.

**"no OS layer — run pgtr setup".** Run it; it needs the network once.

**"only N GB free".** Branching, restoring and building stop below 5 GB free (`PGTR_MIN_FREE_GB`).
`pgtr gc` lists what can go.

**Connections hang.** The database is probably paused for a copy; they continue when it's done. A
pause whose command was killed lapses after 15 minutes; `pgtr status` shows `paused`.

**"a restore into X is already running".** Another restore uses that name. If none is running, the
lock was left by a crash: `pgtr doctor --fix` removes it.

**"the sort order changed under …".** The OS layer was rebuilt with a newer glibc, which can sort
text differently, so text indexes built before may be out of order (Postgres warns about the same).
pgtr checks at every start; `pgtr reindex <db|img>` rebuilds the indexes and records the new version.

**"…'s guest was started by an older pgtr and can't run tools".** A database that was already
running when you updated pgtr: `pgtr restart <db>` starts it with the new guest script.

**After updating pgtr.** `pgtr daemon restart` puts the daemon on the new code without stopping
any database. Databases that were running keep their old guest until their next start; `status`
marks them "older code or backend", and `pgtr restart --stale` restarts them all.

**A restore from a dump takes hours.** pgtr found no `pg_restore` 18+ on the Mac and restored inside
the guest. `brew install libpq` (pgtr finds it in Homebrew's `libpq` even off `PATH`) and run it
again: a few-hundred-MB dump then takes minutes.

**Heavy queries are slow.** Expected — the CPU is emulated (20–30× on heavy joins and sorts). Give the
database more CPUs: `pgtr db set <db> --cpus 4`. Or run it on the real CPU, in a native VM:
`pgtr db set <db> --backend vm`.

**The daemon doesn't start at login.** `pgtr daemon on` installs the agent. With a non-default
`PGTR_HOME`, `daemon on`/`off` refuse to replace an agent that serves another store.

## FAQ

**Can I use it in CI?** It needs macOS. On macOS runners it works like locally; a Linux port would
need reflink clones (XFS or Btrfs) and a systemd unit instead of launchd.

**Can my team share images?** Each machine builds its own. Share the dump (or `pgtr.json` and a
seed command), and each developer runs `pgtr new … --dump`.

**Is my data safe?** Restores and diffs never change the source. Branches are independent copies.
Deleting asks first. But it's a development tool: keep anything precious backed up elsewhere.

**How much disk does it use?** An image takes its data's size; branches and snapshots take only what
they change. `pgtr status` and the browser view's **Storage** show the totals.
