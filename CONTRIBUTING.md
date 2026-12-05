# Contributing

Thanks for helping. Bug reports with the output of `pgtr doctor` and the relevant log lines (see
[Troubleshooting](docs/troubleshooting.md#logs)) are the most useful thing you can send.

## Setup

```bash
git clone <this repository> pgtr && cd pgtr
npm ci
./src/cli.ts setup        # the OS layer, needed for the guest tests and for trying changes
```

pgtr is TypeScript run directly by Node (≥ 22.18), with no build step. Two rules follow from that:
relative imports end in `.ts`, and type-only imports say `type`. Node only — no Bun or Deno APIs.

## Tests

```bash
npm test                  # ~15 s, no guests
npm run typecheck
npm run test:guests       # ~3 min, real guests
```

`npm test` covers the store, snapshots, journal and actions against a throwaway store of tiny APFS
clones; the browser view's API and access checks; the CLI as a process; and the daemon as a process
with databases that never boot. Both must pass before a pull request.

`npm run test:guests` runs real guests end to end in a throwaway store with its own ports: build,
wake on connect, marks, restores by time and mark across a switch, going back, branching while
connected, idle stop, a daemon restart adopting its guest, Ctrl-C during `run`, and clean-up. It
needs the OS layer (`~/.pgtr/os/pg18.ext4`, or `PGTR_TEST_OS`) and never touches your real store or
daemon. Run it after changing `guest.ts`, `daemon.ts`, `pitr.ts` or `build.ts`.

## Trying a change by hand

Use a scratch store so your own databases are never touched:

```bash
export PGTR_HOME=/tmp/pgtr-try PGTR_UI_PORT=17433
mkdir -p $PGTR_HOME/os && cp -c ~/.pgtr/os/pg18.ext4 $PGTR_HOME/os/ && ln -s ~/.pgtr/pkg $PGTR_HOME/pkg
./src/cli.ts new try --port 15432
```

Use ports nothing else uses, and stop the scratch daemon by its own socket when you're done
(`./src/cli.ts daemon status`, then
`node -e 'import("./src/client.ts").then(m => m.daemon("/shutdown?guests=stop"))'`) — never by
process name, since your real daemon runs the same code.

## Layout

| | |
|---|---|
| `src/cli.ts` | commands |
| `src/store.ts` | paths, image lineage, the registry |
| `src/guest.ts` | finding Node, boot arguments, starting and stopping guests, the PITR settings |
| `src/build.ts` | the OS layer, `image create`, throwaway guests |
| `src/snapshots.ts` | snapshots and pruning |
| `src/pitr.ts` | `history`, `restore` |
| `src/journal.ts` | each database's journal: history across images, marks |
| `src/diff.ts` | `diff` |
| `src/daemon.ts`, `src/client.ts` | the daemon and talking to it |
| `src/ops.ts` | the actions the CLI and the browser view share |
| `src/health.ts` | leftovers, the disk floor, the checks behind `doctor` |
| `src/ui/server.ts`, `src/ui/page.html` | the browser view (one plain HTML page) |

## Conventions

- Guests start and stop only through `startInstance` / `stopInstance`, so time-travel snapshots are
  never skipped.
- Every browser-view route goes through the token and Host/Origin checks.
- Anything that deletes data asks first (or needs `--yes`).
- Comments explain *why*; keep them few. Messages tell the user what to do next.
- Keep changes focused; one topic per pull request.
