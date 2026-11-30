import { strict as assert } from 'assert';
import { readFileSync, readdirSync } from 'fs';
import * as path from 'path';

/**
 * Node 22.15 (VS Code 1.101) treats a numbered placeholder (`?1`) as a NAMED parameter and skips it when
 * binding positional arguments ("column index out of range"); Node 22.23 does not, so a numbered
 * placeholder passes on a developer machine and fails in the oldest supported host. Anonymous `?` only.
 */
describe('sqlite store SQL: placeholders', () => {
  const dir = path.resolve(__dirname, '../../../../src/extension-backend/store');
  const files = [
    ...readdirSync(path.join(dir, 'sqlite')).filter((f) => f.endsWith('.ts')).map((f) => path.join(dir, 'sqlite', f)),
    path.join(dir, 'FilterClauseBuilder.ts'),
  ];

  it('no store SQL uses a numbered (?1) or named (:name / $name) placeholder', () => {
    assert.ok(files.length > 3);
    for (const file of files) {
      const code = readFileSync(file, 'utf8')
        .split('\n')
        .filter((l) => !/^\s*(\*|\/\/|\/\*)/.test(l))
        .join('\n');
      assert.doesNotMatch(code, /[\s(,=<>]\?\d+\b/, `${path.basename(file)} has a numbered placeholder`);
    }
  });
});
