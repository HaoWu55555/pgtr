# Getting started

## Install

```bash
git clone https://github.com/HaoWu55555/pgtr.git && cd pgtr
npm ci
npm link            # optional: puts `pgtr` on your PATH; otherwise run ./src/cli.ts
```

pgtr needs **Node ≥ 24**: Node runs its TypeScript directly (it strips the types), so there's no
build step, and the guests need WebAssembly JSPI. Set `PGTR_NODE` to run the guests on a different
Node. Node 24 needs a flag for JSPI and Node 26 has it built in — pgtr asks the binary which.

## Set up once

```bash
pgtr setup
```

This downloads unkernel (a pinned version) and builds `~/.pgtr/os/pg18.ext4`: Debian 13 with
PostgreSQL 18 and pgvector from the official PostgreSQL apt repository and the `en_US.UTF-8` locale,
about 400 MB. Every database boots this same file read-only. It takes 2–3 minutes and is the
only step that needs the network.

- More apt packages: `pgtr setup --rebuild --packages "postgresql-18-postgis-3"`.
- Behind a proxy, set `HTTPS_PROXY`; pgtr passes it into the guest (as `10.0.2.2`, which is the
  Mac's `127.0.0.1` seen from a guest).
- `pgtr doctor` checks that everything is in place.

## Try time travel

```bash
pgtr tutorial
```

A guided run on a small throwaway database: mark, break it, restore to the mark, restore to a second,
and undo the undo. It shows each command and runs it for real, and offers to delete everything at the end.

## Your first database

```bash
pgtr new app-dev --port 5432 --user app --db app
```

That creates an empty cluster (user `app`, database `app`, trust authentication), adds a database
called `app-dev` on port 5432 with time travel on, starts it and prints its URL:

```bash
psql postgresql://app@127.0.0.1:5432/app
```

From existing data instead:

```bash
pgtr new app-dev --port 5432 --dump prod.dump          # a pg_dump -Fc file
pgtr new app-dev --port 5432 --url postgres://…        # pg_dump of a live database
pgtr new app-dev --port 5432 --from <image>            # a branch of an image you already have
```

A dump is restored on several guest CPUs with fast-load settings, then analyzed. If the Mac has
`pg_restore`/`pg_dump` 18 or newer (on `PATH`, or Homebrew's `libpq`), pgtr uses them; otherwise it
runs them inside the guest, which needs nothing installed but is much slower on big dumps (a 300 MB
dump: about 10 minutes natively, over 2 hours inside). For real data, `brew install libpq`. `new` keeps the
starting point as `app-dev-base`, so `pgtr reset app-dev` can always go back to it. `--no-pitr`
skips time travel.

Point your app's `DATABASE_URL` at the printed URL. The database starts on the first connection
(about 2 s; a time-travel database's very first start takes about 7 s) and stops after 15 minutes
with no connection.

## Projects

Images are grouped by project, so two repositories can both have an image called `main`. pgtr picks
the project from, in order: `--project`, `PGTR_PROJECT`, a `pgtr.json` in the current directory or
above, then `default`.

```json
{ "project": "myapp", "migrate": "npm run db:migrate" }
```

`migrate` is optional; pgtr runs it with `DATABASE_URL` set after `pgtr reset` of a database, so a
reset database is migrated straight away. Commit `pgtr.json` to share the setup with your team.

## Start at login

The daemon — which owns the ports and starts databases on demand — starts by itself whenever a
command needs it. To have it running after a reboot too:

```bash
pgtr daemon on        # a LaunchAgent (com.pgtr.daemon); `pgtr daemon off` removes it
```

## Shell completion

```bash
eval "$(pgtr completion zsh)"     # in ~/.zshrc: commands, database and image names
```

## Next

- [Concepts](concepts.md) — what images, databases and projects are.
- [Time travel](time-travel.md) — marks, restores, going back, diff.
- [Browser view](browser-view.md) — `pgtr ui`.
