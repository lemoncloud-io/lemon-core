# v5 B19-b — build / local-run / deploy / migrate tools (`lemon-lambda-*`)

Status: implemented on `feat/v5-b19-bin-deploy` (base `v5` @ `ddd5223f`, lemon-core 5.0.12). The tools were
written in lemon-templates-api `bin/` (snapshot `d57dc5b`). They move to lemon-core so that every service runs the
same, reviewed code through an npm `bin` instead of a copy. The invoke / observe tools (`lambda-invoke`, `logs`,
`perf`, `fields-admin`, `loop-check`) are B19-a; see `docs/v5/B19-bin-tools.md`.

## Tools

| bin                       | source (templates-api) | does                                                                                   |
| ------------------------- | ---------------------- | -------------------------------------------------------------------------------------- |
| `lemon-lambda-pack`       | `bin/pack.mjs`         | build a verified Lambda ZIP + `manifest.json` in Docker; no AWS credentials            |
| `lemon-lambda-local`      | `bin/lambda-local.mjs` | run a pack artifact (or a compiled handler dir) in local Node child processes          |
| `lemon-lambda-deploy`     | `bin/deploy.mjs`       | offline deployment plan by default; `--apply` deploys through the deploy-service tools |
| `lemon-lambda-deploy-dev` | `bin/deploy-dev.mjs`   | the guarded dev release of the migrated dev target (code only)                         |
| `lemon-lambda-migrate`    | `bin/migrate.mjs`      | one guarded phase of a reviewed stack migration; offline plan by default               |
| `lemon-lambda-env`        | — (new in B26)         | env file `<stage>` → private JSON map (`build`); read-only key diff with live (`diff`) |

All of them run from the **service root**: relative paths (`--config`, `--artifact`, `--output`, `pack.config.json`)
resolve against `process.cwd()`. Only the tools' own files (the forked `deploy-credentials.mjs`,
`migrate-process.mjs` and `local-runtime.mjs` workers) are located from `import.meta.url`, so they work from
`node_modules/lemon-core/bin/lib/`.

Consumer `package.json` (same script names as templates-api, so its docs and habits still apply):

```json
{
    "scripts": {
        "pack": "lemon-lambda-pack",
        "lambda:local": "lemon-lambda-local",
        "lambda:deploy": "lemon-lambda-deploy",
        "lambda:deploy:dev": "lemon-lambda-deploy-dev",
        "lambda:migrate": "lemon-lambda-migrate"
    }
}
```

`npm run lambda:deploy -- --help` (or `npx lemon-lambda-deploy --help`) prints the usage. Every tool exits `0` on
`--help`.

### Optional peers

| tool                              | needs                                                       | when                                           |
| --------------------------------- | ----------------------------------------------------------- | ---------------------------------------------- |
| `pack`, `local`, `migrate` (plan) | nothing beyond Node ≥ 24 (`pack` also needs Git and Docker) | always                                         |
| `deploy`, `deploy-dev` (plan)     | nothing                                                     | offline plan never loads an SDK or credentials |
| `deploy`, `deploy-dev` `--apply`  | `@aws-sdk/client-lambda`, `@aws-sdk/credential-providers`   | loaded on `--apply` only                       |

Both are existing optional `peerDependencies` of lemon-core (`^3.1159.0`). When one is missing, `--apply` stops
before any request with `{"status":"failed","code":"MISSING_PEER","message":"Optional peer <pkg> is missing; run: npm i -D <pkg>"}` (exit 1). SigV4 signing uses `@smithy/signature-v4`, already a lemon-core dependency, with a
`node:crypto` SHA-256 (the same as `NodeSha256` in `src/cores/aws/kms-fetch.ts`); the templates-api imports
`@smithy/protocol-http` and `@aws-crypto/sha256-js` are not needed.

## `lemon-lambda-pack`

```text
lemon-lambda-pack [--runtime nodejs24.x] [--architecture x86_64|arm64] [--output <new dir>] [--config <file>]
```

-   Config: `pack.config.json` in the service root (`--config` to change). Keys: `schemaVersion: 1`, `runtime`
    (`nodejs24.x` only), `architecture` (`x86_64`|`arm64`), `image` (the public Lambda Node 24 image, optionally
    digest pinned), `sourcePaths` (must include `package.json`, `package-lock.json`), `runtimePaths` (must include the
    handler file), `handler: { file, export }` (file at the ZIP root), `buildScript` (npm script name), `outputRoot`,
    `maxZipBytes` (default 50 MiB), `maxUncompressedBytes` (default 250 MiB).
-   Builds from a source snapshot of the listed paths (no symlinks, no `.git`/`.env`/`env`/secret-like files, no
    host `node_modules` or `dist`), runs `npm ci` + the build script + `npm ci --omit=dev` in the selected Linux
    image, writes `lambda.zip` and `manifest.json` (file hashes, lockfile hash, Git SHA, dirty flag, image digest).
-   Publishes the result only after ZIP extraction and an offline handler-export smoke in the same image.
-   Local lock entries (`link`, `file:` / `link:` / relative / absolute `resolved`) are rejected, except a dev-only
    in-repo link such as a `file:` devDependency stand-in (B24-b, `docs/v5/B24-migration-targets.md` § B24-b). Such a
    link and its target never reach the ZIP.
-   Exit `1` with `[pack] failed: <message>` on any failure.

## `lemon-lambda-local`

```text
lemon-lambda-local --artifact <pack-result-dir> --event <json-file> [options]
lemon-lambda-local --root <compiled-handler-dir> --event <json-file> [options]
```

Options: `--mode cold|warm` (default `cold`), `--runs N`, `--timeout-ms N` (default 3000, includes cold init),
`--handler-file F --handler-export N` (together), `--env-file F` (JSON object of strings), `--function-name`,
`--function-version`, `--function-arn` (default: a synthetic local ARN with account `000000000000`),
`--memory-size MB` (reported only), `--max-log-bytes N` (default 65536 per stream), `--network deny|allow`
(default `deny`, a Node guard, not a sandbox), `--json`.

-   Verifies the artifact ZIP against `manifest.json` (SHA-256, file list) before running it.
-   Trusted code only. Host credentials, `HOME`, `NODE_OPTIONS` and `NODE_PATH` are not inherited.
-   No Lambda IAM, VPC, CPU/memory allocation, freeze/thaw or cloud cold-start emulation.
-   Exit `0` when every run succeeds, `1` when a run fails, `2` on invalid input.

## `lemon-lambda-deploy`

```text
lemon-lambda-deploy --config <config.json> --artifact <pack-directory> [--apply] [--receipt-dir <dir>]
```

Config (JSON, placeholders):

```json
{
    "schemaVersion": 1,
    "mode": "code",
    "project": "<name>-api",
    "stage": "dev",
    "region": "<region>",
    "account": "<12-digit account>",
    "endpoint": "https://<api-id>.execute-api.<region>.amazonaws.com/<stage>",
    "profile": "<aws profile>",
    "artifactBucket": "<bucket>",
    "keyPrefix": "<name>-api/dev"
}
```

`mode: "bootstrap"` also needs `environmentFile` (sibling JSON of string values), `deletionProtection` (boolean),
`routes` (path / `httpMethod` / `authorizationType` `NONE`|`AWS_IAM` / `cors`; a public `GET /` is required) and
may set `policy` (`kmsKeyArn`, `kmsDecryptKeyArn`, `kmsEncryptKeyArn`, `identityPoolId`, `bucket`, `snsPushEndpoints`). Optional in
both modes: `expect` (exact expected `GET /` payload), `requestTimeoutMs`, `pollIntervalMs`, `maxPolls`,
`routeDelayMs`, `websocket` (§ WebSocket API), `restApi` (§ REST API endpoint type), `vpc` (§ VPC). Unknown keys are
rejected.

Safety model:

-   **Dry run by default.** Without `--apply` the tool validates the config and the pack artifact (ZIP and manifest
    hashes, `nodejs24.x`/`x86_64`, ≤ 50,000,000 bytes) and prints the plan JSON. It reads no credentials and makes no
    request.
-   **`--apply`** resolves credentials in a forked worker with a deadline (POSIX process group, killed on timeout or
    parent exit), checks the live function (`lambda:GetFunctionConfiguration` + `ListTags`: managed, Active,
    Node 24, x86_64, packaged handler, configured account/region) before opening a deployment round, then calls the
    deploy-service tools (`<endpoint>/tools/<namespace>.<tool>@1`, SigV4 `execute-api`) in order: resolve names /
    policy, begin, presigned conditional ZIP PUT, functions (+ bootstrap resources), end. Every returned ARN / URL must
    match the configured account and region.
-   **Receipts.** Each step is written to a private receipt (`--receipt-dir`, default `.artifacts/deploy`, dir 0700,
    file 0600, atomic rename) without environment values or policy statements. A failure after begin aborts the round
    (`end` with a reason); an unconfirmed outcome is reported as `unknown`.
-   Output: plan or result JSON on stdout; one JSON error line on stderr (`status`, `code`, `message`, `receipt`,
    `deployId`). Exit `0` done, `1` failed, `2` invalid input/arguments, `3` unknown outcome (inspect the receipt).

### WebSocket API (B47)

A service with a WebSocket API (the sls `socket` function with `websocket` events, e.g. the sockets services) adds the
optional top-level key `websocket`. Without it, the plan, the tool calls and the receipt are byte-identical to
before (spec-locked).

```json
{
    "websocket": {
        "routeSelectionExpression": "$request.body.action",
        "routes": [
            { "routeKey": "$connect", "authorizationType": "NONE" },
            { "routeKey": "$disconnect", "authorizationType": "NONE" },
            { "routeKey": "$default", "authorizationType": "NONE" },
            { "routeKey": "echo", "authorizationType": "NONE" }
        ],
        "probeTimeoutMs": 10000
    }
}
```

-   Bootstrap: `routes` 1–50, unique `routeKey` (`$connect` / `$disconnect` / `$default` or a custom
    `[A-Za-z0-9_.:-]{1,128}`), `authorizationType` `NONE`|`AWS_IAM`|`CUSTOM` (`authorizerId` exactly for `CUSTOM`),
    optional `timeoutInMillis` 50–29000. `routeSelectionExpression` defaults to `$request.body.action`
    (`$request.body.<path>`), `probeTimeoutMs` to 10000 (1000–15000). Unknown keys are rejected.
-   Code mode: `"websocket": true` (or the same block); only its presence matters.
-   **Third function.** The components become `lambda`, `backend`, `socket` (`<project>-<stage>-socket`, 512 MB /
    300 s, same handler, artifact and merged environment), with a log group each. Code mode updates all three
    (`socket-code`); a missing `socket` function is `FUNCTION_MISSING` before begin.
-   **Order (bootstrap).** `resolve-names` also resolves `socket` and must return `websocketApiName`
    (`NAMES_MISSING` before begin otherwise). After the ZIP upload and **before** `ensure-role`:
    `aws.apigatewayv2.ensure-websocket-api@1` (`websocket-api`), then `resolve-policy` again with `websocketApiId`
    (`websocket-policy`; it must equal the first policy plus one `OwnWebsocketConnections` statement —
    `execute-api:ManageConnections` on `<apiId>/<stage>/*/@connections/*`), so the one `ensure-role` call carries it.
    After the REST stage: `ensure-websocket-route@1` per route to the `socket` function (`websocket-route-<n>`,
    `routeDelayMs` apart), then `deploy-websocket-stage@1` (`websocket-stage`: stage = config stage, `expectRoutes` =
    every route key, `probe.timeoutMs`; a `$connect` handshake only, no echo message).
-   The API and route tools are throttle-retried (B34); the stage tool is not (like `deploy-stage@1`). The receipt
    gains `websocket: { apiId, wssUrl, stageName }` and the third function.

### REST API endpoint type (T47-12)

Bootstrap calls `aws.apigateway.ensure-rest-api@1` with `endpointType: "REGIONAL"`. A REST API that Serverless
created is `EDGE` by default, and the deploy service refuses a type change with
`409 CONFLICT - endpointType mismatch; existing REST API left unchanged`. So a service adopted into deploy-service
ownership with an `EDGE` API sets the optional top-level key `restApi`:

```json
{
    "restApi": { "endpointType": "EDGE" }
}
```

-   `endpointType`: `REGIONAL` | `EDGE` | `PRIVATE`, required inside the block. Unknown keys and other values are
    `INVALID_INPUT` (both modes). Read the live type first (`aws apigateway get-rest-api --rest-api-id <id>`,
    `endpointConfiguration.types`); the deploy service still refuses a mismatch.
-   Bootstrap: the value goes to the `ensure-rest-api@1` input, the plan's `configuration.restApi` and the REST step
    text (`REST API (EDGE) / …`). Nothing else changes.
-   Code mode: accepted and ignored (code mode does not call the REST API tool); plan, calls and receipt are unchanged.
-   Without the block, the plan, the tool calls and the receipt are byte-identical to before (spec-locked by the
    pre-B47 snapshot digests). With `"REGIONAL"` written out, the tool calls are the same and the receipt differs only
    by the plan it embeds.

### VPC

Bootstrap creates every function outside a VPC, and the role it asserts has no network-interface actions. A service
that runs in a VPC sets the optional top-level key `vpc`:

```json
{
    "vpc": {
        "subnetIds": ["subnet-0123456789abcdef0", "subnet-0fedcba9876543210"],
        "securityGroupIds": ["sg-0123456789abcdef0"]
    }
}
```

-   `subnetIds` (1–16) and `securityGroupIds` (1–5) are both required, each id once. Unknown keys and malformed ids
    are `INVALID_INPUT` (both modes). The ids belong to one account and stage, so each stage config has its own.
-   Bootstrap: `resolve-policy@1` gets `vpcNetworkInterfaces: true` (also with `websocketApiId`), so the one role
    carries the `VpcNetworkInterfaces` statement, and every `ensure-function@1` input gets `vpc`. The plan gains
    `configuration.vpc`, `configuration.policy.vpcNetworkInterfaces` and the step text `functions ×2 in VPC + …`.
-   The deploy service must support VPC functions: a policy without the `VpcNetworkInterfaces` statement stops as
    `POLICY_MISSING` before begin.
-   The first function in a subnet / security-group pair that no function has used stays `Pending` for minutes, and
    the deploy service answers within 30 s. When the `ensure-function@1` request of a function this run creates ends
    unknown, bootstrap reads the function every `pollIntervalMs` (for 5 minutes less one `requestTimeoutMs`) and, once
    it is `Active` in the configured VPC, sends the same input once more. The second request is never sent in the
    first 30 s of the wait: the cut request can still run in the deploy service. A read that fails is asked again.
    The receipt keeps the cut step (`retried: "vpc-pending"`), one `<name>-wait` step (`polls`, and `functionState`,
    the last state read) and the new step. A function that is missing, `Failed`, in another VPC or still `Pending`
    ends as before (exit `3`, round left open). Recovery by `functionState`: `Pending` — wait until the function is
    `Active`; `Failed` — delete the function (Lambda does not repair a function whose creation failed). Then close
    the round (`lemon.deploy.end@1` with `status: "aborted"` and the receipt's `deployId`, or wait for the 30-minute
    lease) and run again.
-   A live function keeps its VPC; this tool does not switch it. With the block, a live function in another VPC, or
    outside one, stops as `VPC_MISMATCH` at the preflight (before begin, nothing written; the order of the ids does
    not matter). Without the block the `vpc` input is not sent, so the deploy service keeps the live VPC.
-   A migrated (adopted) service is deployed in code mode, not with bootstrap. Bootstrap sends fixed values, so a run
    on a migrated service sets every function back to 512 MB and 30 s / 300 s and the schedule back to `DISABLED`.
    Without the block such a run is refused by `ensure-role@1` (`400 INVALID - … would DROP live Sid(s)`) after
    begin (round aborted, role unchanged). With the block, a live function whose memory size or timeout differs from
    the fixed values stops as `FUNCTION_MISMATCH` at the preflight (before begin). The schedule is not read: a
    migrated service that runs with exactly 512 MB and 30 s / 300 s is not stopped.
-   Lambda sets a VPC function that was not invoked for 14 days to `Inactive`. The preflight accepts `Active` only,
    so both modes stop as `FUNCTION_MISMATCH`: invoke the function once, wait until it is `Active` and run again.
-   Code mode: accepted and ignored (the live VPC and role of each function are kept); plan, calls and receipt are
    unchanged.
-   Without the block, the plan, the tool calls and the receipt are byte-identical to before (spec-locked by the
    pre-B47 snapshot digests).

## `lemon-lambda-deploy-dev`

```text
lemon-lambda-deploy-dev --config <dev-code-config> --artifact <pack-directory>
                        [--migration-receipt <verified-receipt>] [--apply] [--receipt-dir <dir>]
```

The `lemon-lambda-deploy` flow with extra guards: only the `dev` stage of a reviewed migration target (B24 registry,
`docs/v5/B24-migration-targets.md`) in `code` mode;
the config is copied to a private temp file first (later edits of the original cannot change the run);
`--migration-receipt` must be a completed, integrity-checked migration receipt whose snapshots still match;
`--apply` rejects placeholder accounts and `example`/`placeholder`/`changeme` values. Default is the offline plan.

## `lemon-lambda-migrate`

```text
lemon-lambda-migrate <plan|retain|remove|tag|apply|verify> --config <file>
                     [--execute] [--allow-sensitive-backup] [--confirm-stack <stack>]
```

Runs one phase of the canonical migration script of a pinned external checkout (`migrationRepo` in the config).
Config keys: `schemaVersion: 1`, `project`, `stage`, `stack` (must equal one reviewed target; B24), `migrationRepo`,
`migrationRevision` (must equal that target's pinned revision), `region`, `account`, `profile`, `endpoint`,
`artifactBucket`, optional `kmsDecryptKeyArn`, `kmsEncryptKeyArn`, `runtime` (`nodejs24.x`), `timeoutMs`.

Safety model:

-   **Offline plan by default**, for every phase: prints the command, the phase effect and the required flags.
-   **`--execute`** runs the phase. `plan --execute` also needs `--allow-sensitive-backup` (it stores an environment
    backup); `remove --execute` needs `--confirm-stack <stack>`. There is no all-phases option; phases must run in
    order (`plan → retain → remove → tag → apply → verify`).
-   **Pinned checkout.** The checkout must be at the pinned revision, with the canonical `origin`, no tracked changes,
    and its entry/import files byte-identical to the pinned Git blobs (no symlink redirection).
-   **Guarded run.** STS confirms the configured account first; the child runs with a scrubbed environment
    (no inherited AWS keys, `GIT_*`, `NODE_OPTIONS`); private state (0700/0600, owner tag, lock file) and snapshot
    hashes are checked before and after each phase. Each phase writes an integrity-checked receipt.
-   Exit `0` done, `1` failed, `2` invalid input / missing confirmation, `3` unknown outcome (manual review).
-   B47: `retain` / `tag` keep tables, queues, topics, log groups and the REST API only, so `remove` would delete a
    WebSocket API (`AWS::ApiGatewayV2::*`). Where the tool sees a live stack's resources (`inspect --execute`, the
    owner lookup of each retained resource), such a resource stops the command as `blocked` /
    `WEBSOCKET_UNSUPPORTED` before any record is written, until the deploy service retains them. The phases do not
    read the stack's resource list themselves; a WebSocket stack is outside the reviewed targets (B24).
-   B27: `lemon-lambda-migrate <inspect|reconcile|resolve>` is the read-only follow-up for an already migrated stack
    (inventory, offline comparison with the run baseline, local attestation of an unknown verify DIFF); the phases
    and their outputs above are unchanged. See `docs/v5/B27-migrate-inspect.md`.

## Org-specific defaults

lemon-core is a public package. Per-installation values (account, region, endpoint, profile, bucket, project, stage)
come only from the consumer's config file; no hostname, account number, ARN or token is in the tools. The
organisation's deploy-service contract and the reviewed migration targets are pinned in one block,
`ORG_DEFAULTS` in `bin/lib/org-defaults.mjs`:

| key                                                                        | value                                                                                     | used by                                  |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ---------------------------------------- |
| `deploy.serviceName`                                                       | `eureka-deploy`                                                                           | `deploy` help text                       |
| `deploy.reservedProjectPrefix`                                             | `eureka-deploy`                                                                           | a `project` may not start with it        |
| `deploy.toolNamespace`                                                     | `lemon.deploy`                                                                            | tool names `lemon.deploy.<tool>@1`       |
| `deploy.policyProfile`                                                     | `lemon-standard`                                                                          | `resolve-policy` profile; bootstrap plan |
| `deploy.abortReasonPrefix`                                                 | `lemon-lambda-deploy` (B24; was `templates-cli`)                                          | abort reason `<prefix>:<code>`           |
| `deploy.abortReasonPrefixes`                                               | `{ "lemon-templates-api": "templates-cli" }` (B24)                                        | per-project abort prefix, wins           |
| `deploy.docRef`                                                            | this document                                                                             | error / help references                  |
| `migration.targets`                                                        | reviewed registry (B24): `lemon-templates-api` dev, `lemon-hello-api` dev                 | migrate, deploy-dev                      |
| `migration.targets` (B28)                                                  | + `eureka-hello-api` dev (migrated 2026-11-01, `verify` all same)                         | migrate, deploy-dev                      |
| `migration.targets[].revision`                                             | pinned 40-hex commit                                                                      | `migrationRevision`, checkout HEAD       |
| `migration.targets[].receiptFile` / `ownerFile` / `lockFile` / `ownerTool` | templates: the B19 `templates-*` names; others: `migrate-*`, owner `lemon-lambda-migrate` | private run state                        |
| `migration.targets[].devConfigPrefix`                                      | templates: `templates-dev-config-`; others: `lemon-dev-config-`                           | temp copy of the dev config              |
| `migration.origin`                                                         | `lemoncloud-io/eureka-deploy-api`                                                         | checkout `origin`                        |
| `migration.entry` / `imports` / `runsDir`                                  | `scripts/migrate/migrate.mjs` / `scripts/agt/common.mjs` / `scripts/migrate/runs`         | checkout layout                          |

B24 replaced the single `migration.target` / `migration.revision` / state-name keys with `migration.targets`
(`docs/v5/B24-migration-targets.md`). The templates values are unchanged.

How to override: the per-installation values are the config file. The pins above are part of the reviewed safety
contract and are intentionally not overridable from a config file or a flag (a config that matches no entry of
`migration.targets`, or names another revision, is rejected). `validateRepository(config, { revision, origin })`
takes both as parameters for programmatic use (default: the matched entry's revision). Another target, revision or
deploy-service namespace is a lemon-core change (add a reviewed entry to `ORG_DEFAULTS` and release; see B24).

## Differences from the templates-api source

-   Root = `process.cwd()` (the source already resolved paths against the working directory).
-   "Run when main": `isMain(import.meta.url)` (`bin/lib/is-main.mjs`) compares against
    `realpathSync(process.argv[1])`, so the entries also run through the npm `node_modules/.bin/<name>` symlink. The
    source's `path.resolve(process.argv[1])` check printed nothing there.
-   `deploy-client` signs a plain request object with `@smithy/signature-v4` + a `node:crypto` SHA-256 (independent
    HMAC test unchanged); a missing optional peer fails with `MISSING_PEER` and the `npm i -D` hint.
-   Doc references in help / error text point to this document instead of templates-api `docs/lambda-*.md`.

## Tests

`bin/lib/*.spec.mjs` (vitest, `npm test`): the six templates-api `node:test` files ported case by case
(`pack` 12, `local-runner` 17, `deploy` 27, `dev-release` 9, `migrate-core` 18, `migrate-diagnostic` 12) plus
`bin-entries.spec.mjs` (`--help` per entry, the bin-symlink main check, forks from a copied
`node_modules/lemon-core/bin/lib`, optional peers, signing without extra deps, `ORG_DEFAULTS`). Offline: temp dirs
under `os.tmpdir()`, stubbed deploy client / child processes / local `credential_process` helpers, no Docker, no
`serverless`, no AWS. Test-only fixtures: `bin/fixtures/local/` and `bin/fixtures/deploy/` (placeholder example
config and a trimmed route list), `bin/lib/migrate-test-fixture.mjs`; none of them is shipped.
