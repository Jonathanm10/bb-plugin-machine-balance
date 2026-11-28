# bb-plugin-machine-balance

A bb plugin that starts new threads on the least-loaded connected machine,
using T3 Code's load-balancing rule.

- `lib/balance.ts`: the pure `rank` rule. Score = weight × cores × (1 − CPU
  used) × free memory fraction; weights Prefer 100, Normal 50, Less often 25,
  Manual only 0. Skips samples older than 15 s, CPU ≥ 95 %, memory ≤ 5 % free.
- `host.ts` + `lib/host-resources.ts`: the `bb.host` entry each machine runs
  to sample its CPU and memory (`vm_stat` on macOS, `/proc/meminfo` on Linux).
- `server.ts`: probes machines, ranks them, serves the app's RPCs and the
  `bb balance` CLI, and stores preferences in plugin kv.
- `app.tsx`: moves each new-thread draft to the chosen machine, and the
  settings section.
- `lib/auto-pick.ts`: the pure rules for that move: which machine a draft is
  on, how to move it, and when a hand pick wins.
- `skills/machine-balance/SKILL.md`: tells agents how to use `bb balance`.

## Use

```sh
bb balance status [--project <id>] [--json]
bb balance pick [--project <id>] [--json]
bb balance prefer <machine-id-or-name> <prefer|normal|less-often|manual-only>
```

## Develop

```sh
npm install
npm test                 # node:test unit tests for rank, auto-pick and the vm_stat parser
npx tsc -p . --noEmit
bb plugin build
bb plugin install . --yes
bb plugin reload machine-balance
```
