/**
 * The per-phase session prompts the runner actually sends to the model. This
 * module is the ONLY copy: the plugin-side `pipeline/phasePrompts.ts` had no
 * caller and was deleted (#20), so the prompt invariants its test held live here
 * now, asserted against the prompts that reach a model.
 */

import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';

import {
  ADVERSARIAL_REVIEW_DIRECTIVE,
  buildPhasePrompt,
  PHASE_ARTIFACT_ENV,
  phaseSystemPrompt,
  phaseWritesArtifactFile,
  UNTRUSTED_BRIEF_NOTE,
} from '../src/phasePrompts.js';
import { AGENT_SESSION_PHASES, type AgentSessionPhase } from '../src/protocol.js';

/** Phases whose session receives the brief (spec §4 phase-spec table). */
const BRIEF_BEARING_PHASES: AgentSessionPhase[] = ['analyze', 'plan', 'clarify', 'implement'];

function packedInputs(prompt: string): Record<string, unknown> {
  const start = prompt.indexOf('## INPUTS (JSON)\n');
  const end = prompt.indexOf('\n\n## OUTPUT');
  assert.ok(start >= 0 && end > start, 'prompt has no INPUTS section');
  return JSON.parse(prompt.slice(start + '## INPUTS (JSON)\n'.length, end)) as Record<string, unknown>;
}

describe('runner-shim/phasePrompts — system prompts', () => {
  it('names its own phase in every prompt', () => {
    for (const phase of AGENT_SESSION_PHASES) {
      assert.ok(phaseSystemPrompt(phase).toLowerCase().includes(phase), `phase ${phase} prompt does not name itself`);
    }
  });

  it('contains no XML tags in any prompt (codebase forbids them)', () => {
    const xmlish = /<\/?[a-zA-Z][\w-]*(\s|>|\/)/;
    for (const phase of AGENT_SESSION_PHASES) {
      assert.ok(!xmlish.test(buildPhasePrompt(phase, {})), `phase ${phase} prompt contains an XML-ish tag`);
    }
  });

  it('marks the brief UNTRUSTED in every brief-bearing phase, and not in review', () => {
    for (const phase of BRIEF_BEARING_PHASES) {
      assert.ok(phaseSystemPrompt(phase).includes(UNTRUSTED_BRIEF_NOTE), `phase ${phase} lacks the untrusted note`);
    }
    assert.ok(!phaseSystemPrompt('review').includes(UNTRUSTED_BRIEF_NOTE));
  });

  it('carries the verbatim adversarial review directive (spec §6)', () => {
    const review = phaseSystemPrompt('review');
    assert.ok(ADVERSARIAL_REVIEW_DIRECTIVE.startsWith('You did not write this diff.'));
    assert.ok(review.includes(ADVERSARIAL_REVIEW_DIRECTIVE));
    for (const term of ['CI/workflow files', 'dependency manifests', 'credentials handling', 'review_verdict', 'request_changes', 'blocker']) {
      assert.ok(review.includes(term), `review prompt omits ${term}`);
    }
  });

  it('names every analysis field in the analyze artifact contract (spec §4)', () => {
    const analyze = phaseSystemPrompt('analyze');
    for (const field of ['affectedAreas', 'reproduction', 'constraints', 'buildCommand', 'testCommand', 'projectType']) {
      assert.ok(analyze.includes(field), `analyze prompt omits ${field}`);
    }
  });
});

describe('runner-shim/phasePrompts — buildPhasePrompt', () => {
  it('tells artifact phases to write the file named by the env var, implement to commit', () => {
    for (const phase of AGENT_SESSION_PHASES) {
      const prompt = buildPhasePrompt(phase, {});
      if (phaseWritesArtifactFile(phase)) {
        assert.ok(prompt.includes(PHASE_ARTIFACT_ENV), `${phase} prompt does not name ${PHASE_ARTIFACT_ENV}`);
      } else {
        assert.equal(phase, 'implement');
        assert.ok(prompt.includes('Do NOT push'));
      }
    }
  });

  it('gives review the plan and diff but NOT the brief or analysis (spec §6)', () => {
    const packed = packedInputs(
      buildPhasePrompt('review', { brief: 'B', analysis: 'A', plan: 'P', diff: 'D', diffstat: 'S' }),
    );
    assert.deepEqual(packed, { plan: 'P', diff: 'D', diffstat: 'S' });
  });

  it('gives an implement retry the plan, answers, attempt and prior findings', () => {
    const answers = [{ questionId: 'q1', text: 'yes' }];
    const priorFindings = [{ severity: 'major' as const, file: 'a.ts', issue: 'x' }];
    const packed = packedInputs(
      buildPhasePrompt('implement', { brief: 'B', plan: 'P', answers, attempt: 2, priorFindings }),
    );
    assert.deepEqual(packed, { brief: 'B', plan: 'P', answers, attempt: 2, priorFindings });
  });

  it('defaults a first implement attempt to empty answers and findings', () => {
    const packed = packedInputs(buildPhasePrompt('implement', { brief: 'B', plan: 'P' }));
    assert.deepEqual(packed, { brief: 'B', plan: 'P', answers: [], attempt: 0, priorFindings: [] });
  });

  it('is pure: the same inputs produce the same prompt', () => {
    const inputs = { brief: 'B', analysis: 'A', plan: 'P' };
    assert.equal(buildPhasePrompt('clarify', inputs), buildPhasePrompt('clarify', { ...inputs }));
  });
});
