# AGENTS.md

Guidance for AI coding agents working in this repository.

## What this is

`wuzapi` — a TypeScript client library for [WuzAPI](https://github.com/asternic/wuzapi), a Go multi-user/multi-device WhatsApp REST server. It ships two things:

- **The client** (`src/`, everything outside `src/guard`): a **thin, fully-typed HTTP wrapper**. It owns no business logic, no state, and no retry/queue behavior. Every method maps 1:1 to a WuzAPI endpoint.
- **The guard** (`src/guard`, `src/cli.ts`, `panel/`): a proxy in front of a WuzAPI server, with a queue, daily limits and a panel. All sending rules live here. See [The guard](#the-guard).

For the client, the value of a change is almost entirely in *type fidelity to the server*, not in cleverness. When the server contract and the local types disagree, the server wins — fix the types.

## Commands

Package manager is **bun** (`packageManager: bun@1.3.8`). Use `bun run`, not `npm run`.

```bash
bun install
bun run lint          # oxlint src panel/src
bun run lint:fix
bun run typecheck     # tsc --noEmit — the primary correctness gate
bun run test          # the four check_*.ts scripts, one after the other
bun run build         # client + guard, then the panel, then the declarations
bun run panel         # the panel with hot reload
node check_endpoints.js   # diff openapi-spec.yml against implemented routes
bun run release:patch     # bun pm version patch && bun publish
```

**There is no test framework, and none should be added.** `typecheck` + `lint` carry most of the weight. `bun run test` runs seven dependency-free scripts that use `node:assert` against a throwaway `node:http` server: `check_response_handling.ts` for `BaseClient`, `check_pairing.ts` for `Pairing`, `check_guard.ts` for the guard, `check_codes.ts`, `check_events.ts` and `check_mcp.ts` for its modules, and `check_together.ts` for all of them wired in — follow that shape for any new check. `lint`, `typecheck`, and `test` all run on `prepublishOnly`.

## Architecture

### Client composition

`WuzapiClient` (`src/wuzapi-client.ts`) is a facade that instantiates eleven modules, each a subclass of `BaseClient`, each given the same `WuzapiConfig`. Modules are independent — **each one creates its own axios instance**, so there is no shared connection pool or interceptor state. Adding cross-cutting behavior (retries, rate limiting) belongs in `BaseClient`, never in a module.

```
WuzapiClient
├── admin       → /admin/*      (user provisioning; admin token)
├── session     → /session/*    (connect, QR, pairphone, S3, proxy, HMAC, history)
├── user        → /user/*       (info, check, avatar, contacts, privacy, block)
├── chat        → /chat/*       (send/*, react, markread, download/*, edit, delete, archive)
├── group       → /group/*      (create, participants, invites, settings)
├── webhook     → /webhook      (set/get/update/delete)
├── newsletter  → /newsletter/*
├── status      → /status/*
├── call        → /call/*
├── system      → /health
└── guard       → /guard/*      (the guard's routes; a plain WuzAPI answers 404)
```

`users` and `message` are legacy aliases for `user` and `chat` — kept intentionally; do not remove without a major version bump.

### BaseClient — the only place HTTP happens

`src/client.ts` owns three responsibilities:

1. **Auth header resolution** (`buildHeaders`). WuzAPI's two middlewares (`handlers.go`) each read exactly one header and never fall back to the other: `authadmin` on `/admin/*` reads `Authorization`, `authalice` on everything else reads `token`. `/health` is mounted outside both and takes no credential. So the header is decided by **the module**, not by the token value: `BaseClient.authScheme` is `"user"` by default and `AdminModule` overrides it to `"admin"`; the scheme selects both the header and which config field supplies the default (`config.token` vs `config.adminToken`). `options.token` overrides the *value* only. A missing credential throws `WuzapiError(401)` naming the field, before any network call.
2. **Response unwrapping.** The server wraps everything in `WuzapiResponse<T>` (`{ code, data, success, error }`). `request()` returns `response.data.data` — module methods are typed against the *inner* payload, not the envelope. The one documented exception is `/health`, which returns bare JSON; `SystemModule.getHealth()` deliberately bypasses `request()` and calls axios directly.
3. **Error normalization.** An axios interceptor converts every transport/HTTP failure into `WuzapiError(code, message, details)`. Nothing else in the codebase throws. Both this path and the envelope guard resolve their message through `resolveErrorMessage()`, which prefers the envelope's `error`, then `message`, then a bare string `data` — WuzAPI uses `error`, so reading `message` alone silently loses the server's explanation.

### Type layer

`src/types/` is the bulk of the package (~4000 of ~5000 lines) and is split by domain, all re-exported through `src/types/index.ts` → `src/index.ts`. Three files carry disproportionate weight:

- `message.ts` — WhatsApp protobuf message shapes (transcribed from whatsmeow/waProto).
- `events.ts` — whatsmeow event structs, for typing webhook `event` payloads.
- `webhook.ts` — the webhook subsystem: `WebhookEventType` enum (~48 events), payload unions, type guards (`hasS3Media`, `hasBase64Media`, `isWebhookEventType`, `isValidWebhookPayload`), and `discoverMessageType()`, which branches on which `*Message` key is present in a generic message. These guards are part of the public API and are how consumers narrow untyped webhook bodies — extend them whenever a new message or event type lands.

Prefer discriminated unions and mapped types over loose records; `UserModule.setPrivacy<K extends keyof PrivacySettingValueMap>(name, value)` is the house pattern for "the valid values depend on the key."

### Build

Vite library mode, **CJS output only**, with `axios` external and sourcemaps on. Vite writes the JavaScript and its source maps, then `tsc -p tsconfig.build.json` writes the declarations (one `.d.ts` per source file; `vite-plugin-dts` cannot run on TypeScript 7). Module entry points are derived by reading `src/modules/` at config time, so a new module gets its deep-import path automatically — the list used to be hand-maintained and had silently drifted. The three non-module entries (`index`, `client`, `wuzapi-client`) and `types/index` are still listed explicitly.

Note `package.json` maps both `import` and `require` to the same CJS `dist/index.js`, and `dist/` is gitignored (built at publish time).

`vite build` alone empties `dist/`, panel included. Use `bun run build` when you need the panel.

## The guard

| File | What |
| --- | --- |
| `src/guard/policy.ts` | The rules as pure functions: reply window, daily ramp, gap, phone forms |
| `src/guard/events.ts` | Reads WuzAPI's webhooks: who wrote, LID and phone pairs, restrictions |
| `src/guard/store.ts` | The SQLite file (`node:sqlite`): numbers, people, aliases, messages |
| `src/guard/index.ts` | The proxy, the queue, the backup, the reconnects and the panel's routes. `createGuard` adds the modules below with `guard.use()` |
| `src/guard/host.ts` | What a module gets from the guard (`GuardHost`) and what the guard calls on it (`GuardAddon`) |
| `src/guard/outcome.ts` | Did the message leave? Reads what WuzAPI answered to a send |
| `src/guard/codes.ts`, `supabase.ts` | Login codes, and Supabase's Send SMS hook. `codes.ts` also has the refusals every module shares |
| `src/guard/webhooks.ts`, `post.ts` | Signed events for the app: the line of each number, the retries, and which addresses are allowed. Also the phone behind a LID, which it learns from the same events |
| `src/guard/media.ts` | The file of a message by its id. Keeps the keys for 30 days, never the file |
| `src/read-event.ts` | WuzAPI's events in one small shape. No `node:` import: the package root exports it |
| `src/verify-webhook.ts` | Checks the guard's signature, with Web Crypto only |
| `src/guard/mcp.ts` | The MCP server at `/guard/mcp`: the protocol, the argument check and the hourly cap |
| `src/guard/mcp-tools.ts` | What an agent can do. The descriptions are what it reads, so they are the documentation |
| `src/guard/mcp-chats.ts` | Reads WuzAPI's saved messages, and joins the addresses of one person into one chat |
| `src/cli.ts` | `npx wuzapi` |
| `panel/` | The panel (Preact, English and Portuguese), built into `dist/panel` |

What must stay true:

- **A message that may have arrived is never sent again.** `readOutcome` and `unanswered` decide it. Only an error that proves nothing left counts as `failed`; anything vague is `unknown`. The patterns come from WuzAPI's handlers and whatsmeow's errors, so check both before you change them.
- **No `await` between reading the turn and taking it** in `send` and `release`. That is what stops two requests from taking the same turn.
- **The guard never decides from a guess.** If WuzAPI doesn't answer, a known number keeps its rules and an unknown token gets a 502.
- **One person, one key.** `personKey` joins the forms of one phone and `aliases` joins a LID to its phone. Compare people by that key, never by the address the app wrote.
- **Text is kept only while a message waits.** `settle` clears it.
- Every other route passes through untouched, answers included. Two exceptions: `/user/check` can go through the backup, and `chat_jid=index` answers only the caller's own chats.
- **The guard only looks after numbers that something uses.** Listing the users, in the panel or anywhere else, never reconnects one: its owner may have turned it off.
- **An app can read its own number's webhook address**, key included. `eventsPathOf` makes a key that is good for one number, and `eventsPath` is only for WuzAPI's global webhook.
- **A module goes through `guard.fetch`**, the same door as an app. It never writes core's tables, and it deletes its own rows in `forget`.

## Working in this codebase

### Adding or changing an endpoint

1. Confirm the contract in **`openapi-spec.yml`** — the vendored WuzAPI spec (71 paths) and the source of truth for request/response shapes.
2. Add request/response interfaces to the matching `src/types/<domain>.ts`. Field names follow the server's casing verbatim (`Phone`, `Body`, `Id`, `Subscribe`) — do **not** normalize to camelCase.
3. Add the method to the module: a doc comment, an `options?: RequestOptions` last parameter, and a single `this.get/post/put/delete<T>(...)` call. Modules stay declarative — no logic beyond building the request body.
4. Run `node check_endpoints.js` to confirm coverage. Its regex cannot parse template-literal routes, conditional query strings, or the `/health` bypass, so a few known false positives are expected on both sides: spec-side `GET /health`, `GET /user/lid/{phone}`, `POST /user/privacy`, `POST /session/disconnect`; impl-side `PUT /admin/users/{id}`, `POST /chat/archive`, `POST /session/history`, `POST path`, the `getLid` template literal.
5. Update `README.md` (the API reference there is exhaustive and is the package's real documentation) and add a `CHANGELOG.md` entry under a new version heading.

Adding a whole new module additionally requires exporting it from `src/index.ts` and registering it as a field in `WuzapiClient`. The Vite entry is picked up automatically.

### Conventions

- **Imports use explicit `.js` extensions** even in `.ts` source (`from "../types/common.js"`). Required by the module resolution setup — match it.
- Method signatures favor primitives for simple endpoints (`setStatusText(body)`, `pairPhone(phone)`) and a request object for anything with more than ~2 fields (`sendText(request)`). Build the typed request struct inside the method.
- `tsconfig` is strict with `noUnusedLocals` / `noUnusedParameters`. `typescript/no-explicit-any` is a warning in `.oxlintrc.json`, but production code here has none — keep it that way.
- Debug logging goes through `src/utils/logger.ts` (the `debug` package, `wuzapi:*` namespaces), gated on `config.debug`. `DEBUG=wuzapi:* node app.js` at runtime.
- The repo runs TypeScript 7 and oxlint. `.oxlintrc.json` extends `@gusnips/oxlint` and keeps the levels this repo had under ESLint: `no-undef`, `no-redeclare` and `no-unused-vars` (no `_` exemption) are errors; `no-explicit-any` and `explicit-function-return-type` are warnings; `no-empty-object-type` is off.

### Gotchas

- `WebhookEvent` is `keyof typeof WebhookEventType` — enum *key* names (`"MESSAGE"`), not wire values (`"Message"`). Webhook methods accept `(WebhookEvent | string)[]` so `WebhookEventType.MESSAGE` (which is the string `"Message"`) is what you should actually pass.
- Phone numbers are country-code-prefixed with no `+` (e.g. `5491155554444`).
- `examples/` are plain `.js` files run against a live WuzAPI server; they are not part of the build or typecheck.
- A failure can arrive over **HTTP 200** with `success: false` and a non-2xx envelope `code`. Never treat the transport status as the outcome.
