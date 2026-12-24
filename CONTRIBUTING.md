# Contributing

Thanks for helping. Bug reports with the output of `pgtr doctor` and the relevant log lines (see
[Troubleshooting](docs/troubleshooting.md#logs)) are the most useful thing you can send.

## Setup

```bash
git clone https://github.com/HaoWu55555/pgtr.git && cd pgtr
npm ci
./src/cli.ts setup        # the OS layer, needed for the guest tests and for trying changes
```

pgtr is TypeScript run directly by Node (≥ 24), with no build step. Two rules follow from that:
relative imports end in `.ts`, and type-only imports say `type`. Node only — no Bun or Deno APIs.

`npm run format` formats the code with [Biome](https://biomejs.dev) (settings in `biome.json`); CI
fails a pull request whose code isn't formatted.

## Tests

```bash
npm test                  # ~15 s, no guests
npm run typecheck
npm run format:check      # npm run format fixes it
npm run test:guests       # ~5 min, real guests
npm run test:guests:vm    # the same on the native VM backend
```

`npm test` covers the store, snapshots, journal and actions against a throwaway store of tiny APFS
clones; the browser view's API and access checks; the CLI as a process; and the daemon as a process
with databases that never boot. Both must pass before a pull request; CI runs them on macOS with
Node 24 and 26 for every pull request and every push to `main`.

`npm run test:guests` runs real guests end to end in a throwaway store with its own ports: build,
wake on connect, marks, restores by time and mark across a switch, going back, branching while
connected, idle stop, a daemon restart adopting its guest, Ctrl-C during `run`, and clean-up. It
needs the OS layer (`~/.pgtr/os/pg18.ext4`, or `PGTR_TEST_OS`) and never touches your real store or
daemon. Run it after changing `guest.ts`, `host.ts`, `daemon.ts`, `pitr.ts` or `build.ts`, and
`test:guests:vm` after changing `vm.ts` or `vm-init.sh` too. That one uses vm-tr from `~/.pgtr/vm` (a copy) or
`PGTR_VM_TR`, a folder laid out as vm-tr's releases, to try a build of it. `PGTR_BACKEND=vm` picks the backend
for any scratch store. The two suites can run at the same time.

## Trying a change by hand

Use a scratch store so your own databases are never touched:

```bash
export PGTR_HOME=/tmp/pgtr-try PGTR_UI_PORT=17433 PGTR_INTERNAL_PORT=38000
mkdir -p $PGTR_HOME/os && cp -c ~/.pgtr/os/pg18.ext4 $PGTR_HOME/os/ && ln -s ~/.pgtr/pkg $PGTR_HOME/pkg
./src/cli.ts new try --port 15432
```

Use ports nothing else uses, and stop the scratch daemon by its own socket when you're done
(`./src/cli.ts daemon status`, then
`node -e 'import("./src/client.ts").then(m => m.daemon("/shutdown?guests=stop"))'`) — never by
process name, since your real daemon runs the same code.

## Benchmarks

`bench/pg.ts` times Postgres inside a guest, so a new unkernel can be weighed against the
pinned one on the same Mac before bumping `PINNED_UNKERNEL`:

```bash
npm run bench                                                          # the pinned version
npm run bench -- --unkernel 0.3.0-261130-3ef745b,0.3.0-261207-8a09fc1  # side by side
PGTR_BACKEND=vm npm run bench                                          # the native VM backend
npm run bench -- --compare bench/results/<a>.json bench/results/<b>.json
```

Each version gets its own throwaway store (the OS layer cloned from `~/.pgtr`, or `PGTR_TEST_OS`;
the package cached in `bench/.cache/`) and never touches your real store or daemon. A run times the
boot, a deterministic data load (scale 1: 20k customers, 200k orders, ~600k order lines, jsonb
events, pgvector items) and index builds, then each workload with one warm-up and `--runs` timed
runs (median shown): multi-join aggregates, window functions, a recursive CTE, correlated and
anti-join subqueries, a large sort, a hash aggregate, a GIN jsonb search, a regex scan, an exact
vector k-NN, pure CPU math, 2000 sequential point lookups and 4-client write transactions (tps).
Query results are hashed: a version that returns different rows is flagged. `--scale`, `--cpus`,
`--mem` and `--only <workload,…>` adjust it; results are saved to `bench/results/` (not committed).
Close heavy apps first: the numbers are only comparable from the same machine in a similar state.

## Layout

| | |
|---|---|
| `src/cli.ts` | commands |
| `src/store.ts` | paths, image lineage, the registry |
| `src/guest.ts` | finding Node, boot arguments, starting and stopping guests, the PITR settings |
| `src/host.ts` | a guest's own process: boots unkernel through its SDK, relays the forwarded port |
| `src/vm.ts`, `src/vm-init.sh` | the native VM backend: installing and starting vm-tr; what its initrd runs in the guest |
| `src/build.ts` | the OS layer, `image create`, throwaway guests |
| `src/snapshots.ts` | snapshots and pruning |
| `src/pitr.ts` | `history`, `restore` |
| `src/journal.ts` | each database's journal: history across images, marks |
| `src/diff.ts` | `diff` |
| `src/tutorial.ts` | `tutorial`: time travel on a throwaway database |
| `src/daemon.ts`, `src/client.ts` | the daemon and talking to it |
| `src/ops.ts` | the actions the CLI and the browser view share |
| `src/health.ts` | leftovers, the disk floor, the checks behind `doctor` |
| `src/ui/server.ts`, `src/ui/page.html` | the browser view (one plain HTML page) |
| `bench/pg.ts` | Postgres benchmarks in a guest, to compare unkernel versions |

## Conventions

- Guests start and stop only through `startInstance` / `stopInstance`, so time-travel snapshots are
  never skipped.
- Every browser-view route goes through the token and Host/Origin checks.
- Anything that deletes data asks first (or needs `--yes`).
- Comments explain *why*; keep them few. Messages tell the user what to do next.
- Keep changes focused; one topic per pull request.
