# Sim Studio on Dopame OS

Sim Studio — an open-source agent workflow canvas — packaged as a **Dopame OS
application**. Upstream is [simstudioai/sim](https://github.com/simstudioai/sim)
at `v0.9.76` (`c3e86e2`), Apache-2.0; everything under `lib/dopame/` plus the
`acde.config.jsonc` manifest is the migration layer added by this package.

Everything the app needs runs out of the box, offline, on `linux-x64`:

| Piece | Version | Where it comes from |
| --- | --- | --- |
| Backend | Next.js 16 standalone | built by `acdev build` |
| Node.js (sandbox + relay host) | 22.14.0 | `vendor/node22.tar.xz` |
| PostgreSQL + pgvector | 16.4 + 0.8.7 | `vendor/postgres16-pgvector.tar.gz` |
| Redis | 7.4.2 | `vendor/redis/redis-server` |

No system PostgreSQL, no system Node, no Docker, no network access at runtime.

## Install and first run

1. Install the package through Dopame OS. The first launch unpacks the vendored
   binaries into the app data directory and creates the database — this takes a
   few seconds longer than later launches.
2. The window opens at `http://acde.local/`. Register an account with any email
   address and password; there is no mail server in the box, so confirmation is
   not required.
3. The workspace is empty at first. A workflow is created from the canvas.

All state — accounts, workflows, run history, uploaded files, generated secrets —
lives under `ACDE_APP_DATA`. Reinstalling the app does not touch it; deleting the
directory resets the app.

## What to check

**Register and sign in.** First window load → sign-up form → account created →
signed in. Signing out and back in works across restarts, because the session
signing secret is persisted in `ACDE_APP_DATA/secrets.json` rather than generated
per boot.

**Connect a trigger, an agent and a function.** Drag the *Start* (trigger) block,
an *Agent* block and a *Function* block onto the canvas and connect them left to
right. The agent block's model selector lists the bundled offline endpoint
(provider `vLLM`, model `vllm/generic`); see [Models](#models) below.

**Run it and watch each step.** Press *Run*. Each block reports its own status
and output: the trigger resolves, the agent answers, the function executes in the
sandboxed runtime. Per-block logs are available from the block itself and from the
run panel.

**Edit the same canvas in two windows.** Open the same workflow in two windows.
Both show the same blocks and cursors; moving a node in one window moves it in the
other. This goes through the bundled Socket.IO relay (see
`lib/dopame/services.ts` and `app/socket.io/`), reached through the app's own
origin so no extra port is exposed.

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
- The collaboration relay is reached over the app's own origin. Socket.IO prefers
  a WebSocket upgrade and falls back to HTTP long-polling; if the platform's proxy
  does not upgrade, collaboration still works, with slightly higher latency.
- Web search, mail, OAuth connectors and other blocks that call third-party APIs
  need outbound network and their own credentials.
- Only `linux-x64` native payloads are shipped (`vendor/`), matching the platform.
- Upstream's `apps/realtime` has been flattened into `realtime/` and bundled to a
  single file; `packages/*` remained a workspace, so `bun install` still has to
  run before building from source (see below).

## Building from source

```bash
bun install                      # trustedDependencies is empty on purpose: no postinstall builds
bun run build:cli-runtime        # packages/sim-cli/dist/runtime.js
bun run build:xlsx-worker        # dist/xlsx-worker.mjs
bun run build:realtime           # realtime/dist/index.js
node ./node_modules/next/dist/bin/next build
```

`acdev build` runs this sequence and packages `.next/standalone` as the backend,
copying `vendor/`, `realtime/dist`, `packages/db/migrations` and
`lib/execution/isolated-vm-worker.cjs` next to it — see `acde.config.jsonc`.

Build machine notes: the full build peaks around 27 GB of RSS in Turbopack, so it
needs a machine with at least 32 GB or a raised `--max-old-space-size`. The
vendored PostgreSQL and Redis are compiled against glibc 2.31 (Debian 11) so they
run on older review images; their binaries carry an `$ORIGIN`-relative rpath and
are position-independent of the install prefix.

## Layout

```
acde.config.jsonc          Dopame manifest: entry, window size, bundled files
instrumentation-node.ts    boot hook → lib/dopame/bootstrap.server.ts
lib/dopame/
  paths.ts                 where the app is allowed to write
  env.ts                   fixed origin, persisted secrets, model wiring
  vendor.ts                unpacks vendor/ payloads once per version
  services.ts              supervises PostgreSQL, Redis, the Socket.IO relay
  migrate.ts               applies packages/db/migrations before serving
  mock-llm.ts              offline OpenAI-compatible endpoint
  socket-proxy.ts          same-origin /socket.io → relay
app/socket.io/             route handlers that forward to the relay
realtime/                  upstream apps/realtime, bundled to dist/index.js
vendor/                    prebuilt linux-x64 payloads
```

## License

Upstream Sim Studio is Apache-2.0; see `LICENSE`. The migration layer in
`lib/dopame/`, `app/socket.io/`, `acde.config.jsonc` and `instrumentation-node.ts`
is distributed under the same license.