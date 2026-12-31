# Changelog

All notable changes to this project will be documented in this file. See [standard-version](https://github.com/conventional-changelog/standard-version) for commit guidelines.

## Unreleased

* **VPC functions** (`docs/v5/B19-bin-deploy.md` § VPC): `lemon-lambda-deploy` takes an optional `vpc: { subnetIds, securityGroupIds }` config block. Bootstrap passes it to every `aws.lambda.ensure-function@1` and asks `resolve-policy@1` for `vpcNetworkInterfaces`, so the functions are created in that VPC and the role carries the network-interface statement; a deploy service without VPC support stops as `POLICY_MISSING` and a live function in another VPC (or outside one) as `VPC_MISMATCH`, both before begin. When the first function of a new subnet / security-group pair outlives the request, bootstrap waits until it is `Active` (up to about 5 minutes, and at least 30 s) and sends the same input once more. A migrated service stays on code mode: bootstrap would reset its memory, timeout and schedule, and with the block a live function with another memory size or timeout stops as `FUNCTION_MISMATCH` before begin. Code mode accepts and ignores it. Without the block the plan, tool calls and receipt are byte-identical (spec-proven); a malformed block is `INVALID_INPUT`.
* **`$OS2` without FGAC** (`HOW_TO_UPGRADE_V5.md` § 7.5): when none of `OS2_JWT_TOKEN`, `OS2_MESSAGE`, `OS2_SIGNATURE` is set, the `$OS2` data path sends no `Authorization` header. It sent `Bearer .undefined`, which a domain with FGAC off rejects with 403. The dummy sig-v4 signing (key `**`, always overwritten by `Bearer`) is removed, so `x-amz-date` is no longer sent; `Bearer` is unchanged. A direct `OS2FGACManager.proxy.doProxy()` call now builds its query with `qs` rather than the signer: an array is `k=a&k=b` (was `k=a%2Cb`), `undefined` is dropped (was `k=undefined`) and `null` is `k` (was `k=null`); the `doFgac*` methods are not affected.
* **Lambda client per region** (`HOW_TO_UPGRADE_V5.md` § 8.3): `invokeLambda()` (protocol `execute`) builds one `LambdaClient` per region and reuses it. It was a new client on every call, and each one left a keep-alive socket open; after about 1,000 calls one Lambda environment ran out of file descriptors (limit 1,024) and failed with `getaddrinfo EBUSY`. `PERF > client LAMBDA` prints once per region. A later call with another `config` for the same region uses the first client.
* **B49 legacy context rejected by default** (behaviour change; `HOW_TO_UPGRADE_V5.md` § 15.5, #1194 D116): `PROTOCOL_LEGACY_ACCEPT` defaults to `reject` (was `warn`). A legacy-only call (host-less `x-protocol-context` without `x-lemon-relay`, or an SNS/SQS `context` without `relay`) → web `400 INVALID CONTEXT - legacy context rejected`, SNS reported, SQS record failure. A v5 receiver that still has v4 callers must set `PROTOCOL_LEGACY_ACCEPT=warn` (or `accept`) before deploying. The send default stays `off` (spec-pinned).
* **B49 relay origin + path** (`HOW_TO_UPGRADE_V5.md` § 15.2, § 15.4, § 11.3, #1194 D115): the relay also carries the first entry's `userAgent`/`clientIp`/`domain` (`ua` ≤ 512 chars, `ip`, `dom`) and the call path `path` (service hosts, one per hop; `path.length === hop` within `PROTOCOL_MAX_HOP`, else `400 INVALID CONTEXT - relay path`); the receiver context gets `userAgent`/`clientIp`/`domain` and `trace.path`, the `TRACE` line gets `path=<a>b|->`. Receivers 5.0.13–5.0.28 drop the new keys; older senders give none. Docs (§ 20 item 7): mixed-version path ids — a sender ≥ 5.0.26 encodes `pathParameters.id`, a receiver < 5.0.26 does not decode (`U%3A1002143` → 404), so upgrade receivers first and drop a caller's own `encodeURIComponent`; internal-call gate in two kinds (`hasAdminRole()` + `asAdminContext()` vs a channel helper). Test helper: `keysOf()`, `expectKeys()` (key presence, `undefined` values included).
* chore(deps): minimatch ≥ 11.0.1 override (Dependabot #200, dev only)
* **T47-12 REST API endpoint type** (`docs/v5/B19-bin-deploy.md` § REST API endpoint type): `lemon-lambda-deploy` takes an optional `restApi: { endpointType: 'REGIONAL' | 'EDGE' | 'PRIVATE' }` config block. Bootstrap passes it to `aws.apigateway.ensure-rest-api@1` (and the plan's `configuration.restApi`), so a service adopted with a Serverless `EDGE` REST API no longer stops with `409 CONFLICT - endpointType mismatch`. Code mode accepts and ignores it. Without the block the plan, tool calls and receipt are byte-identical (spec-proven); other values are `INVALID_INPUT`.
* **Path values decoded once** (`HOW_TO_UPGRADE_V5.md` § 20 item 7, `docs/v5/B20-local-gateway.md`): API Gateway delivers `pathParameters` raw (percent-encoded; measured 2026-11-04), so `asWebPath()` now splits `{proxy+}` / `{id}` / `{cmd}` / `{cmd+}` on the literal `/` and decodes each piece once (`decodeURIComponent`, a bad escape stays raw): `a%2Fb/c` → `id: 'a/b'`, `cmd: 'c'`. The local gateway delivers raw values like API Gateway (no decode, inner empty segments kept). A service that decoded path values itself must drop its own decode.
* **B47 WebSocket API deploy** (`docs/v5/B19-bin-deploy.md` § WebSocket API): `lemon-lambda-deploy` takes an optional `websocket` config block (`routeSelectionExpression`, `routes[]`, `probeTimeoutMs`; `true` in code mode). With it the deployment targets a third function `<project>-<stage>-socket` (512 MB / 300 s) and adds the deploy-service steps `ensure-websocket-api@1` → `resolve-policy@1` (+`websocketApiId`) → one `ensure-role` with `OwnWebsocketConnections`, then `ensure-websocket-route@1` ×n and `deploy-websocket-stage@1` (handshake probe, `expectRoutes`). Without the block the plan, tool calls and receipt are byte-identical (spec-proven). `lemon-lambda-migrate inspect --execute` stops as `blocked: WEBSOCKET_UNSUPPORTED` when the owning stack still has `AWS::ApiGatewayV2::*` resources (retain/tag do not cover them yet).
* **#207 `getMulti()` options** (`docs/v5/getmulti-options.md`, `HOW_TO_UPGRADE_V5.md` § 11.11): `CoreManager.getMulti(idList, options?)` returns `null` for a missing id again (`throwable` default `false`; any non-404 error is thrown); `getMulti$(idList, idName?, options?)` keeps its default throw (`MY_PARALLEL_THROW`), error scope `getMulti$(<type>)`. New type `GetMultiOptions` `{ size, throwable, errNoti }`; a number is still the size; `errNoti` sends one `doReportError()` with the failed items. `my_parallel()` JSDoc of `throwable` corrected (default true). ([#207](https://github.com/lemoncloud-io/lemon-core/issues/207))
* **#207 follow-up** (Copilot review on #276): the read outcome is tracked per id apart from the model's `error` field (a stored `error: 'pending'` is a model; `new Error('')` is a failure); `getMulti()` rethrows the original non-404 error; new type `GetMultiFailure` and a `getMulti$({ throwable: false })` overload `{ [id]: Model | GetMultiFailure }`, failures keyed by the input id with a custom `idName`; `errNoti` sends at most 20 `failed_items` plus `omitted_count`; option `context` forwarded to `doReportError()` (follow-up 2: collision rule, overloads, sync throw, id truncation). ([#207](https://github.com/lemoncloud-io/lemon-core/issues/207))

## 5.x bundles B19–B39 (shipped in 5.0.13–5.0.24, not split per version)

### Features

* **B19 Lambda tools** (`docs/v5/B19-bin-tools.md`, `docs/v5/B19-bin-deploy.md`, `HOW_TO_UPGRADE_V5.md` § 19): the tools services copied from lemon-templates-api `bin/` ship as npm `bin` commands — `lemon-lambda-invoke`, `lemon-lambda-logs`, `lemon-lambda-perf`, `lemon-fields-admin`, `lemon-loop-check`, `lemon-lambda-pack`, `lemon-lambda-local`, `lemon-lambda-deploy`, `lemon-lambda-deploy-dev`, `lemon-lambda-migrate`. Same flags and output; the service root is the working directory; missing optional AWS SDK peers stop with an `npm i -D` hint; the `.bin` symlink start is detected (`realpath`). The node:test suites are ported to vitest (`bin/lib/*.spec.mjs`). No new `dependencies`.
* **B20 local API Gateway** (`docs/v5/B20-local-gateway.md`, `HOW_TO_UPGRADE_V5.md` § 20): `buildExpress()` emulates API Gateway (REST v1) from `serverless.yml` — routes of `functions.*.events[].http` (CloudFormation tags and `${self:…}` tolerated), literal > `{param}` > `{proxy+}`, exact method > `ANY`, REST v1 events, CORS preflight from route `cors`, `binaryMediaTypes` for request and response bodies (download as bytes when `Accept` matches). Same public API; `prefix` is ignored; no `serverless.yml` → the legacy `/{type}/{id}/{cmd}` routes with a warning.
* **B20 `{proxy+}`**: the web handler maps `{proxy+}` to `id` (first segment) and `cmd` (the rest, may hold `/`); `{cmd+}` is kept as is. The same mapping feeds `context.source`.
* **B20 binary bodies**: a base64 request body is decoded by content type — textual → string, `multipart/form-data` → `{ ...fields, file, files }` (each with `buffer`), other → `Buffer`. A `Buffer` result body is sent as base64.
* **B24 reviewed migration targets** (`docs/v5/B24-migration-targets.md`, `HOW_TO_UPGRADE_V5.md` § 19): `lemon-lambda-migrate` / `lemon-lambda-deploy-dev` accept any entry of a frozen, reviewed registry (`ORG_DEFAULTS.migration.targets`) instead of one pinned target; lemon-hello-api dev is the second entry (rehearsed at the pinned revision), with generic state names (`migrate-receipt.json`, `migrate-owner.json`, `migrate.lock`, owner `lemon-lambda-migrate`, temp prefix `lemon-dev-config-`). The config keeps its keys and must match exactly one entry (else `TARGET_MISMATCH`); entries are not overridable by config or flags. lemon-templates-api is byte-identical (fingerprint, offline plan, state paths, owner tag, abort reason, temp prefix, error codes; locked by `bin/lib/migrate-targets.spec.mjs`).
* **B28 eureka-hello-api dev target** (`docs/v5/B24-migration-targets.md` § B28): third entry of `ORG_DEFAULTS.migration.targets` (`eureka-hello-api` / `dev` / `eureka-hello-api-dev`, same pinned revision, generic state names). Its dev stack was migrated directly by owner decision, without a sandbox rehearsal (2026-11-01, `verify` all same). The target lists of the `TARGET_MISMATCH` messages and both `--help` texts name it; lemon-templates-api and lemon-hello-api outputs are byte-identical. Bootstrap mode is still not for a migrated service.

* **B26 `lemon-lambda-env`** (`docs/v5/B26-lambda-env.md`, `HOW_TO_DEPLOY_V5.md`): new bin. `build --env-file <yml> --stage <stage> --output <json>` turns the `<stage>` section of the service env file into the Lambda environment string map the Serverless Framework merged on deploy (strings as they are with a leading `!` kept, number/boolean stringified, null/object/array and bad key names rejected by key name; not `loadEnviron()` rules); the file stays inside the service root (no `..` / symlink escape) and the output is written 0600 (dir 0700) atomically. `diff --config <deploy config> --env <json>` reads the `lambda` / `backend` functions with `GetFunctionConfiguration` only and reports `same` / `changed` / `new` / `liveOnly` (and encrypted `*AQIC` keys) by name. No value or hash of a value is ever printed. P0 only: `code` mode deploys still do not change the environment.
* **B27 `lemon-lambda-migrate inspect | reconcile | resolve`** (`docs/v5/B27-migrate-inspect.md`, `HOW_TO_DEPLOY_V5.md`): read-only follow-up for a stack the phases already migrated. `inspect` is an offline plan by default; `--execute` checks the STS account, then runs only reviewed Describe/Get/List AWS CLI calls (stack, both functions with State/LastUpdateStatus, deploy-\* tags and mappings, the baseline's tables / queues / topics / buckets / log groups / API, and the CloudFormation owner of each retained resource; HTTP probes only with `--http-probe`) and writes a private inventory (0600, `inspections/` of the run, every field with `sourceApi`/`observedAt`; `absent` only for exact not-found answers). Env values are compared in memory with the run's `env.json` (B26 `compareEnvironment`); only key names, categories and counts are stored (`*AQIC` values `notComparable`). `reconcile` (offline) compares with `after.json` / `before.json` and gives `verified-no-op` (with `scope` / `notCompared`), `reconcile-required` (field paths) or `blocked` (`no-baseline`, `stack-present`, `read-error`, `inventory-stale`, `receipt-unknown-unresolved`, `target-mismatch`, `baseline-changed`, `cf-owned-resource`); a completed deploy receipt explains a new code sha; `ItemCount` is an approximate reference only. `resolve` writes an append-only local attestation (`local-attestation`, not an approval) of the exact setting DIFF of a `verify` that ended `unknown`; the receipt, owner file and lock are never changed, and the run stays not resumable. The six phases are byte-identical (help, plans, argument errors, execute outputs and receipts locked by `bin/lib/migrate-inspect.spec.mjs`).
* **B27-b first-observation baseline** (`docs/v5/B27-migrate-inspect.md` § First-observation baseline): for a migrated target without run state in the checkout, `inspect --execute --discover` (refused when run state exists) discovers the functions' mappings, SNS subscriptions (account list filtered by `--query`), log groups and the resources tagged by the canonical `tag` phase (`deploy-managed=true`, `deploy-project=<project without -api>`), attributes each tagged resource to a stage by a stage word in its name (cross-checked with the function wiring; another stage excluded, anything else `blocked: ambiguous-discovery`), observes them with the same read-only reads, and writes to `<runsDir>/<stack>.observed/` (never `<runsDir>/<stack>/`). `adopt-baseline` records the first observation once as `baseline.json` (`local-attestation`, `provenance: first-observation`, `notProven`); `reconcile` compares a newer discover inventory with it (`baseline: first-observation`, `runReceipt: none`).
* **B30 migration guard** (`docs/v5/B30-migration-guard.md`, `HOW_TO_DEPLOY_V5.md`): new library `bin/lib/migrate-guard.mjs`, the common execution base of the reviewed migration targets (P2-a). `classifyTarget` matches project + stage exactly against `ORG_DEFAULTS.migration.targets` (checked on every call; a damaged list is `REGISTRY_INVALID`, fail-closed); a target outside it is `not-applicable` and `guardedWrite` / `guardStatus` do no guard state I/O for it (N14: no install file, root, port or journal). For an applicable target, `guardedWrite` runs installation → host lock → journal → write: the install file outside the root (`LEMON_MIGRATION_GUARD_INSTALL` as an absolute path, else `~/.lemon-core/migration-guard.install.json`; no path argument; root its own real path, root `install.json` bound to root / port / machineId, `MIGRATION_STATE_DIR` must match, sync / mount paths refused best effort plus a recorded `localVolume` confirmation), an exclusive `127.0.0.1` listen on the install port (`LOCK_BUSY` → `blocked: busy`, no fallback, freed by the OS on exit), the journal (`inflight` → `completed` / `unknown`; any unresolved or damaged file → `blocked: journal-unresolved` until `resolveOperation` records a `decision: { ref, digest }` — ref stored byte for byte and refused when it looks like a secret, digest = sha256 of the decision text; a journal write failing after the adapter call → `WRITE_UNKNOWN` with `stateWriteFailed`, file may stay `inflight`) and the registry (`<account>/<region>/<stage>/<project>` with `runStateRef` digest and the enums `runState` / `class` / `baselineKind`; none → `not-registered`, other stack / account / region → `identity-mismatch`, unsettled run → `run-unresolved`; registration is not an approval). `ready` (`guardStatus`) = installation valid, journal idle, entry of the same identity, and a settled run state (`runState` not `unresolved`, `class` `verified-no-op`, `none` only with a `first-observation` baseline). Atomic 0600 writes, fs errors as `MigrationError` without a path; holder and adapter errors are scrubbed (`redact()` + URL-encoded ARNs, dashed account ids, secret-like words, 200 characters). Library only: no writer, CLI command or AWS call is connected yet; existing tools are byte-identical.
* **B31 guard on the writers + `lemon-lambda-guard`** (`docs/v5/B31-guard-writers.md`, `HOW_TO_DEPLOY_V5.md` § Migration guard): `lemon-lambda-deploy --apply`, `lemon-lambda-deploy-dev --apply` and the six `lemon-lambda-migrate` phases with `--execute` run the write of a reviewed target through `guardedWrite` (holders `lemon-lambda-deploy`, `lemon-lambda-deploy-dev`, `lemon-lambda-migrate:<phase>`; input = the validated project / stage (/ stack), expected = the config's account / region). The guard runs first: a blocked write prints one stderr line `{ status: "blocked", code: "GUARD_BLOCKED", reason, message }` (exit 1) and opens no deploy receipt, credential or network (deploy-dev's `--migration-receipt` is a read-only input check made before the guard); a completed write adds `guard: { operationId, journal: "completed" }` to the stdout result; a write that throws keeps its own line and exit code plus `operationId`, `guard: { operationId, journal: "unknown" }` and a fixed `recovery` sentence (journal `unknown`, later writes `journal-unresolved` until `resolve`; this includes failures before any AWS effect such as migrate `SEQUENCE_INVALID`); a journal failure after the write is `unknown` / exit 3 with `stateWriteFailed` and `journal: "uncertain"`, whatever the error. The migrate journal keeps the phase's deploy id and the run receipt digest. Plans of reviewed targets add a read-only `guard` summary (`ready` / `blocked` + reason). A target outside the registry keeps its exact output and does no guard I/O; the migration LOCK / owner files and the read-only commands are unchanged. New bin `lemon-lambda-guard` (`bin/lib/guard-cli.mjs`): `init` (install file 0600, never overwritten, then the root), `register` (from a validated migration or deploy config; enums and an absolute `--run-ref` checked, path stored as sha256), `status` (`guardStatus`, exit 1 when blocked; a `journal-unresolved` status lists the unresolved operations read-only), `resolve` (`resolveOperation`); `init` checks the name and the root path rules before any file and loads the installation back (rollback of the install file and a new root on failure); `register` prints the account masked; exit 0 / 1 / 2, errors as one scrubbed JSON line. `executeMigration`'s input-only checks moved to `executionPrecheck` (same codes and order) so flag and argument errors only are refused before the guard. Specs run with a sealed `LEMON_MIGRATION_GUARD_INSTALL` (vitest `setupFiles`).
* **B34 deploy resilience** (`docs/v5/B34-deploy-resilience.md`, `HOW_TO_DEPLOY_V5.md` § Throttle retry): `lemon-lambda-deploy` / `lemon-lambda-deploy-dev` retry an idempotent deploy-service tool (`ensure-*` / `resolve-*`) that answers `status: failed` with a throttle error (`Too Many Requests`, `TooManyRequests…`, `Throttling`, `Rate exceeded`, HTTP 429) — same input, backoff 2 / 4 / 8 / 16 s, only while the wait and one request fit in the round deadline / lease, abort-aware; the step gets `attempts` and `retried: "throttle"`. `begin`, `end`, presign, upload, `subscribe`, `deploy-stage`, status lookups and other failures are not retried. A `TOOL_FAILED` / `POLL_UNKNOWN` step and the stderr line keep the tool's `errorMessage` (local paths hidden, guard `scrub()`, one line, 300 characters) and `toolErrorCode`. Review round 2: retried tools are the frozen list `RETRYABLE_TOOLS`; the deadline is checked again after the wait (the original `TOOL_FAILED` stands when a request no longer fits); the step keeps `previousErrorCode` / `previousErrorMessage` and shows `nextAttemptAt` during the wait; the default wait ends on abort; control characters, every 12-digit run, multiply-encoded ARNs and more path forms are hidden before `scrub()`. Additive fields only (`schemaVersion` 1); `routeDelayMs` default stays 1500; the abort reason is unchanged.
* **B39 public rows and guest callers** (`docs/v5/B39-public-rows.md`, `HOW_TO_UPGRADE_V5.md` § 11.7, D105): with the session on, a row with a `sid` and an empty `uid` is public — a guest (empty `roles` or `uid`) and a member read public rows of their site, update/delete is admin only, and every non-admin `doList` leaves them out (`list(…, { excludePublic })`: `must exists(uid)` / scan `attribute_exists(uid) AND NOT attribute_type(uid, NULL)`); guests get 403 for everything else. New policy key `public: 'site' | 'any' | 'none'` (`AccessPublic`, default `'site'`; `'none'` = B13), helpers `MyManagerProxy.isGuestSession()` / `isPublicModel()` / `isPublicVisible()`, `DynamoScanFilter` condition `{ key, attrType }`.
* **Proxy routes** (`HOW_TO_UPGRADE_V5.md` § 21, knowledge `projects/lemon-core-v5/routes/SPEC.md`): the default decode resolves nested `{proxy+}` paths (`/houses/A/rooms/304` → the `rooms` controller with `param.houseId = 'A'`) when the child model FIELDS has `<parent singular>Id`; existing methods win at every level, otherwise the deepest level's method with `param.$sub`. A parent method `<mode><Parent><Child>` with pieces after the child also gets `param.<child>Id` (`GET /houses/A/rooms/1` → `getHousesRooms('A', { roomId: '1', $sub: '1' })`, singular in a fixed order, `400 CONFLICT` on a different query value, or when the child key is an ancestor key with another id) and wins over the child chain. Membership is checked before the handler (400 `INVALID PATH` / `CONFLICT`, 404 for a missing, soft-deleted or foreign link). A direct route with a target id and a registered parent key in the query 404s on mismatch. New `LambdaWEBHandler.addPrefix(prefix, controllers, { identity })` for `/public`, `/_api_`, `/_key_` (opt-in; an existing controller of the same type wins). The client `$sub` is always dropped. No new root name.
* **docs:** `HOW_TO_DEPLOY_V5.md` separates the v5 deployment track (pack / deploy / deploy-dev / migrate / env, **in preparation**) from the code upgrade in `HOW_TO_UPGRADE_V5.md`; `lemon-lambda-migrate` belongs to the deployment track (v5 B26).

### Changes

* **B39 session and session-off rules** (`docs/v5/B39-public-rows.md`): `getCurrentSession({ throwable })` with the session on no longer throws `.uid (user-id) is required!` (the session is returned with `uid: ''`, `canDo` decides); with `useSession: false` it still throws, and the `.identity` / `.sid` throws stay. `canDoWithoutSession` (adopted revision of D67) checks `hasAdminRole()` before the session (an IAM SigV4 caller passes the single-row handlers of a `useSession: false` controller) and refuses update/delete by an empty caller `uid` (was: `''` matched `''`).
* **B24-b pack dev-only link** (`docs/v5/B24-migration-targets.md` § B24-b): `lemon-lambda-pack` accepts a lock link only when it is a dev-only in-repo target (`node_modules/<pkg>` link, plain relative `resolved` inside the project, target entry and everything under it `dev: true`, no symlink escape) — the `scripts/deepmerge-safe` stand-in of the services. Every other local entry keeps `Local dependency is unsupported`. The link and its target are refused if they reach the runtime files; nothing is added to the snapshot or the ZIP (measured: `npm ci --omit=dev` does not need the target).
* **B24 deploy abort reason and name check**: the abort reason sent to `deploy.end` is `lemon-lambda-deploy:<code>` for every project except lemon-templates-api (keeps `templates-cli:<code>`; per-project map `ORG_DEFAULTS.deploy.abortReasonPrefixes`). `lemon-lambda-deploy` stops with `TARGET_MISMATCH` before `deploy.begin` when the resolved function names are not `<project>-<stage>-lambda` / `-backend`. `ORG_DEFAULTS.migration.target` / `.revision` / state-name keys and the `TARGET` / `REVISION` exports of `bin/lib/migrate-core.mjs` are replaced by `migration.targets` / `TARGETS`; the `TARGET_MISMATCH` / snapshot messages and the two `--help` lines name the reviewed targets.
* **B21 no `express`** (D81, `docs/v5/B20-local-gateway.md` § B21, `HOW_TO_UPGRADE_V5.md` § 20): the local server is a light local harness. `buildExpress()` keeps its API, but `app` is a small built-in request listener (`http.createServer(app)` and `supertest(app)` work) with local extension routes — `app.get/post/put/patch/delete/all`, `app.use`, `:name` params, `req.query/params/body/rawBody`, `res.status/set/header/json/send/sendStatus` — checked in order before the local API Gateway. A failing extension route → `500` (never hangs). The result's `express` is always `undefined` and `loadModule` is ignored (both deprecated). The front body reader and the Express router-stack code are removed.
* **B20 env loading in lemon-core**: `loadEnviron()` / `loadProfile()` are ported from lemon-devkit (same file, stage and merge rules, `FILE NOT FOUND:<path>`, `LS=1`); no `require('lemon-devkit')` remains (D80, reverses D33).
* **B20 response base64 flag**: `buildResponse()` sets `isBase64Encoded` only for a non-textual content type (`application/json`, `application/xml`, `*+json`, `*+xml`, `text/*` … are not flagged).
* **B20 local errors as API Gateway**: an unknown path or a method not on the resource → `403 Missing Authentication Token` (was 404 on the devkit server); a rejected handler → `502` at once (was a hanging request); a body over 10 MB → `413`. `GET /` shows the banner only without a `GET /` route.

### Fixes

* **B22 dynamo `paginatedRequest()`** (`docs/v5/B22-pinned-behaviours.md` § 1): the `async@3` `doWhilst` test now calls its callback, so `Query.exec()` / `Scan.exec()` call back after a success (merged result, `loadAll` pages via `LastEvaluatedKey`) and after a retryable error (one retry). Before, they never called back.
* **B22 OS2 429 retry on page 1** (§ 2): `generateSearchResult()` / `searchAll()` with `retryOptions.do` retries a 429 on any page, page 1 included (before: a 429 on page 1 ended with `[]`). Same `maxRetries` and wait; a retry no longer counts against `limit`.
* **B22 `$source` with a projection** (§ 3): `buildQueryBody()` with `$source: '*'` or an array and a `#field` projection gives `_source: { includes: [...] }` (before: `TypeError: $source.includes.push is not a function`). The object form is unchanged.
* **B22 `OS2Instance.search()` `indexName`** (§ 4): `params.indexName` searches that index (same options and FGAC manager), as `AbstractOS2Instance.search()` does. Before, it was ignored.
* **B22 legacy `$protocol(service, param, body)`** (§ 5): the 2nd argument is the default `param` and the 3rd the default `body` (before: both were the service URL); the 3rd argument no longer sets `isProd`. No caller in the org repos uses the 3-argument legacy form.
* **B22 `loadFromFile()`** (§ 6): documented only — a capitalised object key is read as a plural (`Users` → `user`), so a singular key loses its last letter (`Owner` → `owne`). No behaviour change.

### Dependencies

* `@aws-sdk/client-cloudwatch-logs` `^3.1159.0` added as an optional peer and devDependency (used by the logs tools).
* `lemon-devkit` removed from devDependencies (B20): lemon-core no longer loads it.
* `express` added as an optional peer (`^4.21.2 || ^5.0.0`) and a devDependency (`^4.22.3`), for `buildExpress()` (B20).
* `express` removed again (B21): no optional peer, no `peerDependenciesMeta` entry, no devDependency; the lock drops 53 packages. Services remove `express` from their `devDependencies`.

## 5.0.13–5.0.24 (package.json bump commits)

One row per `version` bump commit on `develop` (tags exist for 5.0.22–5.0.24). The entries are not split per version yet; see the B19–B39 section above and `git log`.

| Version   | Commit date | Commit     | Description (commit subject)
|--         |--          |--          |--
| 5.0.24    | 2026-11-03 | `01f89188` | v5.0.24 sns push
| 5.0.23    | 2026-11-02 | `a1e33f63` | v5.0.23 deploy resilience
| 5.0.22    | 2026-11-01 | `e3424d45` | v5.0.22 deploy resilience
| 5.0.21    | 2026-11-01 | `5c371dbe` | v5.0.21 guard the writers
| 5.0.20    | 2026-11-01 | `13b6ca93` | v5.0.20 migration gaurd
| 5.0.19    | 2026-11-01 | `4726bfd9` | v5.0.19 released
| 5.0.18    | 2026-11-01 | `e5b7534e` | v5.0.18
| 5.0.17    | 2026-11-01 | `68b05490` | v5.0.17 released
| 5.0.16    | 2026-10-31 | `16d38a92` | v5.0.16 released
| 5.0.15    | 2026-10-31 | `5cb89260` | v5.0.15 released
| 5.0.14    | 2026-10-31 | `d12b1ece` | v5.0.14 released
| 5.0.13    | 2026-10-30 | `352f0d36` | v5.0.13 released

## 5.0.12 (2026-10-30)

### Dependencies

* `lemon-devkit` `^0.2.1` → `^0.2.3` (B18-f): lemon-devkit 0.2.3 drops the deprecated `request` (Node `http`/`https` in `exec-cli`), so the `request` → `form-data` / `qs` / `tough-cookie` / `uuid` chain leaves the tree. Full `npm audit` 6 → **0**; `--omit=dev` stays 0. devDependencies only.
* `vitest` and `@vitest/coverage-v8` `^4.1.4` → `^4.1.12` (B18-d, `docs/v5/B18-audit-coverage.md`): fixes `@vitest/mocker` (GHSA-82fw-gwwq-j7x9, GHSA-qxg6-89mg-rqv8). Full `npm audit` 9 → 6 rows; the 6 left (the `lemon-devkit` → `request` chain) go with the lemon-devkit bump above. devDependencies only; no runtime change.

### Tests

* `src/tools/express.spec.ts`: the pinned `lemon-devkit` range follows the bump (`^0.2.3`).
* **B18 coverage** (`docs/v5/B18-audit-coverage.md` § Coverage): 23 offline `*.b18.spec.ts` files (+256 tests) for dynamo, AWS services, OpenSearch, storage, extended cores, API service, engine and helpers — `npm test` 64 / 880 → 87 / 1136, lines 70.28 % → 96.39 %, branches 63.72 % → 85.87 %. Six current behaviours are pinned and listed for separate fixes. No `src/` change besides one prettier line wrap.

### Repository

* `.npmignore`: the `codecov` (`.codecov.yml`) and `travis` (`.travis.yml`) remnants removed; both files were removed in B17.

## 5.0.11 (2026-10-30)

### Dependencies

* `lemon-model` `5.0.2` → `5.0.4`, exact pin (B17-f, D73 "the pair"): lemon-model 5.0.3 fixes TS2411 on `GeneralItem` / `SimpleSearchParam` (strict consumers of `lemon-core/model` no longer need `skipLibCheck`), 5.0.4 is a devDependencies clean-up. No runtime change in lemon-core.

### Repository

* **B17 repository hygiene** (`docs/v5/B17-repo-hygiene.md`): `.travis.yml` removed (last changed 2022-02, nothing in the repo runs or references it; its Codecov token stays in git history and must be rotated by the owner) and the codecov badge with it; `.github/workflows/docgen.yaml` removed (typedoc, S3 copy and `gh-pages` deploy; the doc scripts went in #225). `CONTRIBUTING.md` gets the `v5` branch flow. No package change.

## 5.0.10 (2026-10-30)

### Fixes

* **B16-b resolution shims** (`docs/v5/B16-model-subpath.md` § Resolution shim, `HOW_TO_UPGRADE_V5.md` § 16): physical `model/package.json` and `testing/package.json` (`main`/`types` into `dist/`) so `lemon-core/model` and `lemon-core/testing` resolve for consumers on TypeScript `moduleResolution: node` and Jest 27, which ignore the `exports` map. The `exports` map is unchanged. Consumers remove the `paths` / `moduleNameMapper` lines they added for 5.0.9.

## 5.0.9 (2026-10-30)

### Features

* **B16 sub-path `lemon-core/model`** (`docs/v5/B16-model-subpath.md`, `HOW_TO_UPGRADE_V5.md` § 16): `export * from 'lemon-model'` — every lemon-model name (`field`, `fieldsOf`, `specsOf`, `FIELDS_KEY`, …) through lemon-core, with an ESM wrapper `dist/esm/model.mjs`. The objects are the lemon-model objects; `CoreModel` is the same class as on the root.

### Dependencies

* `lemon-model` pinned to the exact version `5.0.2` (was `^5.0.2`), D73: the lemon-core version fixes the lemon-model version ("the pair"), so one install holds one lemon-model and one `CoreModel` class. Each release names its lemon-model here.

### Consumers

* Do not declare `lemon-model` in a service. The 32 v4 names from `lemon-core`, every other lemon-model name from `lemon-core/model`.
* No root change: the root keeps the 32 v4 lemon-model names (S-06); `api:check` unchanged.

## 5.0.8 (2026-10-30)

* lemon-model `^5.0.2`.

### Behaviour changes

* **B15 security follow-up** (session on only; `docs/v5/B15-security.md`, `HOW_TO_UPGRADE_V5.md` § 11.7 and § 15.2). Session off and local mode are unchanged.
  1. `doList` reads `?view=`: no view = `mine` (`sid` + `uid`) for a non-admin (was the `site` list; ask `?view=site`), `admin` for an admin-like caller (the B13 admin list). `mine` · `group` · `site` · `admin`; other values → `400 INVALID - view[…] is invalid` unless `resolveListView()` is overridden.
  2. `policy.list` is the widest scope a non-admin may ask for (`owner` < `group` < `site` < `any`; wider → 403); a non-admin `view=admin` → `403 NOT ALLOWED - view[admin] needs admin`.
  3. `?view=` is reserved and never reaches `packSearchParam` as a filter.
  4. A protocol caller (`context.channel === 'internal'`) is admin for the CRUD defaults (`policy.internal: 'admin'`, default); `internal: 'identity'` evaluates it by the relayed identity. An entry without `channel` is not internal. `hasAdminRole()` is unchanged.
  5. `getCurrentSession()` returns the identity as the session under `channel: 'internal'` without `userAgent` (relayed users are no longer `403 IDENTITY-TOKEN`).
  6. The relay whitelist gets `cid` and `aid`.
  7. Cross-cloud (`identity.cid` ≠ own `context.accountId`): `policy.cross` `'accept'` (default), `'identity'`, `'deny'` (403); the `TRACE` line gets ` cross=1`.
  8. `AccessPolicy` / `DEFAULT_ACCESS_POLICY` have 7 keys (`internal: 'admin'`, `cross: 'accept'`); an unknown `internal`/`cross` value → 403.

### Features

* Root types `AccessInternal`, `AccessCross`; `MyCoreProxy.isCrossCloud()` / `isInternalAdmin()`, `MyManagerProxy.isAdminLike()`, `packSearchParam` options `policy`/`asAdmin`, `AbstractCRUDController.resolveListView()` (protected).

## 5.0.7 (2026-10-30)

* Re-publish of 5.0.6 (same source).

## 5.0.6 (2026-10-30)

### Behaviour changes

* **B14 call channel, relay and trace** (`docs/v5/B14-relay-context.md`, `docs/v5/B14-relay-context-impl.md`, `HOW_TO_UPGRADE_V5.md` § 15).
  1. Every entry sets `context.channel` (`external` / `internal` / `local`); `fields/admin` is gated by `channel !== 'external'` instead of `domain`.
  2. Internal hops carry the signed relay `x-lemon-relay` (identity summary + trace) instead of the caller's full context: downstream `$ctx.cookie`, `$ctx.authorization`, `$ctx.clientIp`, `$ctx.domain`, `identity.meta` are `undefined`.
  3. `context.trace` (`tid`, `hop`, `via`, `pid`, `src`) and one `TRACE` log line per entry; `doReportError()` adds `trace`.
  4. Hop cap `PROTOCOL_MAX_HOP` (default 8) → `508 LOOP DETECTED`.
  5. `x-protocol-context` is deprecated: `PROTOCOL_LEGACY_CONTEXT` (`off` default, `send`), `PROTOCOL_LEGACY_ACCEPT` (`warn` default, `accept`, `reject`); `HEADER_PROTOCOL_CONTEXT` `@deprecated`.
  6. lemon-model `^5.0.1` (`NextContext.channel`, `trace`).
* **B13 default data-access policy** of `AbstractCRUDController` (session on only; `docs/v5/B13-access-policy.md`, `HOW_TO_UPGRADE_V5.md` § 11.7). Restore the v5 read rule with `policy: { read: 'site' }`.
  1. A same-site user's `read` of another user's row → 403 (default `read: 'owner'`).
  2. An empty `uid` in the session or the row → 403 for every action (admin excepted).
  3. An offsite session (`sid` empty) `list` → 403 (was: an unfiltered list); `doList` calls `canDo('list')` first.
  4. A `sid`-less row: `read` is admin only like update/delete (`SID_LEGACY_ACCESS=open` keeps v4).
  5. `create` stamps the session `gid` (when the model has none).
  6. Admin is decided before the session: IAM SigV4 callers and `roles: ['admin']` claims pass without `403 IDENTITY-TOKEN`.
  7. `doPostBulk`/`doPutBulk` check every item first and report every denied id (`403 NOT ALLOWED - bulk[<action>] denied ids[…]`); nothing is written on a denial.

### Features

* Root names `AccessScope`, `AccessPolicy`, `DEFAULT_ACCESS_POLICY`; `CanDoOptions.policy`, controller option `policy`, `MyManagerProxy.accessPolicy()` / `effectivePolicy()`, `packSearchParam` option `scope`.


## 5.0.5 (2026-10-30)

* B10: `getHelloArn()` takes a 12-digit account only, own Lambda account first; circular-safe stringify on the error report path; secret header values masked in logs; `PROTOCOL_VERIFY=enforce` runbook and masked decrypted config values in the init log; CLI `lemon-fields-types` (`HOW_TO_UPGRADE_V5.md` § 13.1–§ 13.5).
* `LOCAL_TRANSPORT=mock` opt-in local transport for protocol calls (§ 11.3.1).

## Version history (from README, up to 5.0.12)

The `VERSION INFO` table of `README.md`, moved here unchanged.

| Version   | Description
|--         |--
| 5.0.12    | B18: tests 87 files / 1136 (lines 70 % → 96 %), vitest `4.1.12`, lemon-devkit `^0.2.3` (no `request`) — `npm audit` 0 (devDependencies only).
| 5.0.11    | B17: lemon-model `5.0.4` exact pin (TS2411 fix for strict consumers of `lemon-core/model`), repo hygiene (`.travis.yml`·typedoc workflow removed, CONTRIBUTING `v5` flow).
| 5.0.10    | B16-b resolution shims `model/`·`testing/` for `moduleResolution: node` and Jest 27 (§ 16).
| 5.0.9     | B16 sub-path `lemon-core/model` (`export * from 'lemon-model'`), lemon-model pinned exact `5.0.2` (D73).
| 5.0.8     | B15 security follow-up (§ 11.7, § 15.2); lemon-model `^5.0.2`.
| 5.0.7     | Re-publish of 5.0.6 (same source).
| 5.0.6     | B13 default data-access policy of `AbstractCRUDController` (§ 11.7); B14 `context.channel`, signed relay `x-lemon-relay`, `TRACE` line, `x-protocol-context` deprecated (§ 15); README rewritten as the v5 entry point; lemon-model `^5.0.1`.
| 5.0.5     | B10: `getHelloArn()` account (§ 13.1), circular-safe reports (§ 13.2), masked header logs (§ 13.3), enforce runbook + masked config log (§ 13.4), `lemon-fields-types` (§ 13.5); `LOCAL_TRANSPORT=mock` opt-in (§ 11.3.1).
| 5.0.4     | `context.source` carries the first request path; `npm audit --omit=dev` 0 (`qs`, `randomUUID()`, AWS SDK `^3.1159.0`).
| 5.0.3     | KMS `Decrypt` via SigV4 + Node `https`, without `@aws-sdk/client-kms` on the boot path.
| 5.0.2     | per-request `PERF` lines (`request`, `handle`).
| 5.0.1     | `GET /<type>/fields/admin` + `checkFieldsAdmin()`; env `DEFAULT_TIME_ZONE`, `DATE_ONLY_CLOCK`, `SID_LEGACY_ACCESS`.
| 5.0.0     | Node 24, ESM entry + `exports`, AWS SDK optional peers, OpenSearch client, `@field()`, signed protocol calls.
| 4.3.0     | embed cores template layer as extended/cores
| 4.2.6     | optimized `$protocol.execute()` to support async lambda invocation.
| 4.2.5     | optimized `isBase64Encoded` to support apigwBinary. (from `4.1.17`)
| 4.2.4     | optimized `doReportError` to ignore in local dev. (from `4.1.16`)
| 4.2.3     | optimized `ManagerProxy.inc()` w/ `string[]` parameters.
| 4.2.2     | optimized `StorageService.increment()` w/ `string[]` parameters.
| 4.2.1     | optimized `storage-service` w/ `dummy` service (+ audit fix).
| 4.2.0     | optimized `node@24.15.0` w/o `ttypescript` + `jest`.
| 4.1.12    | optimized `synchronizer` w/o `elastic` config.
| 4.1.12    | optimized `@aws-sdk` w/ version `3.971.0`.
| 4.1.11    | optimized `proxy.mget` w/ `error-reporting` option.
| 4.1.9     | optimized `proxy.mget` w/ `getaddrinfo` error.
| 4.1.5     | optimized `saveAllUpdates` w/ failed model as cause.
| 4.1.2     | optimized `asErrorPayload` w/ env[`MY_PARALLEL_THROW`].
| 4.1.0     | optimized `DynamoService.mreadItem()` along with `lemon-model@1.1.1`
| 4.0.8     | optimized `findKMSService()` w/ shared pool storage.
| 4.0.7     | optimized `verifyJWT()` w/ more detail error.
| 4.0.6     | optimized `loadProfile()` as sync call.
| 4.0.5     | improve `$protocol` w/ `lambda` invoke.
| 4.0.0     | optimized with `nodejs22`.
| 3.2.16    | improve `ALBHandler` to support `elb` event.
| 3.2.15    | improve `NextContext` to support `referer` and `origin` header.
| 3.2.13    | improve `createSigV4Proxy()` to support the sig-v4 request to AWS.
| 3.2.12    | improve `buildResponse()` to determin content-type of html.
| 3.2.11    | updated `elastic6-service` to support `SearchProxy`.
| 3.2.10    | updated `elastic6-service` to fix `400 ILLEGAL ARGUMENT` (script parsing).
| 3.2.9     | improve `elastic6-service` w/ latest open-search.
| 3.2.8     | updated `ttypescript^1.5.15`, and optimized.
| 3.2.7     | cleanup log message in `AWSS3Service`, and optimized.
| 3.2.6     | improve `listObjects()` in `AWSS3Service` w/ prefix.
| 3.2.5     | improve `doReportError` in `lambda-web-handler`.
| 3.2.4     | updated with `lemon-model@1.0.2`.
| 3.2.3     | support `ES7.10`, and improve sync to elastic.
| 3.2.1     | improve `getIdentityId()` w/ `env:LOCAL_ACCOUNT`.
| 3.2.0     | upgrade all packages, and clear `audit fix`.
| 3.1.2     | refactoring with `lemon-model@1.0.0` for shared types.
| 3.1.1     | support `ManagerProxy`, `AbstractProxy` and `$ES6`. (`x-lemon-identity` as WebToken)
| 3.1.0     | upgrade `typescript^4.6.2`, and optimized.
| 3.0.2     | support `helpers` like `$T`.
| 3.0.0     | improve search-client with `@elastic/elasticsearch@7.12` to support AWS `OpenSearch 1.1` (compartible with `ES6.2`).
| 2.2.20    | improve an extra feature from `aws-s3-service` to 'lemon-images-api'
| 2.2.19    | improve search filtering feature for `ES6 autocomplete search`.
| 2.2.18    | support `$U.jwt(passcode).encode(...)` w/ `npm`.
| 2.2.16    | hot-fix `utf8 encoding of json` in `AWS.S3`.
| 2.2.15    | hot-fix `Cannot read property 'setIndex' of null` in `Dynamo`.
| 2.2.14    | support `CacheService`, and support appending entry into list in `Dynamo`.
| 2.2.13    | improve `LambdaWEBHandler` to support custom web-response including headers.
| 2.2.12    | improve `AWSS3Service` to use pure JS image library because of AWS compatibility issue.
| 2.2.11    | improve `AWSS3Service` by adding handy method and metadata+tag handling
| 2.2.10    | improve `Access-Control-Allow-Origin` w/ `Access-Control-Allow-Credentials: true`.
| 2.2.9     | support `content-type:application/x-www-form-urlencoded` form data.
| 2.2.6     | improve `search`, and support `cookie` in NextContext.
| 2.2.5     | support `Access-Control-Allow-Headers` for CORS.
| 2.2.3     | support `x-lemon-language` header in identity.
| 2.2.0     | support `AbstractManager` for the template of model managers.
| 2.1.17    | support `filter()` in DynamoStream.
| 2.1.16    | improve `lock()` w/ 404 error, and `.aggregations` in QueryResult.
| 2.1.14    | support `hash` param for `MocksAPIService`.
| 2.1.13    | support `HttpStorage`, `$U.crypto2`, and `/favicon.ico`.
| 2.1.12    | support `userAgent` in NextContext.
| 2.1.11    | improve `syncToElastic6`, and `DynamoScanService`.
| 2.1.10    | support `loadProfile()`, and lookup-id style.
| 2.1.8     | improve `express` of request-context.
| 2.1.7     | improve `TypedStorageService` w/ `save()`.
| 2.1.5     | support `GeneralAPIController` along w/ `UniqueFieldManager`.
| 2.1.3     | support `asNextIdentityAccess()` for access identity.
| 2.1.2     | support `ProxyStorageService` for shared common storage.
| 2.1.1     | support `enqueue()` with delayed-seconds.
| 2.1.0     | support `ProtocolService` for inter communication of micro-services.
| 2.0.10    | support to display the current name/version by `GET /`.
| 2.0.9     | improve `Elastic6Service` + `Elastic6QueryService`.
| 2.0.8     | improve `APIService` w/ mocks data.
| 2.0.7     | improve `StorageService` along w/ dummy-storage-service.
| 2.0.6     | support `CoreWEBController`, and `lambda.cores.web.addController(...)`
| 2.0.5     | support `APIService`, and fix `engine.initialize()`
| 2.0.3     | support `StorageService` along with `DynamoStorageService`
| 2.0.0     | improve `lemon-engine`, and support `typescript` fully.
| 1.2.15    | improve `doReportError` with error message
| 1.2.12    | support `doReportMetric()` for saving metric data.

## [1.2.0](https://github.com/lemoncloud-io/lemon-core/compare/v1.1.2...v1.2.0) (2019-08-16)


### Bug Fixes

* context null ([5435b9b](https://github.com/lemoncloud-io/lemon-core/commit/5435b9b))
* improve `do_parrallel()` ([1cf5821](https://github.com/lemoncloud-io/lemon-core/commit/1cf5821))
* improve isUpperStr ([ee4a09d](https://github.com/lemoncloud-io/lemon-core/commit/ee4a09d))


### Features

* executeServiceApi() ([113c84a](https://github.com/lemoncloud-io/lemon-core/commit/113c84a))
* kms-service ([0c18c83](https://github.com/lemoncloud-io/lemon-core/commit/0c18c83))
* mod uuid ([bf3deff](https://github.com/lemoncloud-io/lemon-core/commit/bf3deff))
* s3 service ([ef91deb](https://github.com/lemoncloud-io/lemon-core/commit/ef91deb))
* sns-service ([981374a](https://github.com/lemoncloud-io/lemon-core/commit/981374a))
* WSC for web-socket client ([3fd3a15](https://github.com/lemoncloud-io/lemon-core/commit/3fd3a15))
* WSS for web-socket server ([0fc2bad](https://github.com/lemoncloud-io/lemon-core/commit/0fc2bad))


### Tests

* close server ([779d740](https://github.com/lemoncloud-io/lemon-core/commit/779d740))
* optimize test ([891b2e2](https://github.com/lemoncloud-io/lemon-core/commit/891b2e2))



### [1.1.2](https://github.com/lemoncloud-io/lemon-core/compare/v1.1.1...v1.1.2) (2019-08-10)



### 1.1.1 (2019-08-10)


### Bug Fixes

* environ path ([ca2d525](https://github.com/lemoncloud-io/lemon-core/commit/ca2d525))
* node null in parallel ([cab68bb](https://github.com/lemoncloud-io/lemon-core/commit/cab68bb))
* optimize doReportError() ([05f9b70](https://github.com/lemoncloud-io/lemon-core/commit/05f9b70))
* optimize test ([d8ca727](https://github.com/lemoncloud-io/lemon-core/commit/d8ca727))
* test error w/o crendentials ([d0d9984](https://github.com/lemoncloud-io/lemon-core/commit/d0d9984))
* test SQS ([04e7a67](https://github.com/lemoncloud-io/lemon-core/commit/04e7a67))
* type error ([6f01f27](https://github.com/lemoncloud-io/lemon-core/commit/6f01f27))


### Features

* optimize envrion test ([2d02647](https://github.com/lemoncloud-io/lemon-core/commit/2d02647))
* update `lemon-hello-api[#1](https://github.com/lemoncloud-io/lemon-core/issues/1).3.0` ([e0a0173](https://github.com/lemoncloud-io/lemon-core/commit/e0a0173))


### Tests

* **environ:** optimized ([80a6e2b](https://github.com/lemoncloud-io/lemon-core/commit/80a6e2b))
* improve tools ([d95c6ee](https://github.com/lemoncloud-io/lemon-core/commit/d95c6ee))
* optimize express ([21cf2f1](https://github.com/lemoncloud-io/lemon-core/commit/21cf2f1))
