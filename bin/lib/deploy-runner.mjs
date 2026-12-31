import { setTimeout as delay } from 'node:timers/promises';
import {
    DeployError,
    isObject,
    deploymentPlan,
    QUEUE_ATTRIBUTES,
    TABLE_SHAPE,
    LOG_RETENTION_DAYS,
    SCHEDULE,
    plannedFunctionNames,
    //* v5 B47: the component list / shapes / WebSocket switch of a config.
    componentsOf,
    functionShapesOf,
    hasWebsocket,
    //* v5 T47-12: the REST endpoint type used without a `restApi` block.
    REST_ENDPOINT_TYPE_DEFAULT,
    //* v5 VPC: the VPC a bootstrap applies (undefined in code mode).
    vpcOf,
} from './deploy-plan.mjs';
import { createReceipt } from './deploy-receipt.mjs';
import { sha256 } from './pack-zip.mjs';
import { ORG_DEFAULTS } from './org-defaults.mjs';
//* v5 B34 (D-2): tool error text is scrubbed with the guard's `scrub()` (accounts, ARNs, `arn%3A`, secret words).
import { scrub } from './migrate-guard.mjs';
//* v5 B34 r2 (S3): control characters are stripped before the path and account passes.
import { stripControl } from './common.mjs';

//* v5 B34 (D-1): the wait before each throttle retry of an idempotent tool — 2 s, 4 s, 8 s, 16 s (four retries at most).
export const THROTTLE_RETRY_DELAYS_MS = Object.freeze([2000, 4000, 8000, 16000]);
//* v5 B34 (D-2): the cap of a tool error message in the receipt step and the stderr line, in characters.
export const TOOL_ERROR_MESSAGE_MAX = 300;
//* v5 B34 r2 (N4): the POST tools this runner calls that read before they write on the server (or only read).
export const RETRYABLE_TOOLS = Object.freeze([
    `${ORG_DEFAULTS.deploy.toolNamespace}.resolve-names@1`,
    `${ORG_DEFAULTS.deploy.toolNamespace}.resolve-policy@1`,
    `${ORG_DEFAULTS.deploy.toolNamespace}.ensure-role@1`,
    'aws.dynamodb.ensure-table@1',
    'aws.sqs.ensure-queue@1',
    'aws.sns.ensure-topic@1',
    'aws.logs.ensure-log-group@1',
    'aws.lambda.ensure-function@1',
    'aws.lambda.ensure-event-source-mapping@1',
    'aws.events.ensure-schedule@1',
    'aws.apigateway.ensure-rest-api@1',
    'aws.apigateway.ensure-route@1',
    //* v5 B47: the WebSocket API and route tools read before they write too (the stage tool is not, like deploy-stage).
    'aws.apigatewayv2.ensure-websocket-api@1',
    'aws.apigatewayv2.ensure-websocket-route@1',
]);
//* v5 B34 (D-1): an idempotent tool is one of `RETRYABLE_TOOLS` (not begin, end, presign, subscribe, deploy-stage).
export const isRetryableTool = tool => RETRYABLE_TOOLS.includes(tool);
// v5 B34 r2 (N3): throttle words — `Too Many Requests` / `TooManyRequests…`, `Rate exceeded`, `throttled` / `Throttling…`.
const THROTTLE_RE = /too\s*many\s*requests|rate exceeded|\bthrottl(?:ed|ing)(?:exception)?\b/i;
// v5 B34 r2 (N3): a 429 given as a number or a (trimmed) string.
const is429 = v => v === 429 || (typeof v === 'string' && v.trim() === '429');
//* v5 B34 (D-1): true when a tool error object means control-plane throttling (message, code, or an HTTP 429 status).
export const isThrottleError = e => {
    if (!isObject(e)) return false;
    // a 429 status field under one of the usual names.
    if ([e.statusCode, e.httpStatusCode, e.status, e.http].some(is429)) return true;
    // a code `429` (number or string) or a throttle word in the code.
    if (is429(e.code) || (typeof e.code === 'string' && THROTTLE_RE.test(e.code))) return true;
    // a throttle word or an `HTTP 429` / `status 429` in the message.
    return (
        typeof e.message === 'string' &&
        (THROTTLE_RE.test(e.message) || /\b(?:HTTP|status)\s*:?\s*429\b/i.test(e.message))
    );
};
// v5 B34 r2 (S3): roots of local absolute paths that `scrub()` keeps.
const PATH_ROOTS = 'Users|home|private|tmp|var|opt|root|Volumes|mnt|usr|etc|srv|workspace|data';
// v5 B34 r2 (S3/N1): `file://`, `~/` and `~user/`, a root after anything but a letter or digit (`:` / `_` included),
// a Windows drive with `\` or `/`.
const LOCAL_PATH_RE = new RegExp(
    `file://\\S+|~[A-Za-z0-9_.-]*/\\S*|(?<![A-Za-z0-9])/(?:${PATH_ROOTS})/\\S*|\\b[A-Za-z]:[\\\\/]\\S*`,
    'g',
);
// v5 B34 r2 (N1): the same roots percent-encoded (`%2FUsers%2F…`), any case.
const ENCODED_PATH_RE = new RegExp(`%2F(?:${PATH_ROOTS})%2F\\S*`, 'gi');
//* v5 B34 (D-2): a tool error message as the receipt and stderr keep it — one line, 300 characters, nothing private.
export const toolErrorText = text => {
    // r2 (S3): control characters first, so `/Us\0ers` or an ANSI escape cannot split a path or a number.
    const plain = stripControl(`${text}`)
        // r2 (N1): any 12-digit run not inside a longer number (`user_123456789012`, `x123456789012y`).
        .replace(/(?<!\d)\d{12}(?!\d)/g, '<acct>')
        // r2 (N1): ARNs URL-encoded once or more (`arn%3A…`, `arn%253A…`).
        .replace(/arn%(?:25)*3Aaws\S*/gi, '<arn>')
        .replace(ENCODED_PATH_RE, '<path>')
        .replace(LOCAL_PATH_RE, '<path>');
    // then the guard's `scrub()` (ARNs, keys, tokens, URLs, secret words) on one line.
    return scrub(plain.replace(/\s+/g, ' ').trim(), TOOL_ERROR_MESSAGE_MAX);
};
//* v5 B34 (D-2): a tool error code kept only when it is still a short identifier after `scrub()` (else dropped).
const toolErrorCodeOf = code => {
    if (typeof code !== 'string' && !Number.isSafeInteger(code)) return undefined;
    // r2 (N1): a code holding 12 consecutive digits is dropped whole.
    if (/\d{12}/.test(`${code}`)) return undefined;
    const s = scrub(`${code}`.trim(), 64);
    return /^[A-Za-z0-9_.:-]{1,64}$/.test(s) ? s : undefined;
};
//* v5 B34 (D-2): the `errorMessage` / `toolErrorCode` fields of a tool error object (absent ones stay absent).
export const toolErrorFields = e => {
    if (!isObject(e)) return {};
    const message = typeof e.message === 'string' ? toolErrorText(e.message) : '';
    const code = toolErrorCodeOf(e.code);
    return { ...(message ? { errorMessage: message } : {}), ...(code ? { toolErrorCode: code } : {}) };
};
//* v5 B34 (D-2): copy the tool error fields of a thrown error onto its receipt step.
const stepToolError = (step, error) => {
    if (error?.errorMessage) step.errorMessage = error.errorMessage;
    if (error?.toolErrorCode) step.toolErrorCode = error.toolErrorCode;
};
//* v5 B34 r2 (N5): the default wait — ended by the run's abort signal, so it never keeps the process alive.
const abortableDelay = (ms, signal) =>
    delay(ms, undefined, signal ? { signal } : {}).catch(e => {
        // an aborted wait just ends; the caller's `check()` reports the interruption.
        if (e?.name !== 'AbortError') throw e;
    });

//* v5 B19: the deploy-service pins (tool namespace, policy profile, abort reason) come from `org-defaults.mjs`.
const DEPLOY = ORG_DEFAULTS.deploy;
//* v5 B24: abort reason prefix of a project — its legacy entry in `abortReasonPrefixes`, else the default.
export const abortReasonPrefix = project =>
    Object.hasOwn(DEPLOY.abortReasonPrefixes, project) ? DEPLOY.abortReasonPrefixes[project] : DEPLOY.abortReasonPrefix;

const fail = (code, message, unknown = false) => {
    throw new DeployError(code, message, { unknown });
};
const identifier = (v, what, re = /^[A-Za-z0-9_.:/-]{1,256}$/) => {
    if (typeof v !== 'string' || !re.test(v))
        fail('RESPONSE_INVALID', `Invalid ${what} in tool response; inspect server deployment state.`, true);
    return v;
};
function envelope(response, tool, polling = false) {
    const r = response?.result;
    if (
        !isObject(r) ||
        r.tool !== tool.split('@')[0] ||
        String(r.version) !== '1' ||
        typeof r.verified !== 'boolean' ||
        ![200, 202].includes(response.http)
    )
        fail('RESPONSE_UNKNOWN', 'Tool returned an unrecognized response; mutation outcome is unknown.', true);
    if (r.status === 'failed' && response.http === 200 && r.verified === false) {
        const error = new DeployError(
            polling ? 'POLL_UNKNOWN' : 'TOOL_FAILED',
            polling
                ? 'Status lookup failed; asynchronous operation may still be running.'
                : 'Tool failed or verification failed; see the server deployment record.',
            { unknown: polling },
        );
        //* v5 B34 (D-2): the tool's own error code / message ride on the error, scrubbed (receipt step, stderr line).
        Object.assign(error, toolErrorFields(r.error));
        //* v5 B34 (D-1): throttling is read from the raw tool error, before scrubbing.
        if (isThrottleError(r.error)) error.throttled = true;
        throw error;
    }
    if (r.status === 'succeeded' && response.http === 200 && r.verified === true && isObject(r.output)) return r;
    if (r.status === 'accepted' && response.http === 202 && r.verified === false && isObject(r.output)) return r;
    fail('RESPONSE_UNKNOWN', 'Tool returned inconsistent status/verification; mutation outcome is unknown.', true);
}
function safeOutput(tool, out, c) {
    const rules = {
        functionArn: new RegExp(`^arn:aws:lambda:${c.region}:${c.account}:function:[A-Za-z0-9_-]{1,64}$`),
        functionName: /^[A-Za-z0-9_-]{1,64}$/,
        logGroupName: /^\/aws\/lambda\/[A-Za-z0-9_-]{1,64}$/,
        roleArn: new RegExp(`^arn:aws:iam::${c.account}:role/[A-Za-z0-9_+=,.@/-]+$`),
        streamArn: new RegExp(
            `^arn:aws:dynamodb:${c.region}:${c.account}:table/[A-Za-z0-9_.-]+/stream/[A-Za-z0-9_.:-]+$`,
        ),
        tableArn: new RegExp(`^arn:aws:dynamodb:${c.region}:${c.account}:table/[A-Za-z0-9_.-]+$`),
        queueArn: new RegExp(`^arn:aws:sqs:${c.region}:${c.account}:[A-Za-z0-9_-]+$`),
        queueUrl: new RegExp(`^https://sqs[.]${c.region}[.]amazonaws[.]com/${c.account}/[A-Za-z0-9_-]+$`),
        topicArn: new RegExp(`^arn:aws:sns:${c.region}:${c.account}:[A-Za-z0-9_-]+$`),
        restApiId: /^[a-z0-9]{1,32}$/,
        deployId: /^[A-Za-z0-9_-]{1,200}$/,
        uuid: /^[A-Za-z0-9_-]{1,100}$/,
        manifestVersionId: /^[A-Za-z0-9_.+=/-]{1,400}$/,
        tableName: /^[A-Za-z0-9_.-]{1,128}$/,
        short: /^[a-z0-9-]{1,128}$/,
        roleName: /^[A-Za-z0-9_-]{1,128}$/,
        queueName: /^[A-Za-z0-9_-]{1,128}$/,
        topicName: /^[A-Za-z0-9_-]{1,128}$/,
        ruleName: /^[A-Za-z0-9_-]{1,128}$/,
        restApiName: /^[A-Za-z0-9_-]{1,128}$/,
    };
    //* v5 B47: the WebSocket output fields are kept only for a `websocket` config (other receipts stay byte-identical).
    if (hasWebsocket(c))
        Object.assign(rules, {
            websocketApiName: /^[A-Za-z0-9_-]{1,128}$/,
            apiId: /^[a-z0-9]{1,32}$/,
            apiEndpoint: new RegExp(`^wss://[a-z0-9]{1,32}[.]execute-api[.]${c.region}[.]amazonaws[.]com$`),
            routeId: /^[a-z0-9]{1,32}$/,
            routeKey: /^(?:\$(?:connect|disconnect|default)|[A-Za-z0-9_.:-]{1,128})$/,
            integrationId: /^[a-z0-9]{1,32}$/,
            deploymentId: /^[a-z0-9]{1,32}$/,
            stageName: /^[A-Za-z0-9_-]{1,128}$/,
            wssUrl: new RegExp(
                `^wss://[a-z0-9]{1,32}[.]execute-api[.]${c.region}[.]amazonaws[.]com/[A-Za-z0-9_-]{1,128}$`,
            ),
            handshake: /^(?:open|error|timeout)$/,
        });
    if (tool === 'aws.s3.presign-put@1') return {};
    const result = {};
    for (const [key, re] of Object.entries(rules))
        if (typeof out[key] === 'string' && re.test(out[key])) result[key] = out[key];
    if (Number.isSafeInteger(out.revision) && out.revision >= 0) result.revision = out.revision;
    return result;
}
function assertNames(value, c, standard = false) {
    if (value.project !== c.project || value.stage !== c.stage)
        fail('TARGET_MISMATCH', 'Resolved project/stage differs from config.');
    for (const k of standard
        ? ['short', 'functionName', 'roleName', 'tableName', 'queueName', 'topicName', 'ruleName', 'restApiName']
        : ['functionName'])
        identifier(value[k], k, /^[A-Za-z0-9_-]{1,128}$/);
    if (value.functionName.length > 64 || value.logGroupName !== `/aws/lambda/${value.functionName}`)
        fail('TARGET_MISMATCH', 'Invalid resolved Lambda name/log group.');
    return value;
}
export function assertPolicy(statements, c) {
    if (!Array.isArray(statements) || !statements.length)
        fail('TARGET_MISMATCH', 'Missing execution policy statements.');
    const scoped = new Set();
    for (const statement of statements) {
        if (!isObject(statement) || statement.Effect !== 'Allow')
            fail('TARGET_MISMATCH', 'Unsupported execution policy statement.');
        const resources = Array.isArray(statement.Resource) ? statement.Resource : [statement.Resource];
        for (const r of resources) {
            if (r === '*') continue;
            if (typeof r !== 'string') fail('TARGET_MISMATCH', 'Malformed execution policy resource.');
            const m = /^arn:aws:([^:]+):([^:]*):([^:]*):(.+)$/.exec(r);
            if (!m || (m[2] && m[2] !== c.region) || (m[3] && m[3] !== c.account))
                fail('TARGET_MISMATCH', 'Policy account/region differs from config; no round opened.');
            if (m[2] === c.region && m[3] === c.account) scoped.add(m[1]);
        }
    }
    if (!scoped.has('logs') || !scoped.has('sns'))
        fail('TARGET_MISMATCH', 'Policy lacks account/region evidence from own logs and SNS resources.');
}
//* v5 B47: the Sid / action of the statement `resolve-policy` adds for `websocketApiId`.
export const WEBSOCKET_POLICY_SID = 'OwnWebsocketConnections';
export const WEBSOCKET_POLICY_ACTION = 'execute-api:ManageConnections';
//* v5 B47: the role statements with `websocketApiId` = the first policy's statements + one exact
//  `OwnWebsocketConnections` (ManageConnections on this API's `@connections` in the configured stage), nothing else.
export function assertWebsocketPolicy(statements, base, c, apiId) {
    assertPolicy(statements, c);
    const resource = `arn:aws:execute-api:${c.region}:${c.account}:${apiId}/${c.stage}/*/@connections/*`;
    const extra = statements.filter(s => s.Sid === WEBSOCKET_POLICY_SID);
    const actions = extra.length === 1 ? [extra[0].Action].flat() : [];
    if (
        extra.length !== 1 ||
        actions.length !== 1 ||
        actions[0] !== WEBSOCKET_POLICY_ACTION ||
        [extra[0].Resource].flat().length !== 1 ||
        [extra[0].Resource].flat()[0] !== resource
    )
        fail('TARGET_MISMATCH', 'WebSocket connection statement differs from the configured API/stage.', true);
    // the other statements must be exactly the pre-begin policy (the extra input changes nothing else).
    if (JSON.stringify(statements.filter(s => s !== extra[0])) !== JSON.stringify(base))
        fail('TARGET_MISMATCH', 'WebSocket policy changed statements other than the connection statement.', true);
}
//* v5 VPC: the Sid of the statement `resolve-policy` adds for `vpcNetworkInterfaces`.
export const VPC_POLICY_SID = 'VpcNetworkInterfaces';
//* v5 VPC: a deploy service without VPC support returns no such statement (stop before begin).
export function assertVpcPolicy(statements) {
    if (statements.filter(s => s.Sid === VPC_POLICY_SID).length !== 1)
        fail(
            'POLICY_MISSING',
            'resolve-policy returned no VpcNetworkInterfaces statement; the deploy service lacks VPC support.',
        );
}
//* v5 VPC: the function runs in exactly the configured subnets and security groups, in any order.
const sameVpc = (found, vpc) => {
    const text = v => JSON.stringify([[...(v?.subnetIds ?? [])].sort(), [...(v?.securityGroupIds ?? [])].sort()]);
    return text(found?.vpc) === text(vpc);
};
//* v5 VPC: a live function must already run in the configured VPC, in any order (the deploy service refuses a
//  switch only after the role is written, so stop before begin).
export function assertVpcMatch(found, vpc) {
    if (!sameVpc(found, vpc))
        fail('VPC_MISMATCH', 'Existing function runs in another VPC, or outside one; the VPC is not switched.');
}
//* v5 VPC: bootstrap sets the fixed memory size and timeout on a live function. One that runs with other values is
//  a migrated service (deployed in code mode): stop before begin, as the role step no longer refuses the run.
export function assertFunctionShape(found, shape) {
    if (found.memorySize !== shape.memorySize || found.timeout !== shape.timeout)
        fail(
            'FUNCTION_MISMATCH',
            'Existing function has another memory size or timeout than bootstrap sets; deploy a migrated service in code mode.',
        );
}
function assertFunction(found, name, deployment) {
    const c = deployment.config;
    if (!found) {
        //* v5 B47: a `websocket` config needs its `socket` function too (the two-function message is unchanged).
        if (c.mode === 'code')
            fail(
                'FUNCTION_MISSING',
                hasWebsocket(c)
                    ? 'Code mode requires all three existing managed functions (lambda, backend, socket).'
                    : 'Code mode requires both existing managed functions.',
            );
        return;
    }
    if (
        found.functionArn !== `arn:aws:lambda:${c.region}:${c.account}:function:${name}` ||
        found.functionName !== name ||
        found.runtime !== 'nodejs24.x' ||
        found.architectures?.length !== 1 ||
        found.architectures[0] !== 'x86_64' ||
        found.handler !== deployment.artifact.handler ||
        found.tags?.['deploy-managed'] !== 'true' ||
        found.state !== 'Active' ||
        found.lastUpdateStatus !== 'Successful'
    )
        fail(
            'FUNCTION_MISMATCH',
            'Existing function must be managed, Active/Successful, Node 24, x86_64 with the packaged handler in the configured account/region.',
        );
    if (
        typeof found.role !== 'string' ||
        !new RegExp(`^arn:aws:iam::${c.account}:role/[A-Za-z0-9_+=,.@/-]+$`).test(found.role)
    )
        fail('FUNCTION_MISMATCH', 'Existing function has an invalid execution role.');
}
function uploadSpec(output, c, a) {
    const key = `${c.keyPrefix}/${a.sha256}.zip`;
    if (
        output.bucket !== c.artifactBucket ||
        output.key !== key ||
        output.sha256 !== a.sha256 ||
        output.method !== 'PUT' ||
        typeof output.stored !== 'boolean'
    )
        fail('UPLOAD_RESPONSE_INVALID', 'Upload identity does not match the validated ZIP.', true);
    if (output.stored) return;
    let url;
    try {
        url = new URL(output.uploadUrl);
    } catch {
        fail('UPLOAD_RESPONSE_INVALID', 'Invalid upload URL.', true);
    }
    if (
        url.protocol !== 'https:' ||
        url.username ||
        url.password ||
        url.port ||
        url.hash ||
        url.hostname !== `${c.artifactBucket}.s3.${c.region}.amazonaws.com` ||
        url.pathname !== `/${key.split('/').map(encodeURIComponent).join('/')}`
    )
        fail('UPLOAD_RESPONSE_INVALID', 'Upload URL is outside the exact artifact location.', true);
    const h = output.headers;
    if (
        !isObject(h) ||
        Object.entries(h).some(
            ([k, v]) =>
                !/^[A-Za-z0-9-]+$/.test(k) ||
                typeof v !== 'string' ||
                /[\r\n]/.test(v) ||
                ['authorization', 'proxy-authorization', 'host', 'cookie', 'connection', 'transfer-encoding'].includes(
                    k.toLowerCase(),
                ),
        )
    )
        fail('UPLOAD_RESPONSE_INVALID', 'Invalid required upload headers.', true);
    const normalized = Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));
    if (
        Object.keys(normalized).length !== Object.keys(h).length ||
        normalized['content-type'] !== 'application/zip' ||
        normalized['content-length'] !== String(a.bytes.length) ||
        normalized['if-none-match'] !== '*' ||
        normalized['x-amz-checksum-sha256'] !== Buffer.from(a.sha256, 'hex').toString('base64')
    )
        fail('UPLOAD_RESPONSE_INVALID', 'Upload headers do not bind the exact ZIP/checksum.', true);
}

/** Clients are injected for tests; only the CLI's explicit --apply builds live clients. */
export async function runDeployment(
    deployment,
    {
        client,
        receiptDirectory = '.artifacts/deploy',
        signal,
        now = Date.now,
        //* v5 B34 r2 (N5): `signal` is read here, so an abort ends the default wait.
        sleep = ms => abortableDelay(ms, signal),
        receiptFactory = createReceipt,
    } = {},
) {
    const c = deployment.config,
        a = deployment.artifact;
    const receipt = await receiptFactory(receiptDirectory, deploymentPlan(deployment));
    const state = receipt.state;
    const started = now();
    let deadline = started + 20 * 60 * 1000;
    let deployId;
    let closing = false;
    const check = () => {
        if (signal?.aborted) fail('INTERRUPTED', 'Deployment interrupted; inspect the receipt before recovery.', true);
        if (now() >= deadline)
            fail('DEADLINE_UNKNOWN', 'Deployment deadline reached; inspect the receipt before recovery.', true);
    };
    const bounded = async operation => {
        check();
        const controller = new AbortController();
        const ms = Math.min(c.requestTimeoutMs, deadline - now());
        let timer;
        const signalAbort = () => controller.abort();
        signal?.addEventListener('abort', signalAbort, { once: true });
        try {
            return await Promise.race([
                operation(controller.signal),
                new Promise((_, reject) => {
                    timer = setTimeout(() => {
                        controller.abort();
                        reject(
                            new DeployError('REQUEST_UNKNOWN', 'Request deadline reached; outcome is unknown.', {
                                unknown: true,
                            }),
                        );
                    }, ms);
                }),
                ...(signal
                    ? [
                          new Promise((_, reject) =>
                              controller.signal.addEventListener(
                                  'abort',
                                  () =>
                                      reject(
                                          new DeployError('INTERRUPTED', 'Request interrupted; outcome is unknown.', {
                                              unknown: true,
                                          }),
                                      ),
                                  { once: true },
                              ),
                          ),
                      ]
                    : []),
            ]);
        } finally {
            clearTimeout(timer);
            signal?.removeEventListener('abort', signalAbort);
        }
    };
    //* v5 B34 (D-1): `reuse` is the step of a throttle retry — same index and start, `attempts` / `retried` added.
    const record = async (name, tool, method, operation, reuse) => {
        check();
        const step = reuse ?? {
            index: state.steps.length + 1,
            name,
            tool,
            method,
            status: 'in-flight',
            startedAt: new Date(now()).toISOString(),
        };
        if (reuse) {
            // the previous attempt's outcome moves to `previous*` (r2 S2); durationMs spans every attempt and wait.
            step.status = 'in-flight';
            step.previousErrorCode = step.errorCode;
            if (step.errorMessage) step.previousErrorMessage = step.errorMessage;
            else delete step.previousErrorMessage;
            for (const k of ['durationMs', 'errorCode', 'errorMessage', 'toolErrorCode', 'nextAttemptAt'])
                delete step[k];
            step.attempts = (step.attempts ?? 1) + 1;
            step.retried = 'throttle';
        } else {
            if (deployId) step.deployId = deployId;
            state.steps.push(step);
        }
        state.status = 'running';
        await receipt.save();
        const t0 = reuse ? Date.parse(reuse.startedAt) : now();
        try {
            const result = await bounded(operation);
            step.durationMs = Math.max(0, now() - t0);
            step.status = 'received';
            return { result, step };
        } catch (error) {
            step.durationMs = Math.max(0, now() - t0);
            step.status = error instanceof DeployError && !error.unknown ? 'failed' : 'unknown';
            step.errorCode = error instanceof DeployError ? error.code : 'UNEXPECTED_UNKNOWN';
            await receipt.save();
            throw error;
        }
    };
    //* v5 B34 (D-1): a backoff wait that ends early when the run is aborted (`check()` then reports it).
    const pause = async ms => {
        if (!signal) return sleep(ms);
        let wake;
        const aborted = new Promise(resolve => {
            wake = resolve;
            signal.addEventListener('abort', resolve, { once: true });
        });
        try {
            if (!signal.aborted) await Promise.race([sleep(ms), aborted]);
        } finally {
            signal.removeEventListener('abort', wake);
        }
    };
    //* v5 B34 (D-1): the wait before retrying a throttled idempotent POST, or undefined (no retry: fail as before).
    const throttleWait = (method, tool, error, attempts) => {
        const wait = THROTTLE_RETRY_DELAYS_MS[attempts - 1];
        if (method !== 'POST' || error.unknown || !error.throttled || !isRetryableTool(tool) || wait === undefined)
            return undefined;
        // the wait plus one full request must end inside the round deadline / lease (a known failure is kept known).
        return now() + wait + c.requestTimeoutMs <= deadline ? wait : undefined;
    };
    //* v5 B34 r2 (N2/S1): a planned retry that will not run leaves no `nextAttemptAt` (nor `retried` before a retry).
    const dropPlannedRetry = async step => {
        delete step.nextAttemptAt;
        if (!step.attempts) delete step.retried;
        await receipt.save();
    };
    const call = async (name, tool, input, { method = 'POST', resource } = {}) => {
        let polled = 0;
        //* v5 B34 (D-1): POST attempts of this step, and the step a throttle retry reuses.
        let attempts = 0,
            retryStep;
        for (;;) {
            const got = await record(
                name,
                tool,
                method,
                s =>
                    client.request({
                        tool,
                        method,
                        input: method === 'POST' ? input : undefined,
                        deployId,
                        resource,
                        signal: s,
                    }),
                retryStep,
            );
            retryStep = undefined;
            if (method === 'POST') attempts++;
            let r;
            try {
                r = envelope(got.result, tool, method === 'GET');
            } catch (error) {
                got.step.status = error.unknown ? 'unknown' : 'failed';
                got.step.errorCode = error.code;
                stepToolError(got.step, error);
                await receipt.save();
                //* v5 B34 (D-1): a throttled idempotent tool is called again with the same input after the backoff.
                const wait = throttleWait(method, tool, error, attempts);
                if (wait === undefined) throw error;
                // r2 (N2): the wait is readable in the receipt (a kill mid-wait shows the planned next attempt).
                got.step.retried = 'throttle';
                got.step.nextAttemptAt = new Date(now() + wait).toISOString();
                await receipt.save();
                await pause(wait);
                // r2 (S1): an abort stays INTERRUPTED; a request that no longer fits keeps the known failure.
                if (signal?.aborted || now() + c.requestTimeoutMs > deadline) {
                    await dropPlannedRetry(got.step);
                    if (signal?.aborted) check();
                    throw error;
                }
                retryStep = got.step;
                continue;
            }
            got.step.status = r.status;
            got.step.verified = r.verified;
            got.step.output = safeOutput(tool, r.output, c);
            if (r.status === 'succeeded') {
                if (tool === `${DEPLOY.toolNamespace}.begin@1`) {
                    deployId = identifier(r.output.deployId, 'deployId', /^[A-Za-z0-9_-]{1,200}$/);
                    state.deployId = deployId;
                    got.step.deployId = deployId;
                }
                await receipt.save();
                return r.output;
            }
            resource = identifier(r.output.uuid ?? r.output.resource, 'poll resource');
            got.step.resource = resource;
            await receipt.save();
            if (++polled > c.maxPolls)
                fail('POLL_LIMIT_UNKNOWN', 'Asynchronous operation did not settle within the poll budget.', true);
            await sleep(c.pollIntervalMs);
            check();
            method = 'GET';
        }
    };
    //* v5 VPC: wait until the function a cut request created is `Active` in the configured VPC (5 minutes at most).
    const settleVpcFunction = async (name, functionName, vpc) => {
        const step = {
            index: state.steps.length + 1,
            name: `${name}-wait`,
            tool: 'lambda:GetFunctionConfiguration/ListTags',
            method: 'READ',
            status: 'in-flight',
            startedAt: new Date(now()).toISOString(),
            deployId,
            polls: 0,
        };
        state.steps.push(step);
        await receipt.save();
        const until = now() + 5 * 60 * 1000;
        // the cut request can still run in the deploy service (30 s at most): no second request before it has ended.
        const ended = now() + 30 * 1000;
        let found;
        for (;;) {
            await pause(c.pollIntervalMs);
            // one more read and the request sent again must start inside the wait and the round deadline.
            if (signal?.aborted || now() + c.requestTimeoutMs > Math.min(until, deadline)) break;
            // a read that fails is asked again; only an answer other than `Pending` ends the wait.
            found = await bounded(s => client.readFunction(functionName, { signal: s })).catch(() => ({
                state: 'Pending',
            }));
            step.polls++;
            if (found?.state !== 'Pending' && !(found?.state === 'Active' && now() < ended)) break;
        }
        const settled = found?.state === 'Active' && sameVpc(found, vpc);
        step.status = settled ? 'succeeded' : 'unknown';
        step.functionState = found?.state ?? null;
        step.durationMs = Math.max(0, now() - Date.parse(step.startedAt));
        await receipt.save();
        return settled;
    };
    //* v5 VPC: the first function of a new subnet / security-group pair outlives one request (the deploy service
    //  answers within 30 s); wait for the function, then send the same input once more. Only for a function this
    //  run creates: a live one may still be taking the update of the cut request.
    const createVpcFunction = async (name, input) => {
        try {
            return await call(name, 'aws.lambda.ensure-function@1', input);
        } catch (error) {
            if (!['RESPONSE_UNKNOWN', 'REQUEST_UNKNOWN', 'TRANSPORT_UNKNOWN'].includes(error.code)) throw error;
            state.steps.at(-1).retried = 'vpc-pending';
            if (!(await settleVpcFunction(name, input.functionName, input.vpc))) throw error;
            return call(name, 'aws.lambda.ensure-function@1', input);
        }
    };
    const checkOwnArn = (arn, service, resourcePrefix = '') => {
        identifier(arn, `${service} ARN`);
        if (
            service === 'dynamodb'
                ? !arn.startsWith(`arn:aws:${service}:${c.region}:${c.account}:${resourcePrefix}`)
                : arn !== `arn:aws:${service}:${c.region}:${c.account}:${resourcePrefix}`
        )
            fail('TARGET_MISMATCH', 'Resource ARN differs from configured account/region.', true);
        return arn;
    };
    try {
        if (sha256(a.bytes) !== a.sha256) fail('ARTIFACT_CHANGED', 'In-memory ZIP no longer matches validated SHA.');
        const base = { project: c.project, stage: c.stage };
        const names = assertNames(await call('names', `${DEPLOY.toolNamespace}.resolve-names@1`, base), c, true);
        const fn = assertNames(
            await call('lambda-name', `${DEPLOY.toolNamespace}.resolve-names@1`, { ...base, convention: 'sls' }),
            c,
        );
        const backend = assertNames(
            await call('backend-name', `${DEPLOY.toolNamespace}.resolve-names@1`, {
                ...base,
                convention: 'sls',
                component: 'backend',
            }),
            c,
        );
        if (fn.functionName === backend.functionName)
            fail('TARGET_MISMATCH', 'Backend and API must resolve to different functions.');
        //* v5 B47: the third function `socket` of a `websocket` config, resolved by the same sls rule.
        const socket = hasWebsocket(c)
            ? assertNames(
                  await call('socket-name', `${DEPLOY.toolNamespace}.resolve-names@1`, {
                      ...base,
                      convention: 'sls',
                      component: 'socket',
                  }),
                  c,
              )
            : undefined;
        //* v5 B47: the functions of this config in `componentsOf` order (lambda, backend[, socket]).
        const targets = socket ? [fn, backend, socket] : [fn, backend];
        const components = componentsOf(c);
        //* v5 B24: the resolved names must be the planned targets of this config, not any other function.
        const planned = plannedFunctionNames(c);
        if (fn.functionName !== planned.lambda || backend.functionName !== planned.backend)
            fail('TARGET_MISMATCH', 'Resolved function names differ from the planned targets.');
        if (socket && socket.functionName !== planned.socket)
            fail('TARGET_MISMATCH', 'Resolved function names differ from the planned targets.');
        //* v5 B47: a bootstrap WebSocket API needs the deploy service's `websocketApiName` (older servers lack it).
        if (
            c.mode === 'bootstrap' &&
            hasWebsocket(c) &&
            (typeof names.websocketApiName !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(names.websocketApiName))
        )
            fail(
                'NAMES_MISSING',
                'resolve-names returned no websocketApiName; the deploy service lacks the WebSocket tools.',
            );
        //* v5 VPC: a bootstrap `vpc` asks for the network-interface statement (older servers lack it).
        const vpc = vpcOf(c);
        const policy = await call('policy', `${DEPLOY.toolNamespace}.resolve-policy@1`, {
            ...base,
            profile: DEPLOY.policyProfile,
            ...c.policy,
            ...(vpc ? { vpcNetworkInterfaces: true } : {}),
        });
        assertPolicy(policy.statements, c);
        if (vpc) assertVpcPolicy(policy.statements);
        const existing = [];
        for (const [i, f] of targets.entries()) {
            const got = await record('function-preflight', 'lambda:GetFunctionConfiguration/ListTags', 'READ', s =>
                client.readFunction(f.functionName, { signal: s }),
            );
            assertFunction(got.result, f.functionName, deployment);
            if (vpc && got.result) {
                assertVpcMatch(got.result, vpc);
                assertFunctionShape(got.result, functionShapesOf(c)[i]);
            }
            existing.push(got.result);
            got.step.status = 'succeeded';
            got.step.exists = Boolean(got.result);
            await receipt.save();
        }
        const begun = await call('begin', `${DEPLOY.toolNamespace}.begin@1`, {
            ...base,
            artifact: { sha256: a.sha256, bytes: a.bytes.length },
            ttlSeconds: 1800,
        });
        deployId = identifier(begun.deployId, 'deployId', /^[A-Za-z0-9_-]{1,200}$/);
        state.deployId = deployId;
        if (!Number.isFinite(Date.parse(begun.expiresAt)) || Date.parse(begun.expiresAt) <= now() + 60000)
            fail('LEASE_UNKNOWN', 'Server returned an unusable lease deadline.', true);
        deadline = Math.min(deadline, Date.parse(begun.expiresAt) - 60000);
        state.leaseExpiresAt = new Date(Date.parse(begun.expiresAt)).toISOString();
        await receipt.save();
        if (begun.takeover !== false)
            fail('TAKEOVER_UNKNOWN', 'An unfinished previous round needs reconciliation before deployment.', true);
        const key = `${c.keyPrefix}/${a.sha256}.zip`;
        const presignInput = {
            bucket: c.artifactBucket,
            key,
            sha256: a.sha256,
            contentLength: a.bytes.length,
            contentType: 'application/zip',
        };
        let upload = await call('presign', 'aws.s3.presign-put@1', presignInput);
        uploadSpec(upload, c, a);
        if (!upload.stored) {
            const put = await record('upload', 's3:PutObject', 'PUT', s =>
                client.put({ url: upload.uploadUrl, headers: upload.headers, bytes: a.bytes, signal: s }),
            );
            put.step.httpStatus = put.result;
            if (put.result === 412) {
                put.step.status = 'conflict';
                await receipt.save();
                upload = await call('presign-recheck', 'aws.s3.presign-put@1', presignInput);
                uploadSpec(upload, c, a);
                if (!upload.stored)
                    fail(
                        'UPLOAD_UNKNOWN',
                        'Conditional upload conflict was not verified as the same stored ZIP.',
                        true,
                    );
            } else if (![200, 201, 204].includes(put.result)) {
                put.step.status = 'unknown';
                await receipt.save();
                fail('UPLOAD_UNKNOWN', 'Upload did not confirm storage; inspect the receipt.', true);
            } else {
                put.step.status = 'succeeded';
                await receipt.save();
            }
        }
        const code = { s3: { bucket: c.artifactBucket, key, sha256: a.sha256 } };
        const verifyPayload = {
            resource: '/',
            path: '/',
            httpMethod: 'GET',
            headers: {},
            pathParameters: null,
            queryStringParameters: null,
            requestContext: {
                stage: c.stage,
                domainName: 'localhost',
                requestId: 'deploy-verify',
                accountId: c.account,
                identity: { sourceIp: '127.0.0.1', userAgent: 'deploy-verify' },
            },
            body: null,
            isBase64Encoded: false,
        };
        const verify = { verifyPayload, ...(c.expect === undefined ? {} : { expect: c.expect }) };
        const functions = [];
        if (c.mode === 'code') {
            //* v5 B47: every configured function (`socket-code` third with `websocket`).
            for (const [i, f] of targets.entries()) {
                const out = await call(`${components[i]}-code`, 'aws.lambda.ensure-function@1', {
                    project: c.project,
                    ...(i ? { component: components[i] } : {}),
                    functionName: f.functionName,
                    code,
                    role: existing[i].role,
                    ...verify,
                });
                checkOwnArn(out.functionArn, 'lambda', `function:${f.functionName}`);
                functions.push(out);
            }
        } else {
            const tags = { 'deploy-project': names.short };
            //* v5 B47: the WebSocket API first, then the policy with its `websocketApiId`, so the role converges once.
            let statements = policy.statements;
            let websocketApi;
            if (hasWebsocket(c)) {
                websocketApi = await call('websocket-api', 'aws.apigatewayv2.ensure-websocket-api@1', {
                    project: c.project,
                    apiName: names.websocketApiName,
                    routeSelectionExpression: c.websocket.routeSelectionExpression,
                    tags,
                });
                // the id rule of resolve-policy's `websocketApiId`, and the endpoint of that id in this region.
                identifier(websocketApi.apiId, 'WebSocket API id', /^[a-z0-9]{6,16}$/);
                if (websocketApi.apiEndpoint !== `wss://${websocketApi.apiId}.execute-api.${c.region}.amazonaws.com`)
                    fail('TARGET_MISMATCH', 'WebSocket API endpoint differs from the configured region.', true);
                const wsPolicy = await call('websocket-policy', `${DEPLOY.toolNamespace}.resolve-policy@1`, {
                    ...base,
                    profile: DEPLOY.policyProfile,
                    ...c.policy,
                    //* v5 VPC: the same input as the first policy, so only the connection statement differs.
                    ...(vpc ? { vpcNetworkInterfaces: true } : {}),
                    websocketApiId: websocketApi.apiId,
                });
                assertWebsocketPolicy(wsPolicy.statements, policy.statements, c, websocketApi.apiId);
                statements = wsPolicy.statements;
            }
            const role = await call('role', `${DEPLOY.toolNamespace}.ensure-role@1`, {
                ...base,
                statements,
            });
            if (role.roleArn !== `arn:aws:iam::${c.account}:role/${names.roleName}`)
                fail('TARGET_MISMATCH', 'Role ARN differs from resolved role/account.', true);
            const table = await call('table', 'aws.dynamodb.ensure-table@1', {
                project: c.project,
                tableName: names.tableName,
                ...TABLE_SHAPE,
                deletionProtection: c.deletionProtection,
                tags,
            });
            if (table.tableName !== names.tableName)
                fail('TARGET_MISMATCH', 'Table name differs from resolved name.', true);
            checkOwnArn(table.streamArn, 'dynamodb', `table/${names.tableName}/stream/`);
            const queue = await call('queue', 'aws.sqs.ensure-queue@1', {
                project: c.project,
                queueName: names.queueName,
                attributes: QUEUE_ATTRIBUTES,
                tags,
            });
            checkOwnArn(queue.queueArn, 'sqs', names.queueName);
            if (queue.queueUrl !== `https://sqs.${c.region}.amazonaws.com/${c.account}/${names.queueName}`)
                fail('TARGET_MISMATCH', 'Queue URL differs from resolved target.', true);
            const topic = await call('topic', 'aws.sns.ensure-topic@1', { project: c.project, name: names.topicName });
            checkOwnArn(topic.topicArn, 'sns', names.topicName);
            //* v5 B47: one log group per configured function (`socket-log` third).
            for (const [i, f] of targets.entries())
                await call(`${components[i]}-log`, 'aws.logs.ensure-log-group@1', {
                    project: c.project,
                    ...(i ? { component: components[i] } : {}),
                    logGroupName: f.logGroupName,
                    retentionInDays: LOG_RETENTION_DAYS,
                });
            const environment = {
                ...deployment.environment,
                STAGE: c.stage,
                DEFAULT_REGION: c.region,
                MY_DYNAMO_TABLE: table.tableName,
                MY_SQS_ENDPOINT: queue.queueUrl,
                MY_SNS_ENDPOINT: topic.topicArn,
            };
            //* v5 B47: every configured function (`socket-function` third, 512 MB / 300 s).
            const shapes = functionShapesOf(c);
            for (const [i, f] of targets.entries()) {
                const name = `${components[i]}-function`;
                const input = {
                    project: c.project,
                    ...(i ? { component: components[i] } : {}),
                    functionName: f.functionName,
                    code,
                    role: role.roleArn,
                    handler: a.handler,
                    runtime: 'nodejs24.x',
                    ...shapes[i],
                    //* v5 VPC: every function of the service runs in the configured VPC.
                    ...(vpc ? { vpc } : {}),
                    environment,
                    environmentMode: 'merge',
                    ...verify,
                };
                const out =
                    vpc && !existing[i]
                        ? await createVpcFunction(name, input)
                        : await call(name, 'aws.lambda.ensure-function@1', input);
                checkOwnArn(out.functionArn, 'lambda', `function:${f.functionName}`);
                functions.push(out);
            }
            const [lambdaOut, backendOut, socketOut] = functions;
            await call('sns-subscription', 'aws.sns.subscribe@1', {
                topicArn: topic.topicArn,
                functionArn: backendOut.functionArn,
            });
            await call('stream-mapping', 'aws.lambda.ensure-event-source-mapping@1', {
                functionArn: backendOut.functionArn,
                eventSourceArn: table.streamArn,
                batchSize: 1,
                startingPosition: 'LATEST',
                enabled: true,
                tags,
            });
            await call('queue-mapping', 'aws.lambda.ensure-event-source-mapping@1', {
                functionArn: backendOut.functionArn,
                eventSourceArn: queue.queueArn,
                batchSize: 1,
                enabled: true,
                tags,
            });
            await call('schedule', 'aws.events.ensure-schedule@1', {
                project: c.project,
                ruleName: names.ruleName,
                ...SCHEDULE,
                functionArn: lambdaOut.functionArn,
                input: JSON.stringify({ cron: { name: '1MIN', stage: c.stage } }),
                tags: { ...tags, 'deploy-managed': 'true', 'deploy-tool': 'aws.events.ensure-schedule@1' },
            });
            const api = await call('rest-api', 'aws.apigateway.ensure-rest-api@1', {
                project: c.project,
                name: names.restApiName,
                //* v5 T47-12: the configured endpoint type (an adopted EDGE API stays EDGE), else `REGIONAL`.
                endpointType: c.restApi?.endpointType ?? REST_ENDPOINT_TYPE_DEFAULT,
                tags,
            });
            identifier(api.restApiId, 'REST API id', /^[a-z0-9]{1,32}$/);
            for (const [i, route] of c.routes.entries()) {
                if (i) {
                    await sleep(c.routeDelayMs);
                    check();
                }
                await call(`route-${i + 1}`, 'aws.apigateway.ensure-route@1', {
                    restApiId: api.restApiId,
                    ...route,
                    functionArn: lambdaOut.functionArn,
                });
            }
            const expectPaths = ['/'];
            if (
                c.routes.some(r => r.path === '/hello/{id}' && r.httpMethod === 'GET' && r.authorizationType === 'NONE')
            )
                expectPaths.push('/hello/0');
            await call('rest-stage', 'aws.apigateway.deploy-stage@1', {
                restApiId: api.restApiId,
                stageName: c.stage,
                probe: { method: 'GET', path: '/', expectStatus: 200 },
                expectPaths,
                tags,
            });
            //* v5 B47: the WebSocket routes to the socket function (paced like REST routes), then the stage probe.
            if (websocketApi) {
                const ws = c.websocket;
                for (const [i, route] of ws.routes.entries()) {
                    if (i) {
                        await sleep(c.routeDelayMs);
                        check();
                    }
                    await call(`websocket-route-${i + 1}`, 'aws.apigatewayv2.ensure-websocket-route@1', {
                        apiId: websocketApi.apiId,
                        ...route,
                        functionArn: socketOut.functionArn,
                    });
                }
                const stage = await call('websocket-stage', 'aws.apigatewayv2.deploy-websocket-stage@1', {
                    apiId: websocketApi.apiId,
                    stageName: c.stage,
                    probe: { timeoutMs: ws.probeTimeoutMs },
                    expectRoutes: ws.routes.map(r => r.routeKey),
                    tags,
                });
                // the stage URL must be this API's endpoint + the configured stage.
                if (stage.wssUrl !== `${websocketApi.apiEndpoint}/${c.stage}`)
                    fail('TARGET_MISMATCH', 'WebSocket stage URL differs from the API endpoint/stage.', true);
                state.websocket = { apiId: websocketApi.apiId, wssUrl: stage.wssUrl, stageName: c.stage };
            }
        }
        state.functions = functions.map(f => ({ functionArn: f.functionArn }));
        await receipt.save();
        closing = true;
        const ended = await call('end', `${DEPLOY.toolNamespace}.end@1`, { deployId });
        if (ended.deployId !== deployId || ended.status !== 'completed')
            fail('END_UNKNOWN', 'Round completion was not confirmed.', true);
        state.manifestVersionId = identifier(ended.manifestVersionId, 'manifest version', /^[A-Za-z0-9_.+=/-]{1,400}$/);
        state.status = 'completed';
        state.finishedAt = new Date(now()).toISOString();
        state.durationMs = Math.max(0, now() - started);
        await receipt.save();
        return { status: 'completed', deployId, receipt: receipt.file, durationMs: state.durationMs };
    } catch (caught) {
        let error =
            caught instanceof DeployError
                ? caught
                : new DeployError('UNEXPECTED_UNKNOWN', 'Unexpected failure; inspect the receipt before recovery.', {
                      unknown: true,
                  });
        if (closing) error.unknown = true; // A failed end may already have written the manifest/released the lease.
        state.status = error.unknown ? 'unknown' : 'failed';
        state.errorCode = error.code;
        if (deployId && !error.unknown && !closing && !signal?.aborted && now() < deadline) {
            try {
                const ended = await call('abort', `${DEPLOY.toolNamespace}.end@1`, {
                    deployId,
                    status: 'aborted',
                    reason: `${abortReasonPrefix(c.project)}:${error.code}`,
                });
                if (ended.deployId !== deployId || ended.status !== 'aborted')
                    fail('ABORT_UNKNOWN', 'Abort was not confirmed.', true);
                state.roundStatus = 'aborted';
                state.status = 'failed';
            } catch {
                state.roundStatus = 'unknown';
                state.status = 'unknown';
            }
        }
        state.finishedAt = new Date(now()).toISOString();
        state.durationMs = Math.max(0, now() - started);
        try {
            await receipt.save();
        } catch {
            /* Previous durable in-flight record remains the recovery point. */
        }
        error.unknown = state.status === 'unknown';
        error.receipt = receipt.file;
        error.deployId = deployId;
        error.exitCode = state.status === 'unknown' ? 3 : 1;
        throw error;
    } finally {
        client.close?.();
    }
}
