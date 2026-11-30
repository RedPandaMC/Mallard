import { strict as assert } from 'assert';
import { friendlyModelName, shortModelName } from '../../src/extension-backend/domain/modelName';

describe('model names for people', () => {
  const cases: Array<[string, string, string]> = [
    ['claude-sonnet-4-5-20250929', 'Claude Sonnet 4.5', 'Sonnet 4.5'],
    ['claude-opus-4-1-20250805', 'Claude Opus 4.1', 'Opus 4.1'],
    ['claude-haiku-4-5-20251001', 'Claude Haiku 4.5', 'Haiku 4.5'],
    ['claude-sonnet-4-20250514', 'Claude Sonnet 4', 'Sonnet 4'],
    ['claude-opus-4.5', 'Claude Opus 4.5', 'Opus 4.5'],
    ['claude-fable-5.1:batch', 'Claude Fable 5.1 (batch)', 'Fable 5.1 (batch)'],
    ['claude-3-5-sonnet-20241022', 'Claude Sonnet 3.5', 'Sonnet 3.5'],
    ['claude-3-opus-20240229', 'Claude Opus 3', 'Opus 3'],
    ['gpt-4o', 'GPT-4o', 'GPT-4o'],
    ['gpt-4.1', 'GPT-4.1', 'GPT-4.1'],
    ['gpt-5-mini', 'GPT-5 mini', 'GPT-5 mini'],
    ['models/gpt-4o', 'GPT-4o', 'GPT-4o'],
  ];
  for (const [id, full, short] of cases) {
    it(`${id} reads "${full}" (short "${short}")`, () => {
      assert.equal(friendlyModelName(id), full);
      assert.equal(shortModelName(id), short);
    });
  }

  it('an id with no rule comes back unchanged, so nothing is mislabelled', () => {
    assert.equal(friendlyModelName('o4-mini'), 'o4-mini');
    assert.equal(friendlyModelName('some-new-model-7'), 'some-new-model-7');
    assert.equal(friendlyModelName(''), '');
  });
});
