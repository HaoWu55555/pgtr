# Command reference

`pgtr <command> [options]`. Every command takes `--project <name>` (see
[Projects](getting-started.md#projects)) and `--help`. Where a command takes `<db|img>`, a database
name means the image it serves. When an image has the same name as a database (`pgtr new` makes them
so), `image:<name>` means the image: `pgtr branch old --from image:app-dev`.

## Start here

| Command | |
|---|---|
| `setup [--rebuild] [--packages "<apt packages>"] [--backend vm\|unkernel]` | Install the pinned unkernel and build the OS layer (Debian 13 + PostgreSQL 18 + pgvector). `--rebuild` makes it again; `--packages` adds apt packages. `--backend` sets what runs databases by default, and installs vm-tr for `vm` (see [How it works](how-it-works.md#the-native-vm-backend)). |
| `new <db> --port N [--dump <file> \| --url <uri> \| --from <img>] [--user U] [--db D] [--no-pitr]` | A running database with time travel, in one step. Keeps `<db>-base` as its starting point (except with `--from`). User and database default to `postgres`. |
| `tutorial [--yes]` | Time travel tried out step by step on a real throwaway database, in a project of its own (`pgtr-tutorial`); it offers to delete everything at the end. `--yes` runs it through without asking and deletes its data. `tutorial clean` deletes what one left. |
| `status` | The daemon, every database (port, state, image, connections), free space and a count of problems. |
| `doctor [--fix]` | Every problem, worst first, with the command that fixes it; exits 1 if any is an error. `--fix` removes leftovers of interrupted runs. |
| `ui` | Open the browser view. |
| `reindex <db\|img>` | Rebuild the indexes of databases whose sort order changed after an OS layer update, and record the new collation version. `doctor` says when it's needed. |
| `completion zsh` | Shell completion: `eval "$(pgtr completion zsh)"`. |

## Images

| Command | |
|---|---|
| `image create <name> [--user U] [--db D]` | An empty cluster (trust auth). |
| `image create <name> --from <img>` | A copy of an image. |
| `image create <name> … --dump <file>` / `--url <postgres://…>` | Restore a `pg_dump -Fc` file, or a dump of a live database, into the new cluster (or the `--from` copy): on several guest CPUs with fast-load settings, then `vacuum analyze`. Uses the Mac's `pg_restore` 18+ if there is one (much faster on big dumps), otherwise runs it inside the guest. |
| `image create <name> … --run "<cmd>"` | Then run a command against it with `DATABASE_URL` set (migrations, seeds). This one runs on your Mac, with your tools. |
| `image create <name> … --force` | Replace an existing image of that name. |
| `images [--json]` | The family tree: size, last use, who serves it, snapshots, pins. |
| `branch <new> --from <img\|db>` | Copy an image (pauses a database serving it for a moment). |
| `reset <img\|db> [--from <img>] [--yes]` | Replace an image with a fresh copy of its parent (or `--from`). For a database, then runs `pgtr.json`'s `migrate`. |
| `rm <img> [--yes]` | Delete an image with its history. Refused while a database serves it. |
| `pin <img>` / `unpin <img>` | `gc` never deletes a pinned image. |
| `gc [--older 14d] [--yes]` | List images unused for that long and restores nobody served within a day; `--yes` deletes them. Always prunes time-travel history past retention. Keeps base images, pinned, served, running, and parents of kept images. |
| `run <img\|db> -- <command…>` | Boot the image in a throwaway guest and run a command with `DATABASE_URL` and `PGHOST`/`PGPORT`/`PGUSER`/`PGDATABASE` set. A database serving it is paused meanwhile. |

## Databases

| Command | |
|---|---|
| `db add <name> --port N --image <img> [--pitr] [--cpus N] [--mem MiB] [--pg-options "-c k=v …"] [--backend vm\|unkernel]` | Register a database. It starts on its first connection. |
| `db set <name> [--image <img>] [--port N] [--cpus N] [--mem MiB] [--pg-options …] [--pitr \| --no-pitr] [--backend vm\|unkernel\|default]` | Change it. A new image is served from the next connection. |
| `db back <name>` | Serve the image it served before the last switch. |
| `db rm <name>` | Unregister it (its image is kept). |
| `dbs [--all] [--json]` | This project's databases (`--all`: every project). |
| `url [<db>]` | Its connection URL, and nothing else, so `DATABASE_URL=$(pgtr url)` works. Without a name, the project's only database (it says which names to pick from when there are several). |
| `up [<db>…]` / `down [<db>…]` | Start or stop now (default: every database of the project). A stopped database still wakes on the next connection. |
| `restart [<db>…] [--stale]` | Stop and start again (default: the project's running databases); open connections drop. `--stale`: every running database whose guest code is from before an update, or that isn't on its backend yet (`status` marks them "older code or backend"). |

## Time travel

| Command | |
|---|---|
| `history <db\|img> [--json]` | How far back it can go: for a database, every image it served and its marks; for an image, its snapshots. |
| `mark <db> "<label>"` | A moment to come back to exactly. |
| `restore <db\|img> --to "<time>" [--as <new>] [--checkout]` | Restore a moment into a new image. For a database, the moment picks the image it served then. `--checkout` serves the result on the database. |
| `restore <db> --to-mark "<label>" [--as <new>] [--checkout]` | Restore exactly to a mark (a unique prefix of the label is enough). |
| `diff <a> [<b>] [--to "<time>" \| --to-mark "<label>"] [--rows <table>]… [--schema-only]` | Schema, row counts and (`--rows`) rows: `a` then `b`, or `a` at a moment then `a` now. |

## Daemon

| Command | |
|---|---|
| `daemon on` | Start it at login (LaunchAgent `com.pgtr.daemon`). |
| `daemon off` | Remove the agent and stop the daemon and its databases. |
| `daemon status` | Running or not, and every database's state. |
| `daemon restart` | A new daemon on the code on disk now — after updating pgtr. Running databases stay up and the new daemon adopts them; clients reconnect. Through launchd when the agent is on. |
| `daemon run [--only a,b]` | Run it in the foreground (what the agent runs). |

## Environment variables

| Variable | Default | |
|---|---|---|
| `PGTR_HOME` | `~/.pgtr` | Where everything lives. |
| `PGTR_PROJECT` | from `pgtr.json`, else `default` | The project. |
| `PGTR_IDLE_MIN` | `15` | Minutes without a connection before a database stops. |
| `PGTR_PITR_DAYS` | `3` | How long time-travel history is kept. |
| `PGTR_RESTORE_UNUSED` | `1d` | When a restore nobody served becomes a `gc` candidate. |
| `PGTR_MIN_FREE_GB` | `5` | Below this much free space, branching, restoring and building stop. |
| `PGTR_UI_PORT` | `7433` | The browser view's port. |
| `PGTR_INTERNAL_PORT` | `39000` | The first of the 1000 ports the daemon reaches its guests on. Give a second store used at the same time its own. |
| `PGTR_PORT_RETRY_SEC` | `30` | How often the daemon tries again for a database whose port something else holds. |
| `PGTR_NODE` | this Node | The Node (≥ 24) that runs the guests. `UNKERNEL_NODE` works too. |
| `HTTPS_PROXY` | — | Used for `setup`'s downloads, on the Mac and inside the guest. |

For the tests: `PGTR_GUEST_TESTS=1` and `PGTR_TEST_OS` (see [CONTRIBUTING.md](../CONTRIBUTING.md)).

## `pgtr.json`

Optional, in your repository's root (or any parent of where you run pgtr):

```json
{ "project": "myapp", "migrate": "npm run db:migrate" }
```

| Key | |
|---|---|
| `project` | The project, so you don't need `--project`. |
| `migrate` | Run with `DATABASE_URL` after `pgtr reset` of a database. |

## Exit codes

`0` success; `1` an error (the message says what and usually how to fix it; `doctor` exits 1 when it
finds an error); `130` interrupted with Ctrl-C (whatever was half done is undone first).
