/**
 * Windows path semantics, exercised on any host by injecting `path.win32` (CI also runs the whole
 * unit suite on windows-latest and windows-11-arm, where the real `path` is win32).
 */
import * as assert from 'assert';
import * as path from 'path';
import { claudeCodeLogRoots, isPathSafe } from '../../../src/extension-backend/ingest/locate';

const win = path.win32;

describe('Windows path handling (injected path.win32)', () => {
  it('claudeCodeLogRoots: default, XDG and CLAUDE_CONFIG_DIR locations use backslashes and drive letters', () => {
    const home = 'C:\\Users\\me';
    assert.deepStrictEqual(claudeCodeLogRoots({}, home, win), [
      'C:\\Users\\me\\.claude\\projects',
      'C:\\Users\\me\\.config\\claude\\projects',
    ]);
    assert.deepStrictEqual(claudeCodeLogRoots({ XDG_CONFIG_HOME: 'D:\\xdg' }, home, win), [
      'C:\\Users\\me\\.claude\\projects',
      'D:\\xdg\\claude\\projects',
    ]);
    // Forward slashes in the setting are normalised; a UNC share keeps its leading double separator.
    assert.deepStrictEqual(claudeCodeLogRoots({ CLAUDE_CONFIG_DIR: 'E:/claude cfg, \\\\nas\\share\\claude' }, home, win), [
      'E:\\claude cfg\\projects',
      '\\\\nas\\share\\claude\\projects',
    ]);
  });

  it('isPathSafe: drive letters and directory names compare case-insensitively on Windows only', () => {
    assert.ok(isPathSafe('c:\\users\\me\\.claude\\projects\\a.jsonl', ['C:\\Users\\Me\\.claude'], win));
    assert.ok(isPathSafe('C:/Users/me/.claude', ['C:\\Users\\me\\.claude'], win), 'the root itself, mixed separators');
    assert.ok(!isPathSafe('C:\\Users\\me\\.claude-evil\\a.jsonl', ['C:\\Users\\me\\.claude'], win), 'a sibling sharing the prefix');
    assert.ok(!isPathSafe('D:\\Users\\me\\.claude\\a.jsonl', ['C:\\Users\\me\\.claude'], win), 'another drive');
    assert.ok(!isPathSafe('C:\\Users\\me\\.claude\\..\\other\\a.jsonl', ['C:\\Users\\me\\.claude'], win), '.. escapes');
    assert.ok(!isPathSafe('/x/Y/z', ['/x/y'], path.posix), 'POSIX stays case-sensitive');
  });
});
