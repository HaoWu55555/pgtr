# pgtr — notes for coding agents

Read [CONTRIBUTING.md](CONTRIBUTING.md) first: setup, tests, layout and conventions all live there.

- `npm test`, `npm run typecheck` and `npm run format:check` must pass before every commit (`npm run format` fixes formatting); run `npm run test:guests` after
  touching `guest.ts`, `host.ts`, `daemon.ts`, `pitr.ts` or `build.ts`.
- Never touch the real `~/.pgtr` or its daemon while testing: use a scratch `PGTR_HOME` and free
  ports, and stop a scratch daemon by its own socket, never by process name.
- Ask before anything that deletes images or databases.
