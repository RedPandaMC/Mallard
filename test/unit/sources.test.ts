import { strict as assert } from 'assert';
import { isClaudeOnly, trackingMessage } from '../../src/extension-backend/domain/sources';

describe('sources: what the UI says about where the data comes from', () => {
  it('Claude only means data from Claude Code and nothing else; no data yet is not Claude only', () => {
    assert.equal(isClaudeOnly(['claude-code']), true);
    assert.equal(isClaudeOnly([]), false);
    assert.equal(isClaudeOnly(['claude-code', 'local']), false);
    assert.equal(isClaudeOnly(['local']), false);
  });

  it('the all-clear pill names the sources that have data', () => {
    assert.equal(trackingMessage([]), 'Tracking from local logs');
    assert.equal(trackingMessage(['claude-code']), 'Tracking from local Claude Code logs');
    assert.equal(trackingMessage(['local']), 'Tracking from local Copilot logs');
    assert.equal(trackingMessage(['lm', 'github']), 'Tracking from local Copilot logs');
    assert.equal(trackingMessage(['local', 'claude-code']), 'Tracking from local Copilot and Claude Code logs');
  });
});
