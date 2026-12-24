# pgtr

**Postgres for local development, with git-like branches and time travel.**

Each database is one file on your Mac, served by its own small Linux machine running in
[unkernel](https://github.com/pithings/unkernel) — Linux compiled to WebAssembly, run by Node. No
Docker, no VM to keep running, no Postgres installed on your Mac.

- **Branch a database in milliseconds**, whatever its size: a branch is an APFS clone of its file.
- **Go back in time** to any second of the last three days, or to a mark you set before something
  risky — into a new copy, so nothing is overwritten.
- **Costs nothing while idle**: a database starts on its first connection (~2 s) and stops after
  15 minutes without one. Keep as many as your disk holds.
- **See it all in a browser**: databases, the branch tree, and a timeline you click to restore.

```
your app ──► 127.0.0.1:5432 ──► pgtr daemon ──► Linux guest (unkernel) ── Postgres 18 ── app-dev.img
                                   │ starts the guest on connect, stops it when idle
                                   └ snapshots it at each stop; Postgres archives its WAL meanwhile
```

## Quick start

```bash
git clone https://github.com/HaoWu55555/pgtr.git && cd pgtr
npm ci
npm link                                   # puts `pgtr` on your PATH (or run ./src/cli.ts)

pgtr setup                                 # once: builds the Linux + Postgres 18 layer, 2–3 min
pgtr tutorial                              # optional: try time travel on a throwaway database
pgtr new app-dev --port 5432 --user app --db app
psql postgresql://app@127.0.0.1:5432/app   # starts on connect
```

Then, the things you'll reach for:

```bash
pgtr mark app-dev "before migrate"                   # a moment to come back to, exactly
pgtr restore app-dev --to-mark "before migrate" --checkout   # undo the migration
pgtr db back app-dev                                  # undo the undo
pgtr restore app-dev --to "20 min ago" --checkout    # or any second in the last three days
pgtr branch experiment --from app-dev                 # a full copy, instantly
pgtr diff app-dev --to "1h ago"                       # what changed: schema, row counts, rows
pgtr ui                                               # the browser view
pgtr status                                           # what's running; pgtr doctor if something's off
```

Start from real data with `pgtr new app-dev --port 5432 --dump prod.dump` (a `pg_dump -Fc` file) or
`--url postgres://…`.

## Requirements

- **macOS**, tested on Apple Silicon — branches are APFS clones and the login agent is launchd's.
- **Node ≥ 24**, for pgtr and its guests (unkernel uses WebAssembly JSPI).
- **No Postgres on your Mac.** Without one, pgtr runs `pg_dump` and `pg_restore` inside its guests,
  so imports and `diff` need nothing installed. **Recommended for real data:** libpq 18 or newer
  (`brew install libpq`) — pgtr then restores dumps with it natively, which on a few-hundred-MB dump
  is the difference between minutes and hours.
- **Network once**, for `pgtr setup`.
- About **5 GB free** for a small database; real data needs its size, and every branch only what it
  changes.

## Documentation

| | |
|---|---|
| [Getting started](docs/getting-started.md) | install, setup, your first database, projects, starting at login |
| [Concepts](docs/concepts.md) | images, databases, projects, the daemon |
| [Time travel](docs/time-travel.md) | history, marks, restore, going back, diff, retention |
| [Browser view](docs/browser-view.md) | what the page shows and does |
| [Command reference](docs/cli.md) | every command, option, environment variable and `pgtr.json` |
| [How it works](docs/how-it-works.md) | the guest, the files, the daemon, PITR, security |
| [Troubleshooting](docs/troubleshooting.md) | `status`, `doctor`, logs, common problems, FAQ |

## How it compares

| | pgtr | Docker / OrbStack | Postgres.app / Homebrew | Neon (cloud) |
|---|---|---|---|---|
| Branch a database | milliseconds | copy a volume | copy a data folder | instant |
| Restore to a moment | any second, last 3 days | no | no | yes |
| Idle cost | none — stops itself | an always-on VM | a running server | — |
| Linux sort order (glibc), like production | yes | yes | no (macOS libc) | yes |
| Runs without an account or network | yes | yes | yes | no |
| Speed on heavy queries | **20–30× slower** (emulated CPU); real CPU with the VM backend | native | native | native + network |

## Limits, honestly

- **Speed.** The guest's CPU is emulated. Short queries feel normal; heavy joins and sorts take
  20–30× as long as on the real CPU. Fine for development, not for benchmarking. The native VM backend
  (`pgtr setup --backend vm`, new) runs on the real CPU ([measured](docs/how-it-works.md#speed-of-the-two-backends));
  it needs Apple silicon.
- **macOS only**, for now.
- **Development data only.** Databases listen on 127.0.0.1 with trust authentication.
- **unkernel is young** (0.x). pgtr pins an exact version.
- **Under 4 GB of memory per database** (32-bit WebAssembly).

## Contributing

Bug reports and pull requests are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md). Security issues:
[SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE) © 2026 Hao Wu.

pgtr downloads [unkernel](https://github.com/pithings/unkernel) (MIT, with a GPL-2.0 Linux kernel)
at setup, and builds a local Debian image with PostgreSQL and pgvector from their official
packages; each keeps its own license. The native VM backend, when chosen, downloads
[vm-tr](https://github.com/swuecho/vm-tr) (MIT), whose release includes Alpine's Linux kernel and busybox (GPL-2.0). pgtr doesn't redistribute any of them. Its one runtime
dependency is [postgres.js](https://github.com/porsager/postgres) (Unlicense).
