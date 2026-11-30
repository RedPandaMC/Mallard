import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { SETTING_ENTRIES } from '../../src/extension-backend/config/settings';
import { manifestProperties, manifestProperty } from '../unit/config/manifestProperty';

const EXT_ID = 'RelativelyUnknown.mallard';

/** What activate() returns (see MallardExports in extension.ts). */
interface MallardExports {
  status: 'ready' | 'failed';
  error?: string;
}

/**
 * Activates the extension and fails the calling test if startup itself failed.
 * A failed startup still registers recovery handlers for every command, so
 * "activate() resolved" and "the commands exist" both hold even when Mallard
 * is not actually running — the reported status is the only honest signal.
 */
async function activateOrFail(): Promise<vscode.Extension<MallardExports>> {
  const ext = vscode.extensions.getExtension<MallardExports>(EXT_ID);
  assert.ok(ext, `extension ${EXT_ID} should be installed`);
  const exports = await ext.activate();
  assert.strictEqual(ext.isActive, true);
  assert.strictEqual(exports?.status, 'ready', `Mallard failed to start: ${exports?.error ?? 'unknown error'}`);
  return ext;
}

const EXPECTED_COMMANDS = [
  'mallard.openDashboard',
  'mallard.refresh',
  'mallard.clearData',
  'mallard.showLogPath',
  'mallard.signIn',
  'mallard.exportReport',
  'mallard.exportData',
  'mallard.prepareUninstall',
  'mallard.manageCredentials',
  'mallard.configureExportTargets',
  'mallard.setMqttPassword',
  'mallard.setWebhookApiKey',
  'mallard.setWebhookBearerToken',
  'mallard.setWebhookSigningSecret',
  'mallard.setGitHubPat',
  'mallard.simulateRestriction',
  'mallard.disableExtension',
  'mallard.enableCopilotTelemetry',
  'mallard.showOnboarding',
];

describe('Mallard extension (integration)', () => {
  it('is present and activates successfully (not just without throwing)', async () => {
    await activateOrFail();
  });

  it('registers exactly the contributed mallard.* commands', async () => {
    await activateOrFail();
    const all = await vscode.commands.getCommands(true);
    for (const cmd of EXPECTED_COMMANDS) {
      assert.ok(all.includes(cmd), `command ${cmd} should be registered`);
    }
    // VS Code auto-registers per-view commands for the contributed `mallard.sidebar`
    // tree view (focus/open/removeView/resetViewLocation/toggleVisibility); those
    // are framework-generated, not part of the extension's command contract.
    const contributed = all
      .filter((c) => c.startsWith('mallard.') && !c.startsWith('mallard.sidebar.'))
      .sort();
    assert.deepStrictEqual(
      contributed,
      [...EXPECTED_COMMANDS].sort(),
      `unexpected mallard commands: ${contributed.join(', ')}`,
    );
  });

  it('opens the dashboard panel', async () => {
    await activateOrFail();
    await vscode.commands.executeCommand('mallard.openDashboard');
    const dashboardTabs = () =>
      vscode.window.tabGroups.all
        .flatMap((g) => g.tabs)
        .filter((t) => t.input instanceof vscode.TabInputWebview && t.label === 'Mallard');
    // `tabGroups` is updated asynchronously after the command resolves: wait for the tab instead of racing it.
    const deadline = Date.now() + 10_000;
    while (dashboardTabs().length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.strictEqual(dashboardTabs().length, 1, 'exactly one Mallard dashboard tab should be open');
  });

  it('runs refresh and leaves the extension running', async () => {
    const ext = await activateOrFail();
    await vscode.commands.executeCommand('mallard.refresh');
    assert.strictEqual(ext.isActive, true);
    assert.strictEqual(ext.exports.status, 'ready');
  });

  it('ingests a Claude Code session log from the config dir and exports the row, priced (store, tailer and export in a real host)', async () => {
    await activateOrFail();
    await vscode.commands.executeCommand('mallard.refresh');
    const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mallard-it-export-')), 'usage.json');
    const window = vscode.window as unknown as { showSaveDialog: typeof vscode.window.showSaveDialog };
    const original = window.showSaveDialog;
    window.showSaveDialog = async () => vscode.Uri.file(out);
    try {
      await vscode.commands.executeCommand('mallard.exportData');
    } finally {
      window.showSaveDialog = original;
    }
    // Newline-delimited JSON, one object per stored row.
    const rows = fs.readFileSync(out, 'utf8').split('\n').filter((l) => l.length > 0).map((l) => JSON.parse(l) as Record<string, unknown>);
    const row = rows.find((r) => r['id'] === 'claude-code:msg_it_1:req_it_1');
    assert.ok(row, `the session line should be in the export (${rows.length} rows: ${rows.map((r) => String(r['id'])).join(' | ')})`);
    assert.strictEqual(row['modelId'], 'claude-sonnet-4-5-20250929');
    assert.strictEqual(row['promptTokens'], 1200);
    assert.strictEqual(row['completionTokens'], 340);
    assert.strictEqual(row['cacheReadTokens'], 5000);
    assert.strictEqual(row['branch'], 'integration-branch');
    assert.ok(Number(row['cost']) > 0, 'priced at export time from the bundled prices');
  });

  it('refuses to export to a destination that is not on the extension host\'s own disk, instead of writing to a wrong path', async () => {
    await activateOrFail();
    const window = vscode.window as unknown as { showSaveDialog: typeof vscode.window.showSaveDialog };
    const original = window.showSaveDialog;
    window.showSaveDialog = async () => vscode.Uri.parse('vscode-vfs://github/owner/repo/usage.json');
    try {
      // Without the guard the command would try to open '/owner/repo/usage.json' on the local disk and reject.
      await assert.doesNotReject(Promise.resolve(vscode.commands.executeCommand('mallard.exportData')));
    } finally {
      window.showSaveDialog = original;
    }
  });

  it('contributes exactly the settings in the table, as the table says (read back from the installed manifest)', () => {
    const ext = vscode.extensions.getExtension(EXT_ID)!;
    // contributes.configuration is one object or an array of them.
    const props = manifestProperties(ext.packageJSON.contributes.configuration);
    assert.deepStrictEqual(Object.keys(props).sort(), SETTING_ENTRIES.map(([k]) => k).sort());
    for (const [key, def] of SETTING_ENTRIES) {
      assert.deepStrictEqual(props[key], manifestProperty(def), `${key} differs from the settings table`);
    }
  });

  it('serves each setting\'s contributed default through the real configuration API', () => {
    for (const [key, def] of SETTING_ENTRIES) {
      const inspected = vscode.workspace.getConfiguration('mallard').inspect(key.slice('mallard.'.length));
      assert.deepStrictEqual(inspected?.defaultValue, def.default, `${key} default`);
    }
  });
});
