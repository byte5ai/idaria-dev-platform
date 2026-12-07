import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';

import { applyJsonBody, drainSse, newUsage, settleUsage } from '../src/llmProxyUsage.js';

/** Issue #19: only a response that reported its final usage is billed as reported. */
describe('llmProxyUsage — complete vs incomplete', () => {
  const start =
    'data: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":1}}}\n\n';
  const delta = 'data: {"type":"message_delta","usage":{"output_tokens":20}}\n\n';
  const stop = 'data: {"type":"message_stop"}\n\n';

  it('an SSE stream is complete only after message_stop', () => {
    const acc = newUsage();
    drainSse(acc, start + delta);
    assert.equal(acc.complete, false, 'message_delta alone is not the end');
    drainSse(acc, stop);
    assert.equal(acc.complete, true);
    assert.equal(settleUsage(acc, 32_000).outputTokens, 20, 'complete: billed as reported');
  });

  it('an incomplete stream bills max_tokens, or the reported count if that is higher', () => {
    const acc = newUsage();
    drainSse(acc, start + delta);
    assert.equal(settleUsage(acc, 8_000).outputTokens, 8_000);
    assert.equal(settleUsage(acc, 10).outputTokens, 20, 'never below what the stream reported');
    assert.equal(acc.outputTokens, 20, 'settleUsage does not change its input');
  });

  it('without a known max_tokens the reported usage stands', () => {
    const acc = newUsage();
    drainSse(acc, start);
    assert.deepEqual(settleUsage(acc, undefined), acc);
  });

  it('a stream with no usage at all is still billed at max_tokens', () => {
    const settled = settleUsage(newUsage(), 4_000);
    assert.equal(settled.seen, true);
    assert.equal(settled.outputTokens, 4_000);
    assert.equal(settled.inputTokens, 0);
  });

  it('a JSON body is complete when it carries usage, not when it is cut', () => {
    const ok = newUsage();
    applyJsonBody(ok, '{"usage":{"input_tokens":7,"output_tokens":3}}');
    assert.equal(ok.complete, true);
    assert.equal(settleUsage(ok, 4_000).outputTokens, 3);

    const cut = newUsage();
    applyJsonBody(cut, '{"usage":{"input_tok');
    assert.equal(cut.complete, false);
    assert.equal(settleUsage(cut, 4_000).outputTokens, 4_000);
  });
});
