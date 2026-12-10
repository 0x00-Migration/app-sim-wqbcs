# Sim Studio on Dopame OS

Sim Studio — an open-source agent workflow canvas — packaged as a **Dopame OS
application**. Upstream is [simstudioai/sim](https://github.com/simstudioai/sim)
at `v0.9.76` (`c3e86e2`), Apache-2.0; everything under `lib/dopame/` plus the
`acde.config.jsonc` manifest is the migration layer added by this package.

Everything the app needs runs out of the box, offline, on `linux-x64`:

| Piece | Version | Where it comes from |
| --- | --- | --- |
| Backend | Next.js 16 standalone | built by `acdev build` |
| Node.js (sandbox + relay host) | 22.14.0 | `vendor/node22.tar.gz` |
| PostgreSQL + pgvector | 16.4 + 0.8.7 | `vendor/postgres16-pgvector.tar.gz` |
| Redis | 7.4.2 | `vendor/redis/redis-server` |
| `isolated-vm` addon | 6.2.0 (prebuilt, ABI 127) | `vendor/isolated-vm/` |

No system PostgreSQL, no system Node, no Docker, no network access at runtime.

Reviewing it? `docs/verification/05-reproduce.md` is the short path: how to start
the package, what to click for each of the four checks, and the timings and
screenshots that back them.

## Install and first run

1. Install the package through Dopame OS. The first launch unpacks the vendored
   binaries into the app data directory and creates the database — this takes a
   few seconds longer than later launches.
2. The window opens at `http://acde.local/` on the sign-in screen. Register with
   any email address and password; there is no mail server in the box, so no
   confirmation mail is sent or required.
3. Registration lands directly in a workspace at `/workspace/<uuid>` that already
   contains one workflow named `default-agent`, openable from the left sidebar
   under *Workflows*.

All state — accounts, workflows, run history, uploaded files, generated secrets —
lives under `ACDE_APP_DATA`. Reinstalling the app does not touch it; deleting the
directory resets the app.

## Running it as a reviewer

The four checks below are meant to be reproduced by hand in the app window. Three
notes for anyone starting the package themselves:

- The first launch takes about a minute: it unpacks the vendored PostgreSQL,
  Node.js and Redis, then runs 528 migrations (491 schema, 37 data). Later
  launches take a few seconds. The window shows the sign-in page when it is ready.
- If you start it with `acdev dev`, **keep its output out of the directory it
  watches**. A log file written inside that directory changes every few seconds,
  `acdev dev` reads that as a source change, and the backend is rebuilt and
  restarted under the page on a loop. Redirect stdout somewhere else, or run
  `acdev dev` from a directory you do not write to.
- `docs/verification/05-reproduce.md` is the step-by-step list: what to click, what
  to expect, and how each check maps to a screenshot. `01-fine-checklist.md` is
  the same four checks written against the review criteria, and `03-qa-record.md`
  is the session log with the numbers quoted above.
- About the CI, in one line: **steps 1–7 are green and repeatable; step 8 `acdev
  build` does not fit in a 4-core / 16 GB runner.** The template's `check.yml` used
  to fail on every run at `actions/checkout`, 11–18 s in, before the repository was
  fetched — `bun install`, `acdev check` and `acdev build` were `skipped` each time.
  Once the job could reach the code, two real problems surfaced and were fixed: a
  native addon (`isolated-vm`) sitting in the backend's `dependencies`, which
  `acdev check` rejects, and a 15 min timeout that cannot hold a cold build. What
  remains is capacity: a cold build of this app peaks at ~27 GB and takes ~25 min on
  a 32 GB machine, so on the hosted runner it dies as `runner lost communication`
  after 48–49 min — with or without a 16 GB swap file. `06-ci.md` has the five-run
  table, the acdev 1.2.3 reproduction, and the three ways to make step 8 green
  (larger runner, Next 16.5, or a smaller app). CI is not the review path: the four
  checks are reproduced by hand from `05-reproduce.md`.

## What to check

Three blocks, one run, the outputs of each step — a clean install, no system
dependencies, no network:

![A clean install running Start → Agent → Function](docs/verification/screenshots/09-fresh-install-run-twice.png)

**Register and sign in.** First window load → sign-up form → account created and
signed in, no email round trip. Signing out and back in works across restarts,
because the session signing secret is persisted in `ACDE_APP_DATA/secrets.json`
rather than generated per boot.

**Connect a trigger, an agent and a function.** Inside a workflow, open the
**Toolbar** panel at the top right of the canvas and add *Agent* and *Function*
blocks — the canvas wires them to the *Start* trigger automatically (`Start ›` in
the block's Connections list). Double-clicking empty canvas does not open the
block menu; the toolbar is the way in.

The agent block's model selector defaults to the bundled offline endpoint
(`vllm/generic`); blocks that use a `vllm/`, `ollama/` or `litellm/` model do not
ask for an API key. See [Models](#models) below.

**Run it and watch each step.** Press *Run*. The Logs panel lists one row per
block with its duration (`Start 11ms`, `Agent 78ms`, `Function …`) and the Output
panel shows that block's result — for a Function block, `result`, `stdout` and
`files`. Selecting a row shows the values that block produced. Code runs in a
separate Node process under `isolated-vm`, so a runaway script is killed by the
worker's limits rather than the server.

**Edit the same canvas in two windows.** Open the same workflow URL in a second
window. Both windows show the same blocks, cursor and selection; an operation
sent from one (adding a block, moving it, editing a subblock) is broadcast to the
other and persisted. The relay is the bundled Socket.IO server
(`realtime/dist/index.js`), reached through this app's own origin at
`/api/realtime` (`app/api/realtime/[[...path]]/route.ts` +
`lib/dopame/socket-proxy.ts`), so no extra port is exposed.

![A second client's block appearing without a reload](docs/verification/screenshots/10-fresh-install-peer-edit.png)

## Models

The agent, router and evaluator blocks need a language model. Three options, in
order of precedence:

1. **Environment** — export `VLLM_BASE_URL` / `VLLM_API_KEY` before launch, or any
   of the other provider keys Sim supports (e.g. `OPENAI_API_KEY`).
2. **`ACDE_APP_DATA/llm.json`** — point the bundled `vLLM` provider at any
   OpenAI-compatible endpoint:

   ```json
   { "baseUrl": "https://api.example.com/v1", "apiKey": "sk-…", "model": "gpt-4o-mini" }
   ```

3. **Built-in offline endpoint** — used when neither of the above exists. It is a
   local OpenAI-compatible server (`lib/dopame/mock-llm.ts`) that answers with
   deterministic placeholder text and, when the workflow offers tools, one tool
   call so the agent → function edge can be exercised. **It is not a language
   model and its answers are not model output.** Its purpose is that a fresh
   install can run a workflow end to end with no account, key or network.

## Known limits

Stated plainly, because a packaging note that oversells is worse than none:

- The offline endpoint is a stub, not a model. Real answers require option 1 or 2.
- **Collaboration is HTTP long-polling only.** The platform's proxy terminates
  requests for the app and does not support `Upgrade`, so Socket.IO's WebSocket
  transport cannot be used; `NEXT_PUBLIC_REALTIME_TRANSPORTS=polling` is baked
  into the build. Edits sync in well under a second over polling, but this is a
  transport downgrade, not a choice.
- The relay is mounted at `/api/realtime` rather than `/socket.io` because the
  host forwards `/api/*` and its own known page routes only — every other prefix
  is answered by the host itself with an empty 403 that the app never sees.
- Request IPs: the host forwards no `X-Forwarded-For`, so `proxy.ts` supplies
  `127.0.0.1` for the loopback-only hop. Without it, Better Auth's per-IP rate
  limiters fail closed and refuse the socket token.
- Web search, mail, OAuth connectors and other blocks that call third-party APIs
  need outbound network and their own credentials.
- Only `linux-x64` native payloads are shipped (`vendor/`), matching the platform.
- `<backend>/.next/cache` is a symlink into the data directory, created on boot.
  Next writes its data cache there while it serves; in the installed package that
  is program files, which Dopame treats as read-only input and which `acdev dev`
  watches for rebuilds — a cache write looked like a source change and restarted
  the backend every ~90 seconds, reloading the page under the user. Pointing the
  cache at `$ACDE_APP_DATA/next-cache` removes both effects and keeps the cache
  across a reinstall. `lib/dopame/next-cache.ts` does it idempotently and gives up
  quietly if the package is read-only.
- One restart source you can create yourself: `acdev dev` watches its working
  directory, so if you redirect its output to a log file *inside* that directory
  (the obvious thing to do when running it under systemd or nohup), every log
  line looks like a source change and the backend is rebuilt on a loop. Redirect
  the log elsewhere, or run `acdev dev` from a directory you do not write to.
- Upstream's `apps/realtime` has been flattened into `realtime/` and bundled to a
  single file; `packages/*` remained a workspace, so `bun install` still has to
  run before building from source (see below).

## Building from source

```bash
bun install                      # trustedDependencies is empty on purpose: no postinstall builds
bun run vendor:isolated-vm       # refreshes vendor/isolated-vm from node_modules (committed; only after a version bump)
bun run build                    # cli runtime + xlsx worker + realtime + next build
```

`acdev build` runs this sequence and packages `.next/standalone` as the backend,
copying `vendor/`, `realtime/dist`, `packages/db/migrations` and
`lib/execution/isolated-vm-worker.cjs` next to it — see `acde.config.jsonc`.

Build machine notes: the full build peaks around 27 GB of RSS in Turbopack, so it
needs a machine with at least 32 GB or a raised `--max-old-space-size` — on a
32 GB box set `NODE_OPTIONS=--max-old-space-size=24576` and keep a few GB of swap,
or build with `acdev build` on a bigger machine and copy `.acde/` over. Timings on
a 64 GB linux-x64 machine: 27 minutes to compile, 9 minutes to write the Turbopack
cache, 4 minutes to compact it, then 14 minutes to install the package (the second
build hits the cache).
The vendored PostgreSQL and Redis are compiled against glibc 2.31 (Debian 11) so
they run on older review images; their binaries carry an `$ORIGIN`-relative rpath
and are position-independent of the install prefix.

## Layout

```
acde.config.jsonc          Dopame manifest: entry, window size, bundled files
instrumentation-node.ts    boot hook → lib/dopame/bootstrap.server.ts
lib/dopame/
  paths.ts                 where the app is allowed to write
  env.ts                   fixed origin, persisted secrets, model wiring
  vendor.ts                unpacks vendor/ payloads once per version
  isolated-vm.ts           unpacks the sandbox addon, publishes NODE_PATH for the worker
  next-cache.ts            points Next's data cache at the data directory
  worker.ts                places the sandbox worker where the executor looks for it
  services.ts              supervises PostgreSQL, Redis, the Socket.IO relay
  migrate.ts               applies packages/db/migrations before serving
  mock-llm.ts              offline OpenAI-compatible endpoint
  socket-proxy.ts          same-origin /api/realtime → relay
app/api/realtime/          route handler that forwards to the relay
realtime/                  upstream apps/realtime, bundled to dist/index.js
scripts/vendor-isolated-vm.mjs  regenerates vendor/isolated-vm from node_modules
vendor/                    prebuilt linux-x64 payloads + the isolated-vm addon
```

## License

Upstream Sim Studio is Apache-2.0; see `LICENSE`. The migration layer in
`lib/dopame/`, `app/socket.io/`, `acde.config.jsonc` and `instrumentation-node.ts`
is distributed under the same license.