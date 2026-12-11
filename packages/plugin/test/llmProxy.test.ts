import { describe, it, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import http from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import express from 'express';
import type { Express } from 'express';

import type { OperatorJobsService } from '../src/host/modelGateway.js';
import { createDevJobOperatorJobs, type DevJobOperatorJobs } from '../src/llmOperatorJobs.js';
import {
  clampThinkingBudget,
  createLlmProxyRouter,
  type LlmModelPolicy,
  type LlmProxyDeps,
  type LlmProxyJob,
  type LlmProxyUsageRecord,
} from '../src/llmProxy.js';
import { createDevRunnerRouter, type DevRunnerRouterDeps } from '../src/routes/devRunnerApi.js';
import type { DevJobStatus } from '../src/types.js';
import {
  INSTANCE_KEY,
  fakeModelGateway as fakeGateway,
  kernelError,
  type FetchCall,
  type OpenedJob,
} from './_helpers/fakeModelGateway.js';

/**
 * Epic #470 W1 — the model proxy (spec §6b), on the kernel's model gateway (spec
 * 2042 §5.10). Covers: mount on the phone-home router + terminal 410, the
 * `GET /` probe, job-token auth with header stripping (the plugin never holds
 * or forwards a key — the fake kernel below adds the instance's), the model
 * allowlist 403, verbatim SSE passthrough with usage metering into dev_jobs +
 * the ledger, 429 Retry-After passthrough, 5xx single-retry, the
 * no-retry-after-tokens-emitted rule, credential redaction, and the gateway:
 * one operator job per dev job, ended on a terminal job, refusals mapped, 503
 * without the services.
 */

const VALID = 'djr_valid-token';
const CLIENT_KEY = 'sk-ant-api03-CLIENTSUPPLIEDDONOTFORWARD0123';

// --- SSE fixtures (Anthropic Messages streaming shape) ----------------------
const SSE_START =
  'event: message_start\n' +
  'data: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":1,"cache_read_input_tokens":5,"cache_creation_input_tokens":0}}}\n\n';
const SSE_DELTA =
  'event: content_block_delta\n' +
  'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hi"}}\n\n';
const SSE_MSG_DELTA =
  'event: message_delta\n' +
  'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":20}}\n\n';
const SSE_STOP = 'event: message_stop\ndata: {"type":"message_stop"}\n\n';
const FULL_SSE = SSE_START + SSE_DELTA + SSE_MSG_DELTA + SSE_STOP;

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
}
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function sseResponse(text: string, opts: { truncateAfterBytes?: number } = {}): Response {
  const encoder = new TextEncoder();
  const bytes = encoder.encode(text);
  // Pull-based delivery: on truncation the first pull hands over the partial
  // chunk (consumed before the next pull), then the second pull errors the
  // stream. `controller.error()` discards *queued* chunks, so a single-`start`
  // enqueue-then-error would deliver nothing — the two-stage pull avoids that.
  let stage = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (opts.truncateAfterBytes !== undefined) {
        if (stage === 0) {
          stage = 1;
          controller.enqueue(bytes.slice(0, opts.truncateAfterBytes));
        } else {
          controller.error(new Error('upstream connection reset'));
        }
        return;
      }
      controller.enqueue(bytes);
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

interface Fixture {
  server: Server;
  base: string; // …/api/v1/dev-runner
  calls: FetchCall[];
  opened: OpenedJob[];
  operatorJobs: DevJobOperatorJobs;
  usageRows: LlmProxyUsageRecord[];
  jobUsage: Array<{ jobId: string; tokensIn: number; tokensOut: number }>;
  metered: Deferred<void>;
  close(): Promise<void>;
}

const RUNNING_JOB: LlmProxyJob = {
  id: 'job-1',
  status: 'running',
  agentKind: 'claude-cli',
  createdBy: 'op@example.com',
  startedAt: new Date().toISOString(),
};

function makeFixture(opts: {
  job?: LlmProxyJob | null;
  /** Extra bearer → job mappings (several dev jobs behind one proxy). */
  jobs?: Record<string, LlmProxyJob>;
  policy?: LlmModelPolicy | null;
  upstream: (call: FetchCall, attempt: number) => Response | Promise<Response> | never;
  /** Replace the fake kernel's `open` (e.g. a refusing one). */
  open?: OperatorJobsService['open'];
  /** Simulate a kernel without the gateway. */
  withoutGateway?: 'both' | 'operatorJobs' | 'modelPassthrough';
  proxyOverrides?: Partial<LlmProxyDeps>;
}): Promise<Fixture> {
  const usageRows: LlmProxyUsageRecord[] = [];
  const jobUsage: Fixture['jobUsage'] = [];
  const metered = deferred<void>();

  const job: LlmProxyJob | null = opts.job === undefined ? RUNNING_JOB : opts.job;
  const policy: LlmModelPolicy | null =
    opts.policy === undefined ? { allowedModels: ['claude-opus-4-8'] } : opts.policy;

  const gateway = fakeGateway(opts.upstream);
  const service: OperatorJobsService = opts.open ? { open: opts.open } : gateway.operatorJobs;
  const operatorJobs = createDevJobOperatorJobs({ service, wallClockMs: 45 * 60_000 });
  const without = opts.withoutGateway;

  const proxyDeps: LlmProxyDeps = {
    resolveJobByToken: async (t) => (t === VALID ? job : (opts.jobs?.[t] ?? null)),
    resolvePolicy: async () => policy,
    ...(without === 'both' || without === 'operatorJobs' ? {} : { operatorJobs }),
    ...(without === 'both' || without === 'modelPassthrough' ? {} : { modelPassthrough: gateway.modelPassthrough }),
    addJobUsage: async (jobId, tokensIn, tokensOut) => {
      jobUsage.push({ jobId, tokensIn, tokensOut });
    },
    recordUsage: (row) => {
      usageRows.push(row);
      metered.resolve();
    },
    ...opts.proxyOverrides,
  };

  const app: Express = express();
  const runnerDeps: DevRunnerRouterDeps = {
    store: {
      verifyRunnerToken: async () => false,
      getJob: async () => null,
      markRunning: async () => false,
      touchHeartbeat: async () => false,
      appendEvents: async () => 0,
      addArtifact: async () => 'x',
      artifactBelongsToJob: async () => false,
      recordResult: async () => {},
    },
    repos: { getRepo: async () => null },
    scmTokens: { resolve: async () => undefined },
    finalizeDevJob: async () => null,
    llmProxyRouter: createLlmProxyRouter(proxyDeps),
  };
  app.use('/api/v1/dev-runner', createDevRunnerRouter(runnerDeps));

  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      resolve({
        server,
        base: `http://127.0.0.1:${String(port)}/api/v1/dev-runner`,
        calls: gateway.calls,
        opened: gateway.opened,
        operatorJobs,
        usageRows,
        jobUsage,
        metered,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

function post(base: string, body: unknown, headers: Record<string, string>): Promise<Response> {
  return fetch(`${base}/llm/v1/messages?beta=true`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

/** A raw HTTP POST via node:http — needed for headers `fetch`/undici forbids a
 *  client from setting (e.g. `Connection`), which the proxy must still handle. */
function rawPost(
  base: string,
  path: string,
  headers: Record<string, string>,
  body: string,
): Promise<{ status: number; text: string }> {
  const u = new URL(base + path);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: 'POST', headers },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (d: string) => (data += d));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text: data }));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

const authed = { authorization: `Bearer ${VALID}` };
const OK_BODY = { model: 'claude-opus-4-8', messages: [{ role: 'user', content: 'hi' }], stream: true };

describe('llmProxy — mount + auth gate', () => {
  let fx: Fixture;
  afterEach(async () => {
    if (fx) await fx.close();
  });

  it('GET / (proxy origin root) returns 2xx for the CLI probe', async () => {
    fx = await makeFixture({ upstream: () => sseResponse(FULL_SSE) });
    const res = await fetch(`${fx.base}/llm/`);
    assert.equal(res.status, 200);
    await res.text();
  });

  it('401 with no bearer', async () => {
    fx = await makeFixture({ upstream: () => sseResponse(FULL_SSE) });
    const res = await post(fx.base, OK_BODY, {});
    assert.equal(res.status, 401);
    assert.equal(fx.calls.length, 0);
  });

  it('401 with an unknown bearer (no oracle)', async () => {
    fx = await makeFixture({ upstream: () => sseResponse(FULL_SSE) });
    const res = await post(fx.base, OK_BODY, { authorization: 'Bearer djr_nope' });
    assert.equal(res.status, 401);
    assert.equal(fx.calls.length, 0);
  });

  it('410 for a terminal job', async () => {
    fx = await makeFixture({
      job: { id: 'job-1', status: 'done' as DevJobStatus, agentKind: 'claude-cli' },
      upstream: () => sseResponse(FULL_SSE),
    });
    const res = await post(fx.base, OK_BODY, authed);
    assert.equal(res.status, 410);
    assert.equal(((await res.json()) as { code: string }).code, 'devplatform.job_terminal');
    assert.equal(fx.calls.length, 0);
    assert.equal(fx.opened.length, 0, 'a terminal job never opens an operator job');
  });
});

describe('llmProxy — no key in the plugin + header stripping', () => {
  let fx: Fixture;
  afterEach(async () => {
    if (fx) await fx.close();
  });

  it('hands the kernel no credential at all: client x-api-key/authorization and the job bearer are stripped', async () => {
    fx = await makeFixture({ upstream: () => sseResponse(FULL_SSE) });
    const res = await post(fx.base, OK_BODY, { ...authed, 'x-api-key': CLIENT_KEY });
    await res.text();

    assert.equal(fx.calls.length, 1);
    const fwd = fx.calls[0]!.headers;
    const serialized = JSON.stringify(fwd);
    assert.ok(!serialized.includes(CLIENT_KEY), 'client x-api-key must not be forwarded');
    assert.ok(!serialized.includes(VALID), 'job bearer must not be forwarded');
    assert.ok(!serialized.includes('sk-ant-'), 'the proxy forwards no key of any kind');
    assert.ok(!Object.keys(fwd).some((k) => ['authorization', 'x-api-key'].includes(k.toLowerCase())));
    // The KERNEL adds the instance's key; the client's never reaches upstream.
    assert.equal(fx.calls[0]!.upstreamHeaders['x-api-key'], INSTANCE_KEY);
    assert.equal(fwd['anthropic-version'], '2023-06-01', 'a default anthropic-version is set');
    assert.equal(fwd['content-type'], 'application/json');
  });

  it('preserves the ?beta=true query when forwarding', async () => {
    fx = await makeFixture({ upstream: () => sseResponse(FULL_SSE) });
    const res = await post(fx.base, OK_BODY, authed);
    await res.text();
    assert.ok(fx.calls[0]!.url.endsWith('/v1/messages?beta=true'), fx.calls[0]!.url);
  });

  it('500 when no model policy is configured; nothing is forwarded', async () => {
    fx = await makeFixture({ policy: null, upstream: () => sseResponse(FULL_SSE) });
    const res = await post(fx.base, OK_BODY, authed);
    assert.equal(res.status, 500);
    assert.equal(((await res.json()) as { code: string }).code, 'devplatform.no_provider');
    assert.equal(fx.calls.length, 0);
    assert.equal(fx.opened.length, 0);
  });
});

describe('llmProxy — model allowlist', () => {
  let fx: Fixture;
  afterEach(async () => {
    if (fx) await fx.close();
  });

  it('403 dev.model_not_allowed for a model outside the allowlist', async () => {
    fx = await makeFixture({ upstream: () => sseResponse(FULL_SSE) });
    const res = await post(fx.base, { ...OK_BODY, model: 'claude-forbidden' }, authed);
    assert.equal(res.status, 403);
    assert.equal(((await res.json()) as { code: string }).code, 'dev.model_not_allowed');
    assert.equal(fx.calls.length, 0);
  });

  it('400 when the body names no model', async () => {
    fx = await makeFixture({ upstream: () => sseResponse(FULL_SSE) });
    const res = await post(fx.base, { messages: [] }, authed);
    assert.equal(res.status, 400);
    assert.equal(fx.calls.length, 0);
  });
});

describe('llmProxy — SSE passthrough + usage metering', () => {
  let fx: Fixture;
  afterEach(async () => {
    if (fx) await fx.close();
  });

  it('streams the response verbatim and meters usage into dev_jobs + the ledger', async () => {
    fx = await makeFixture({ upstream: () => sseResponse(FULL_SSE) });
    const res = await post(fx.base, OK_BODY, authed);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/event-stream');
    const text = await res.text();
    assert.equal(text, FULL_SSE, 'body must pass through byte-for-byte');

    await fx.metered.promise;
    // dev_jobs.tokens_in = input + cache_read + cache_creation = 10 + 5 + 0
    assert.deepEqual(fx.jobUsage, [{ jobId: 'job-1', tokensIn: 15, tokensOut: 20 }]);
    assert.equal(fx.usageRows.length, 1);
    const row = fx.usageRows[0]!;
    assert.equal(row.source, 'dev-job');
    assert.equal(row.sessionId, 'devjob:job-1');
    assert.equal(row.model, 'claude-opus-4-8');
    assert.equal(row.inputTokens, 10);
    assert.equal(row.outputTokens, 20);
    assert.equal(row.cacheReadTokens, 5);
  });

  it('meters usage from a non-streamed JSON response body', async () => {
    fx = await makeFixture({
      upstream: () =>
        new Response(
          JSON.stringify({ usage: { input_tokens: 7, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 2 } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    });
    const res = await post(fx.base, { ...OK_BODY, stream: false }, authed);
    await res.text();
    await fx.metered.promise;
    assert.deepEqual(fx.jobUsage, [{ jobId: 'job-1', tokensIn: 9, tokensOut: 3 }]);
  });
});

describe('llmProxy — failure semantics', () => {
  let fx: Fixture;
  afterEach(async () => {
    if (fx) await fx.close();
  });

  it('passes a 429 through with Retry-After and does not retry', async () => {
    fx = await makeFixture({
      upstream: () =>
        new Response('{"type":"error"}', {
          status: 429,
          headers: { 'retry-after': '42', 'content-type': 'application/json' },
        }),
    });
    const res = await post(fx.base, OK_BODY, authed);
    assert.equal(res.status, 429);
    assert.equal(res.headers.get('retry-after'), '42');
    await res.text();
    assert.equal(fx.calls.length, 1, '429 must not be retried');
  });

  it('retries a 5xx exactly once, then succeeds', async () => {
    fx = await makeFixture({
      upstream: (_c, attempt) =>
        attempt === 0
          ? new Response('{"type":"error"}', { status: 503, headers: { 'content-type': 'application/json' } })
          : sseResponse(FULL_SSE),
    });
    const res = await post(fx.base, OK_BODY, authed);
    assert.equal(res.status, 200);
    await res.text();
    assert.equal(fx.calls.length, 2, '5xx must be retried exactly once');
  });

  it('never retries a streamed request that already emitted tokens (no double-billing)', async () => {
    // A 200 whose body dies mid-stream: tokens already reached the client, so the
    // proxy must NOT re-issue the request — it records the partial usage instead.
    fx = await makeFixture({
      upstream: () => sseResponse(FULL_SSE, { truncateAfterBytes: SSE_START.length }),
    });
    const res = await post(fx.base, OK_BODY, authed);
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(text.startsWith('event: message_start'), 'partial bytes reached the client');
    await fx.metered.promise;
    assert.equal(fx.calls.length, 1, 'a request that emitted tokens is never retried');
    // partial usage from message_start only (input 10 + cache_read 5, output 1).
    assert.deepEqual(fx.jobUsage, [{ jobId: 'job-1', tokensIn: 15, tokensOut: 1 }]);
  });
});

describe('llmProxy — request header allowlist (review S-finding)', () => {
  let fx: Fixture;
  afterEach(async () => {
    if (fx) await fx.close();
  });

  it('forwards ONLY the allowlist; drops cookie / x-forwarded-* / proxy-authorization / te', async () => {
    fx = await makeFixture({ upstream: () => sseResponse(FULL_SSE) });
    const res = await post(fx.base, OK_BODY, {
      ...authed,
      cookie: 'session=secret',
      'x-forwarded-for': '10.9.9.9',
      'proxy-authorization': 'Basic c2VjcmV0',
      te: 'trailers',
      'anthropic-beta': 'output-128k-2025-02-19',
      accept: 'text/event-stream',
    });
    await res.text();
    const fwd = fx.calls[0]!.headers;
    const keys = Object.keys(fwd).map((k) => k.toLowerCase());
    for (const banned of ['cookie', 'x-forwarded-for', 'proxy-authorization', 'te']) {
      assert.ok(!keys.includes(banned), `${banned} must not reach upstream`);
    }
    // allowlisted client headers survive; the key is the kernel's to add.
    assert.ok(!keys.includes('x-api-key'), 'the proxy attaches no key');
    assert.ok(keys.includes('anthropic-beta'), 'allowlisted anthropic-beta is forwarded');
    assert.ok(keys.includes('accept'), 'allowlisted accept is forwarded');
    assert.ok(!JSON.stringify(fwd).includes('secret'), 'no cookie/proxy secret is leaked upstream');
  });
});

describe('llmProxy — body canonicalisation (model-allowlist bypass)', () => {
  let fx: Fixture;
  afterEach(async () => {
    if (fx) await fx.close();
  });

  it('canonicalises a unicode-escaped duplicate `model`: exactly the checked value reaches upstream', async () => {
    fx = await makeFixture({ upstream: () => sseResponse(FULL_SSE) });
    // `model` decodes to the SAME key `model`; JSON.parse keeps the LAST
    // value ("claude-opus-4-8" = allowed). The forbidden earlier value must not
    // survive canonicalisation — the guard validates and forwards ONE representation.
    const raw = '{"\\u006dodel":"claude-forbidden","model":"claude-opus-4-8","messages":[]}';
    const res = await fetch(`${fx.base}/llm/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authed },
      body: raw,
    });
    assert.equal(res.status, 200);
    await res.text();
    assert.equal(fx.calls.length, 1);
    const forwarded = fx.calls[0]!.body;
    const parsedForward = JSON.parse(forwarded) as Record<string, unknown>;
    assert.equal(parsedForward['model'], 'claude-opus-4-8', 'only the checked model is forwarded');
    assert.equal((forwarded.match(/"model"/g) ?? []).length, 1, 'canonical body has a single model field');
    assert.ok(!forwarded.includes('claude-forbidden'), 'the forbidden value is gone from the forwarded body');
  });

  it('403 when the effective (last) `model` is forbidden, even via an escaped duplicate', async () => {
    fx = await makeFixture({ upstream: () => sseResponse(FULL_SSE) });
    // Allowed model first, forbidden model last → JSON.parse resolves to forbidden.
    const raw = '{"model":"claude-opus-4-8","\\u006dodel":"claude-forbidden","messages":[]}';
    const res = await fetch(`${fx.base}/llm/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authed },
      body: raw,
    });
    assert.equal(res.status, 403);
    assert.equal(((await res.json()) as { code: string }).code, 'dev.model_not_allowed');
    assert.equal(fx.calls.length, 0, 'a forbidden effective model never reaches upstream');
  });

  it('400 refuses a non-object top-level body (array); nothing is forwarded', async () => {
    fx = await makeFixture({ upstream: () => sseResponse(FULL_SSE) });
    const res = await fetch(`${fx.base}/llm/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authed },
      body: '[{"model":"claude-opus-4-8"}]',
    });
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as { code: string }).code, 'devplatform.invalid_body');
    assert.equal(fx.calls.length, 0);
  });
});

describe('llmProxy — hop-by-hop Connection header (review finding)', () => {
  let fx: Fixture;
  afterEach(async () => {
    if (fx) await fx.close();
  });

  it('strips a header NAMED by Connection even though it is allowlisted', async () => {
    fx = await makeFixture({ upstream: () => sseResponse(FULL_SSE) });
    const body = JSON.stringify(OK_BODY);
    const { status } = await rawPost(
      fx.base,
      '/llm/v1/messages?beta=true',
      {
        'content-type': 'application/json',
        authorization: `Bearer ${VALID}`,
        connection: 'anthropic-beta',
        'anthropic-beta': 'output-128k-2025-02-19',
        'content-length': String(Buffer.byteLength(body)),
      },
      body,
    );
    assert.equal(status, 200);
    assert.equal(fx.calls.length, 1);
    const keys = Object.keys(fx.calls[0]!.headers).map((k) => k.toLowerCase());
    assert.ok(
      !keys.includes('anthropic-beta'),
      'a Connection-named hop-by-hop header must be stripped even when allowlisted',
    );
  });
});

describe('llmProxy — response redaction (review S-finding)', () => {
  let fx: Fixture;
  afterEach(async () => {
    if (fx) await fx.close();
  });

  it('strips an echoed x-api-key response header', async () => {
    fx = await makeFixture({
      upstream: () =>
        new Response(FULL_SSE, {
          status: 200,
          headers: { 'content-type': 'text/event-stream', 'x-api-key': INSTANCE_KEY },
        }),
    });
    const res = await post(fx.base, OK_BODY, authed);
    await res.text();
    assert.equal(res.headers.get('x-api-key'), null, 'the provider key is never handed back');
  });

  it('redacts the instance key from a non-stream error body', async () => {
    fx = await makeFixture({
      upstream: () =>
        new Response(JSON.stringify({ error: `invalid x-api-key: ${INSTANCE_KEY}` }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        }),
    });
    const res = await post(fx.base, OK_BODY, authed);
    assert.equal(res.status, 400);
    const text = await res.text();
    assert.ok(!text.includes(INSTANCE_KEY), 'the instance key must not leak in an echoed error body');
    assert.ok(text.includes('[REDACTED]'));
  });

  it('redacts a credential echoed into a SUCCESS stream, and leaves prose about the prefix alone', async () => {
    const body = `${SSE_START}data: {"text":"key ${INSTANCE_KEY} and the pattern sk-ant-[a-z]+"}\n\n${SSE_STOP}`;
    fx = await makeFixture({ upstream: () => sseResponse(body) });
    const res = await post(fx.base, OK_BODY, authed);
    const text = await res.text();
    assert.ok(!text.includes(INSTANCE_KEY));
    assert.ok(text.includes('key [REDACTED] and'));
    assert.ok(text.includes('sk-ant-[a-z]+'), 'a short prefix mention is not a credential');
  });

  it('redacts the instance key from a STREAMED SSE error split across two chunks', async () => {
    // The key straddles the chunk boundary: neither half alone contains it, so a
    // naive per-chunk scan would miss it. The rolling redactor must still catch it.
    const REAL_KEY = INSTANCE_KEY;
    const boundary = REAL_KEY.indexOf('KEY0123');
    const part1 = `event: error\ndata: {"error":"upstream rejected key ${REAL_KEY.slice(0, boundary)}`;
    const part2 = `${REAL_KEY.slice(boundary)} — retry"}\n\n`;
    // sanity: only the concatenation holds the full key.
    assert.ok(!part1.includes(REAL_KEY) && !part2.includes(REAL_KEY));
    assert.ok((part1 + part2).includes(REAL_KEY));

    fx = await makeFixture({
      upstream: () => {
        const enc = new TextEncoder();
        let stage = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (stage === 0) {
              stage = 1;
              controller.enqueue(enc.encode(part1));
            } else if (stage === 1) {
              stage = 2;
              controller.enqueue(enc.encode(part2));
            } else {
              controller.close();
            }
          },
        });
        return new Response(stream, { status: 400, headers: { 'content-type': 'text/event-stream' } });
      },
    });
    const res = await post(fx.base, OK_BODY, authed);
    assert.equal(res.status, 400);
    const text = await res.text();
    assert.ok(!text.includes(REAL_KEY), 'the split provider key must not reach the job container');
    assert.ok(text.includes('[REDACTED]'), 'the key is redacted in the streamed body');
  });
});

describe('llmProxy — accounting failure is surfaced, not swallowed (review S-finding)', () => {
  let fx: Fixture;
  afterEach(async () => {
    if (fx) await fx.close();
  });

  it('a failed dev_jobs increment surfaces and the ledger is NOT billed (no divergence)', async () => {
    const errored = deferred<{ jobId: string; tokensIn: number; tokensOut: number }>();
    fx = await makeFixture({
      upstream: () => sseResponse(FULL_SSE),
      proxyOverrides: {
        addJobUsage: async () => {
          throw new Error('dev_jobs update failed');
        },
        onAccountingError: (_err, ctx) => errored.resolve(ctx),
      },
    });
    const res = await post(fx.base, OK_BODY, authed);
    assert.equal(res.status, 200);
    await res.text();
    const ctx = await errored.promise; // surfaced, not swallowed
    assert.equal(ctx.jobId, 'job-1');
    assert.equal(ctx.tokensIn, 15);
    assert.equal(fx.usageRows.length, 0, 'ledger is not written when the authoritative store failed');
  });
});

describe('llmProxy — survives a global express.json() ahead of the router (index.ts mount order)', () => {
  // `makeFixture` above mounts the runner router directly on a bare `express()`
  // app, which never reproduces the real bug: in `index.ts`, a global
  // `app.use(express.json())` runs for EVERY path before `mountDevPlatform`
  // attaches the runner router further down in the boot sequence. body-parser's
  // `read()` bails out on an already-consumed request stream
  // (`onFinished.isFinished(req)`) without touching `req.body` again, so the
  // route's own `express.raw()` would silently no-op and leave `req.body` as
  // whatever `express.json()` parsed — never a Buffer. `llmProxy.ts`'s
  // canonicalisation step only trusts a Buffer, so every real request 400'd
  // with "must name a model". Reproduce that exact mount order here, gated by
  // the same path exclusion index.ts uses, and prove the request still lands.
  let server: Server;
  let base: string;
  afterEach(async () => {
    if (server) await new Promise<void>((r) => server.close(() => r()));
  });

  it('parses the body correctly when a global express.json() precedes the router', async () => {
    const gateway = fakeGateway(() => sseResponse(FULL_SSE));
    const calls = gateway.calls;

    const proxyDeps: LlmProxyDeps = {
      resolveJobByToken: async (t) => (t === VALID ? { id: 'job-1', status: 'running', agentKind: 'claude-cli' } : null),
      resolvePolicy: async () => ({ allowedModels: ['claude-opus-4-8'] }),
      operatorJobs: createDevJobOperatorJobs({ service: gateway.operatorJobs, wallClockMs: 60_000 }),
      modelPassthrough: gateway.modelPassthrough,
      addJobUsage: async () => {},
      recordUsage: () => {},
    };
    const runnerDeps: DevRunnerRouterDeps = {
      store: {
        verifyRunnerToken: async () => false,
        getJob: async () => null,
        markRunning: async () => false,
        touchHeartbeat: async () => false,
        appendEvents: async () => 0,
        addArtifact: async () => 'x',
        artifactBelongsToJob: async () => false,
        recordResult: async () => {},
      },
      repos: { getRepo: async () => null },
      scmTokens: { resolve: async () => undefined },
      finalizeDevJob: async () => null,
      llmProxyRouter: createLlmProxyRouter(proxyDeps),
    };

    const app: Express = express();
    // Mirrors index.ts's path-exclusion gate ahead of the global JSON parser.
    app.use((req, res, next) => {
      if (req.path.startsWith('/api/v1/dev-runner/llm/')) {
        next();
        return;
      }
      express.json({ limit: '10mb' })(req, res, next);
    });
    app.use('/api/v1/dev-runner', createDevRunnerRouter(runnerDeps));

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const port = (server.address() as AddressInfo).port;
        base = `http://127.0.0.1:${String(port)}/api/v1/dev-runner`;
        resolve();
      });
    });

    const res = await post(base, OK_BODY, authed);
    assert.equal(res.status, 200);
    await res.text();
    assert.equal(calls.length, 1);
    assert.equal(JSON.parse(calls[0]?.body ?? '{}').model, 'claude-opus-4-8');
  });

  it('still parses unrelated JSON routes normally through the global express.json()', async () => {
    const app: Express = express();
    app.use((req, res, next) => {
      if (req.path.startsWith('/api/v1/dev-runner/llm/')) {
        next();
        return;
      }
      express.json({ limit: '10mb' })(req, res, next);
    });
    app.post('/other', (req, res) => {
      res.json({ echoed: req.body as unknown });
    });

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const port = (server.address() as AddressInfo).port;
        base = `http://127.0.0.1:${String(port)}`;
        resolve();
      });
    });

    const res = await fetch(`${base}/other`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hello: 'world' }),
    });
    assert.equal(res.status, 200);
    const json = (await res.json()) as { echoed: { hello: string } };
    assert.equal(json.echoed.hello, 'world');
  });
});

describe('llmProxy — the kernel operator job per dev job (spec 2042 §5.10)', () => {
  let fx: Fixture;
  afterEach(async () => {
    if (fx) await fx.close();
  });

  it('opens ONE operator job on the first call and reuses it for every later call', async () => {
    fx = await makeFixture({ upstream: () => sseResponse(FULL_SSE) });
    for (let i = 0; i < 3; i++) await (await post(fx.base, OK_BODY, authed)).text();

    assert.equal(fx.opened.length, 1, 'one operator job per dev job');
    assert.equal(fx.calls.length, 3);
    const job = fx.opened[0]!.job;
    assert.ok(fx.calls.every((c) => c.job === job), 'every call runs inside the same operator job');
    const input = fx.opened[0]!.input;
    assert.equal(input.kind, 'dev_job');
    assert.equal(input.startedBy, 'op@example.com', "the dev job's requester starts the operator job");
    assert.equal(input.budgetCalls, 2000, 'default model-call budget');
    assert.deepEqual(input.effects, ['pull_request']);
    // Remaining wall clock (45 min, the job just started) plus the grace.
    assert.ok(input.deadlineMs > 44 * 60_000 && input.deadlineMs <= 46 * 60_000, String(input.deadlineMs));
  });

  it('concurrent first calls of one dev job still open only one operator job', async () => {
    fx = await makeFixture({ upstream: () => sseResponse(FULL_SSE) });
    const responses = await Promise.all([1, 2, 3].map(() => post(fx.base, OK_BODY, authed)));
    await Promise.all(responses.map((r) => r.text()));
    assert.equal(fx.opened.length, 1);
    assert.equal(fx.calls.length, 3);
  });

  it('opens a separate operator job for each dev job', async () => {
    fx = await makeFixture({
      jobs: { djr_other: { id: 'job-2', status: 'running', agentKind: 'claude-cli' } },
      upstream: () => sseResponse(FULL_SSE),
    });
    await (await post(fx.base, OK_BODY, authed)).text();
    await (await post(fx.base, OK_BODY, { authorization: 'Bearer djr_other' })).text();
    assert.equal(fx.opened.length, 2);
    assert.notEqual(fx.calls[0]!.job, fx.calls[1]!.job);
    assert.equal(fx.opened[1]!.input.startedBy, undefined, 'no requester known ⇒ none claimed');
  });

  it('ends the operator job when the proxy sees the dev job terminal, and never reopens it', async () => {
    let status: DevJobStatus = 'running';
    fx = await makeFixture({
      upstream: () => sseResponse(FULL_SSE),
      proxyOverrides: {
        resolveJobByToken: async (t) => (t === VALID ? { ...RUNNING_JOB, status } : null),
      },
    });
    await (await post(fx.base, OK_BODY, authed)).text();
    assert.equal(fx.opened.length, 1);

    status = 'budget_exceeded';
    const res = await post(fx.base, OK_BODY, authed);
    assert.equal(res.status, 402);
    await res.text();
    await waitFor(() => fx.opened[0]!.ended.length === 1);
    assert.deepEqual(fx.opened[0]!.ended[0], { failed: true, message: 'dev job budget_exceeded' });
    assert.equal(fx.operatorJobs.openCount, 0);

    // A request that raced the finalize (still resolved as running) must not
    // open a fresh operator job for a finished dev job.
    status = 'running';
    const raced = await post(fx.base, OK_BODY, authed);
    assert.equal(raced.status, 410);
    assert.equal(((await raced.json()) as { code: string }).code, 'devplatform.job_terminal');
    assert.equal(fx.opened.length, 1);
    assert.equal(fx.calls.length, 1);
  });
});

describe('llmProxy — gateway refusals answer at once, never retried', () => {
  let fx: Fixture;
  afterEach(async () => {
    if (fx) await fx.close();
  });

  const cases: Array<{ name: string; err: () => Error; status: number; code: string }> = [
    {
      name: 'call budget used up',
      err: () => kernelError('ModelCallNotCoveredError', 'model call refused: reserved 2 model calls and has used them'),
      status: 402,
      code: 'dev.model_calls_exhausted',
    },
    {
      name: 'operator kill switch',
      err: () => kernelError('ModelCallRefusedError', 'model call refused: stopped by an operator', 'kill_switch'),
      status: 403,
      code: 'dev.model_call_refused.kill_switch',
    },
    {
      name: 'operator job cancelled',
      err: () => kernelError('ModelCallRefusedError', 'model call refused: the operator job was cancelled', 'cancelled'),
      status: 410,
      code: 'dev.model_call_refused.cancelled',
    },
    {
      name: 'operator job past its deadline',
      err: () => kernelError('ModelCallRefusedError', 'model call refused: past its deadline', 'deadline'),
      status: 410,
      code: 'dev.model_call_refused.deadline',
    },
    {
      name: 'no Anthropic credentials on the instance',
      err: () => kernelError('ModelPassthroughError', 'no Anthropic API key is set on this instance', 'model_passthrough.no_credentials'),
      status: 503,
      code: 'model_passthrough.no_credentials',
    },
  ];

  for (const c of cases) {
    it(`${c.name} → ${String(c.status)} ${c.code}`, async () => {
      fx = await makeFixture({
        upstream: () => {
          throw c.err();
        },
      });
      const res = await post(fx.base, OK_BODY, authed);
      assert.equal(res.status, c.status);
      const json = (await res.json()) as { code: string; message: string };
      assert.equal(json.code, c.code);
      assert.ok(json.message.length > 0);
      assert.equal(fx.calls.length, 1, 'a refusal is never retried');
      assert.deepEqual(fx.jobUsage, [], 'nothing metered');
    });
  }

  it('a refused OPEN (daily operator budget) maps to 402 and is not cached', async () => {
    let opens = 0;
    fx = await makeFixture({
      upstream: () => sseResponse(FULL_SSE),
      open: async () => {
        opens += 1;
        throw kernelError('ModelWorkBudgetError', "the instance's daily operator-tools budget is used up");
      },
    });
    for (let i = 0; i < 2; i++) {
      const res = await post(fx.base, OK_BODY, authed);
      assert.equal(res.status, 402);
      assert.equal(((await res.json()) as { code: string }).code, 'dev.operator_budget_exhausted');
    }
    assert.equal(opens, 2, 'a failed open is asked again, not cached');
    assert.equal(fx.calls.length, 0, 'nothing is forwarded without an operator job');
  });

  it('an unknown open failure is a 503, not a hang', async () => {
    fx = await makeFixture({
      upstream: () => sseResponse(FULL_SSE),
      open: async () => {
        throw new Error('kernel store unavailable');
      },
    });
    const res = await post(fx.base, OK_BODY, authed);
    assert.equal(res.status, 503);
    assert.equal(((await res.json()) as { code: string }).code, 'devplatform.model_gateway_error');
  });

  it('a network failure (not a refusal) is retried once, then succeeds', async () => {
    fx = await makeFixture({
      upstream: (_c, attempt) => {
        if (attempt === 0) throw new TypeError('fetch failed');
        return sseResponse(FULL_SSE);
      },
    });
    const res = await post(fx.base, OK_BODY, authed);
    assert.equal(res.status, 200);
    await res.text();
    assert.equal(fx.calls.length, 2);
  });

  it('two network failures answer 502', async () => {
    fx = await makeFixture({
      upstream: () => {
        throw new TypeError('fetch failed');
      },
    });
    const res = await post(fx.base, OK_BODY, authed);
    assert.equal(res.status, 502);
    assert.equal(((await res.json()) as { code: string }).code, 'devplatform.upstream_unreachable');
    assert.equal(fx.calls.length, 2);
  });

  it('an administrator cancel that aborts the call in flight answers 410, not 502', async () => {
    fx = await makeFixture({
      upstream: (call) => {
        // The kernel aborts the job's signal on cancel; the fetch then rejects.
        fx.opened.find((o) => o.job === call.job)!.controller.abort();
        throw new DOMException('This operation was aborted', 'AbortError');
      },
    });
    const res = await post(fx.base, OK_BODY, authed);
    assert.equal(res.status, 410);
    assert.equal(((await res.json()) as { code: string }).code, 'dev.model_call_refused.cancelled');
    assert.equal(fx.calls.length, 1, 'a cancelled job is not retried');
  });
});

describe('llmProxy — a kernel without the model gateway', () => {
  let fx: Fixture;
  afterEach(async () => {
    if (fx) await fx.close();
  });

  for (const without of ['both', 'operatorJobs', 'modelPassthrough'] as const) {
    it(`503 devplatform.model_gateway_unavailable without ${without === 'both' ? 'either service' : without}`, async () => {
      fx = await makeFixture({ withoutGateway: without, upstream: () => sseResponse(FULL_SSE) });
      const res = await post(fx.base, OK_BODY, authed);
      assert.equal(res.status, 503);
      assert.equal(((await res.json()) as { code: string }).code, 'devplatform.model_gateway_unavailable');
      assert.equal(fx.calls.length, 0, 'no call of any kind leaves the plugin');
      assert.equal(fx.opened.length, 0);
    });
  }
});

/** Poll a condition the proxy settles after the response was sent. */
async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > until) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 5));
  }
}

// --- issue #19: an incomplete response is billed at max_tokens --------------

interface MeterCall {
  jobId: string;
  model: string;
  usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreationTokens: number };
}

/** A fake W4 budget hook that records every metered call and never exceeds. */
function recordingBudget(maxOutputTokens: number): {
  hook: NonNullable<LlmProxyDeps['budget']>;
  calls: MeterCall[];
  metered: Deferred<void>;
} {
  const calls: MeterCall[] = [];
  const metered = deferred<void>();
  return {
    calls,
    metered,
    hook: {
      maxOutputTokens,
      meter: async (input) => {
        calls.push({ jobId: input.jobId, model: input.model, usage: { ...input.usage } });
        metered.resolve();
        return { exceeded: false };
      },
    },
  };
}

/** An SSE stream that sends `head`, then stalls until the forward's abort signal
 *  fires (the proxy's `clientGone`), and then errors like an aborted fetch body. */
function stallingSseResponse(head: string, signal: AbortSignal | undefined, sent: Deferred<void>): Response {
  const bytes = new TextEncoder().encode(head);
  let stage = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (stage === 0) {
        stage = 1;
        controller.enqueue(bytes);
        sent.resolve();
        return;
      }
      return new Promise<void>((resolve) => {
        const fail = (): void => {
          controller.error(new Error('This operation was aborted'));
          resolve();
        };
        if (signal?.aborted) fail();
        else signal?.addEventListener('abort', fail, { once: true });
      });
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

describe('llmProxy — an incomplete response is billed at max_tokens (issue #19)', () => {
  let fx: Fixture;
  afterEach(async () => {
    if (fx) await fx.close();
  });

  it('W4: a runner that hangs up after message_start is billed at the clamped max_tokens', async () => {
    // The real failure: the CLI's request timeout fires while the enforced path
    // still buffers, so only message_start (output 1) ever arrived.
    const budget = recordingBudget(32_000);
    const sent = deferred<void>();
    fx = await makeFixture({
      upstream: (call) => stallingSseResponse(SSE_START + SSE_DELTA, call.signal, sent),
      proxyOverrides: { budget: budget.hook },
    });
    const client = new AbortController();
    const req = fetch(`${fx.base}/llm/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authed },
      body: JSON.stringify({ ...OK_BODY, max_tokens: 64_000 }),
      signal: client.signal,
    }).catch(() => undefined);
    await sent.promise;
    client.abort();
    await req;
    await budget.metered.promise;
    assert.equal(budget.calls.length, 1);
    assert.deepEqual(budget.calls[0]!.usage, { inputTokens: 10, outputTokens: 32_000, cacheReadTokens: 5, cacheCreationTokens: 0 });
  });

  it('W4: an upstream reset before message_delta bills max_tokens, never less than reported', async () => {
    const budget = recordingBudget(4_000);
    fx = await makeFixture({
      upstream: () => sseResponse(FULL_SSE, { truncateAfterBytes: SSE_START.length }),
      proxyOverrides: { budget: budget.hook },
    });
    const res = await post(fx.base, { ...OK_BODY, max_tokens: 4_000 }, authed);
    await res.text();
    await budget.metered.promise;
    assert.deepEqual(budget.calls.map((c) => c.usage.outputTokens), [4_000]);
  });

  it('W4: a complete stream bills what message_delta reported, not max_tokens', async () => {
    const budget = recordingBudget(32_000);
    fx = await makeFixture({ upstream: () => sseResponse(FULL_SSE), proxyOverrides: { budget: budget.hook } });
    const res = await post(fx.base, { ...OK_BODY, max_tokens: 32_000 }, authed);
    assert.equal(await res.text(), FULL_SSE);
    assert.deepEqual(budget.calls.map((c) => c.usage), [
      { inputTokens: 10, outputTokens: 20, cacheReadTokens: 5, cacheCreationTokens: 0 },
    ]);
  });

  it('W4: a stream cut before message_start still bills max_tokens for output', async () => {
    const budget = recordingBudget(8_000);
    fx = await makeFixture({
      upstream: () => sseResponse(FULL_SSE, { truncateAfterBytes: 5 }),
      proxyOverrides: { budget: budget.hook },
    });
    const res = await post(fx.base, { ...OK_BODY, max_tokens: 8_000 }, authed);
    await res.text();
    await budget.metered.promise;
    assert.deepEqual(budget.calls.map((c) => c.usage), [
      { inputTokens: 0, outputTokens: 8_000, cacheReadTokens: 0, cacheCreationTokens: 0 },
    ]);
  });

  it('W4: a runner that hangs up before the upstream answers is billed at max_tokens', async () => {
    // A non-streamed call sends its headers only when generation is done, so the
    // runner can give up while the provider is still generating.
    const budget = recordingBudget(16_000);
    const forwarded = deferred<void>();
    fx = await makeFixture({
      upstream: (call) =>
        new Promise<Response>((_resolve, reject) => {
          forwarded.resolve();
          call.signal?.addEventListener('abort', () => reject(new Error('This operation was aborted')), { once: true });
        }),
      proxyOverrides: { budget: budget.hook },
    });
    const client = new AbortController();
    const req = fetch(`${fx.base}/llm/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authed },
      body: JSON.stringify({ ...OK_BODY, stream: false, max_tokens: 16_000 }),
      signal: client.signal,
    }).catch(() => undefined);
    await forwarded.promise;
    client.abort();
    await req;
    await budget.metered.promise;
    assert.equal(fx.calls.length, 1, 'an abandoned call is not retried');
    assert.deepEqual(budget.calls.map((c) => c.usage), [
      { inputTokens: 0, outputTokens: 16_000, cacheReadTokens: 0, cacheCreationTokens: 0 },
    ]);
  });

  it('W4: a complete stream whose last event lacks the blank line is still complete', async () => {
    const budget = recordingBudget(32_000);
    const unterminated = FULL_SSE.slice(0, -2);
    fx = await makeFixture({ upstream: () => sseResponse(unterminated), proxyOverrides: { budget: budget.hook } });
    const res = await post(fx.base, { ...OK_BODY, max_tokens: 32_000 }, authed);
    await res.text();
    assert.deepEqual(budget.calls.map((c) => c.usage.outputTokens), [20]);
  });

  it('W1 (no budget hook): a truncated stream records max_tokens as output too', async () => {
    fx = await makeFixture({ upstream: () => sseResponse(FULL_SSE, { truncateAfterBytes: SSE_START.length }) });
    const res = await post(fx.base, { ...OK_BODY, max_tokens: 4_000 }, authed);
    await res.text();
    await fx.metered.promise;
    assert.deepEqual(fx.jobUsage, [{ jobId: 'job-1', tokensIn: 15, tokensOut: 4_000 }]);
  });
});

describe('llmProxy — thinking budget follows the max_tokens clamp (issue #19)', () => {
  let fx: Fixture;
  afterEach(async () => {
    if (fx) await fx.close();
  });

  it('scales budget_tokens with the clamp so it stays below max_tokens', async () => {
    const budget = recordingBudget(32_000);
    fx = await makeFixture({ upstream: () => sseResponse(FULL_SSE), proxyOverrides: { budget: budget.hook } });
    const res = await post(
      fx.base,
      { ...OK_BODY, max_tokens: 64_000, thinking: { type: 'enabled', budget_tokens: 63_999 } },
      authed,
    );
    await res.text();
    const forwarded = JSON.parse(fx.calls[0]!.body) as { max_tokens: number; thinking: { budget_tokens: number } };
    assert.equal(forwarded.max_tokens, 32_000);
    assert.equal(forwarded.thinking.budget_tokens, 31_999);
  });
});

describe('clampThinkingBudget', () => {
  it('scales by the clamp ratio', () => {
    assert.deepEqual(clampThinkingBudget({ type: 'enabled', budget_tokens: 32_000 }, 64_000, 32_000), {
      type: 'enabled',
      budget_tokens: 16_000,
    });
  });
  it('keeps a budget that already fits untouched (same object)', () => {
    const t = { type: 'enabled', budget_tokens: 10_000 };
    assert.equal(clampThinkingBudget(t, 20_000, 20_000), t);
  });
  it('pulls a budget at or above max_tokens below it when no max_tokens was requested', () => {
    assert.deepEqual(clampThinkingBudget({ type: 'enabled', budget_tokens: 40_000 }, undefined, 32_000), {
      type: 'enabled',
      budget_tokens: 31_999,
    });
  });
  it('does not scale under the API minimum of 1024', () => {
    assert.deepEqual(clampThinkingBudget({ type: 'enabled', budget_tokens: 2_000 }, 64_000, 8_000), {
      type: 'enabled',
      budget_tokens: 1_024,
    });
  });
  it('disables thinking when the clamp leaves no room for the API minimum', () => {
    assert.deepEqual(clampThinkingBudget({ type: 'enabled', budget_tokens: 4_000 }, 8_000, 1_000), { type: 'disabled' });
  });
  it('never raises a budget', () => {
    const t = { type: 'enabled', budget_tokens: 500 };
    assert.equal(clampThinkingBudget(t, 64_000, 8_000), t);
  });
  it('leaves adaptive, disabled and malformed thinking alone', () => {
    for (const t of [{ type: 'adaptive' }, { type: 'disabled' }, null, 'x', [1], { type: 'enabled', budget_tokens: '9' }]) {
      assert.equal(clampThinkingBudget(t, 64_000, 8_000), t);
    }
  });
});
