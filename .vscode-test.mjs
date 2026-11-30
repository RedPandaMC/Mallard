import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from '@vscode/test-cli';

// A throwaway Claude Code config dir with one session line in it: the extension host reads it through
// CLAUDE_CONFIG_DIR, so the integration test can follow a log line all the way to an exported row
// (and the run never touches the developer's own ~/.claude).
export const CLAUDE_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'mallard-it-claude-'));
mkdirSync(join(CLAUDE_CONFIG_DIR, 'projects', '-work-integration'), { recursive: true });
writeFileSync(
  join(CLAUDE_CONFIG_DIR, 'projects', '-work-integration', 'session.jsonl'),
  `${JSON.stringify({
    type: 'assistant',
    timestamp: '2026-01-15T10:00:00.000Z',
    sessionId: 'aaaaaaaa-0000-0000-0000-000000000001',
    requestId: 'req_it_1',
    gitBranch: 'integration-branch',
    message: {
      id: 'msg_it_1',
      model: 'claude-sonnet-4-5-20250929',
      content: [{ type: 'text', text: 'hello' }],
      usage: { input_tokens: 1200, output_tokens: 340, cache_read_input_tokens: 5000 },
    },
  })}\n`,
);

// The oldest VS Code Mallard supports (`engines.vscode`, the first with `node:sqlite` unflagged) and
// whatever stable is today: the whole integration suite runs against both.
const MIN_VSCODE = '1.101.0';

export default defineConfig(
  [MIN_VSCODE, 'stable'].map((version) => ({
    label: `vscode-${version}`,
    files: 'out/test/integration/**/*.test.js',
    version,
    env: { CLAUDE_CONFIG_DIR },
    mocha: {
      ui: 'bdd',
      timeout: 20000,
    },
  })),
);
