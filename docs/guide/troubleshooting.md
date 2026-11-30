# Troubleshooting

## Remote SSH / Remote Tunnels {#remote-ssh}

### GitHub Copilot usage not showing up

When you connect to a remote machine via VS Code Remote SSH (or Remote Tunnels), VS Code splits extensions between the **local** side and the **remote** side:

| Extension | Runs on | Writes logs to |
| --- | --- | --- |
| `github.copilot` (base) | **Local** client | Local machine |
| `github.copilot-chat` | Remote host | Remote host |
| `anthropic.claude-code` | Remote host | Remote host |
| `mallard` | Remote host | Remote host |

The GitHub Copilot base extension (the one that makes API calls) is classified as a UI extension by Microsoft and runs on your **local laptop or desktop**. If you enable Copilot's OpenTelemetry exporter (see [No Copilot usage after install](#no-logs-found)), its usage file is written wherever that extension runs — locally — so Mallard on the remote host cannot read it.

**Result:** Copilot usage shows "No signal yet" or zero, even when you have actively used Copilot in that session.

**Claude Code is not affected.** The `anthropic.claude-code` extension runs on the remote host, writes JSONL session files to `~/.claude/projects/` on the remote, and Mallard reads them from the same path. Claude Code usage is captured normally.

### Workarounds

**Option 1: Install Mallard locally (recommended)**

Open a local (non-remote) VS Code window, install Mallard there, and leave it running. Copilot logs from all of your sessions accumulate in your local log directory, so Mallard will track them continuously without any remote connection involved.

**Option 2: Force-install the Copilot base extension on the remote**

In the Extensions panel, find GitHub Copilot, click the dropdown next to Install, and choose **Install in SSH: \<host\>** (or equivalent for your remote type). Once the base extension runs in the remote exthost, its OTel exporter (once enabled) writes to the remote host where Mallard can read it.

This is not an officially supported configuration by GitHub/Microsoft, but it works in practice for many setups. Inline completions may behave differently since the extension now runs remote.

**Option 3: Point Mallard at a synced log directory**

If you point Copilot's OTel exporter at a file and sync it to the remote (e.g. via `sshfs`, `rclone`, or a cloud drive), set `mallard.copilotOtelPath` to the mount path. Mallard will then read from the synced copy.

## No Copilot usage after install {#no-logs-found}

**Claude Code** is discovered automatically — if it shows nothing, use it once, run **Mallard: Refresh Now**, and run **Mallard: Show Detected Log Path** to confirm discovery.

**GitHub Copilot writes no local usage until you enable its OpenTelemetry exporter:**

1. **Enable it.** Run **Mallard: Enable Copilot Usage Tracking** (or accept the prompt / click **Enable Copilot tracking** in the empty state). Mallard sets `github.copilot.chat.otel.exporterType` to `file` and points `otel.outfile` at a file it ingests. Reload the window if prompted, use Copilot once, then run **Mallard: Refresh Now**.
2. **No Copilot token?** If you use a BYOK model with no active Copilot subscription, Copilot makes no billable calls and emits no usage. Sign in to GitHub for authoritative billing instead — **Mallard: Sign In to GitHub**.
3. **Custom path.** If you configured the exporter yourself (or want a SQLite span DB), point `mallard.copilotOtelPath` at the JSONL file or `.sqlite`/`.db` database.

## GitHub sign-in does nothing or does not finish {#github-sign-in}

**Mallard: Sign In to GitHub** (and the **Sign in** button in the dashboard) asks VS Code to start a GitHub sign-in. While VS Code waits for you, a notification reads *Mallard: waiting for GitHub sign-in…*; finish the prompt or the browser step it opens. If the notification stays, VS Code is still waiting for you to finish the prompt or the browser step it opened.

If you dismiss the prompt, or the editor has no GitHub sign-in at all (some VS Code forks), Mallard shows *Mallard: GitHub sign-in did not complete (reason). You can use a personal access token instead.* The reason is also written as a warning to the **Mallard** output channel. Select **Use a token**, or run **Mallard: Set GitHub Personal Access Token**, and set `mallard.githubBilling.mode` to `"pat"` to skip the sign-in prompt.

If the button still reads **Sign in** after you signed in, run **Mallard: Refresh Now**. A **GitHub error** label means the billing request failed; hover it for the reason.

## The usage database was damaged {#database-damaged}

If `events.sqlite` cannot be read (for example after a disk problem or an interrupted copy), Mallard shows *Mallard: the usage database was damaged. It was set aside and is being rebuilt from your logs, so older history may be missing for a moment.* and keeps working. The damaged file is renamed to `events.sqlite.corrupt-<time>` next to the new database (only the newest such file is kept). Everything in the database came from your log files, so history returns as the logs are re-read; usage whose log files have since been deleted is not recoverable.

## Data cleared after uninstall {#data-cleared}

VS Code does not delete extension storage when you uninstall an extension. Run **Mallard: Prepare for Uninstall** before uninstalling if you want to remove the event store and all cached state. Reinstalling without clearing first will restore your historical data.

## Mallard needs VS Code 1.101+ (node:sqlite unavailable) {#vscode-version}

Mallard keeps its history in `events.sqlite`, through the `node:sqlite` module built into VS Code's own Node runtime. VS Code 1.101 is the first version whose runtime loads it without a flag. On an older VS Code (or a fork built on an older Node) the Marketplace does not offer the extension. If it is installed anyway, Mallard shows the warning *"Mallard stores usage in Node's built-in SQLite (node:sqlite), which this editor does not provide"* and keeps usage **in memory only**: the dashboard works, but history is rebuilt from the logs on every start and is lost when the window closes. The **Mallard** output channel has the same message with the underlying error (`ERR_UNKNOWN_BUILTIN_MODULE`).

- **Update VS Code** (Help → About shows the version). Releases after 0.2.0 need 1.101 or newer; a VS Code fork must be built on Electron 35 / Node 22.15 or newer.
- On VS Code 1.101 to 1.115 the extension host log shows `ExperimentalWarning: SQLite is an experimental feature`. This is expected and harmless.
- If you cannot update, stay on Mallard 0.2.0, the last release that bundled its own database.

## Alert rule not firing {#rule-not-firing}

A rule in `mallard.alerts.rules` stays quiet when any of these is true:

**The rule has a mistake**: a rule with an unknown `metric`, a bad `cooldown` (`"1 hour"` instead of `"1h"`), a missing field or a repeated `id` is skipped, and the reason is written once to the **Mallard** output channel (`View → Output → Mallard`). All six fields `id`, `metric`, `op`, `value`, `cooldown` and `severity` are required.

**Cooldown not elapsed**: a rule that fired recently won't fire again until its `cooldown` has passed, and the cooldown survives a window reload. Rules on `today.*` start over each local day, rules on `month.*`, `budget.*` and `forecast.*` each month. Set a shorter `cooldown` (e.g. `"5m"`) while testing, then restore it. There is no snooze for notifications; changing the rule's `id` forgets its cooldown.

**The metric is unavailable**: before the first snapshot, without daily totals (`window7d.credits`), or for a model or repository that has no data at all, a comparison is never true (except `!=`). `velocity.creditsPerHour` is `0` until two samples exist, and restarts after midnight.

**It is silent on purpose**: `"notify": false` and `"restrict": true` rules show no toast (restriction rules show the popup instead).

**The condition is not met**: use **Mallard: Simulate Restriction State** from the Command Palette to see which restriction rule (if any) would be active right now against the live snapshot and the recent spend history; the output channel prints the result as JSON.

## Metric export disabled {#export-disabled}

If the Output panel (`View → Output → Mallard`) shows a warning that export is disabled:

**Webhook**: `mallard.server.url` must use `https://`. Plain `http://` is rejected at startup. Export stays disabled until you set a secure URL.

**MQTT**: `mallard.mqtt.url` must use `mqtts://` or `wss://`. Plain `mqtt://` is rejected. Both schemes are TLS-wrapped; use whichever your broker exposes.

**4xx response from the server**: a `401` or `403` means the credential is wrong or missing. A `400` means the payload failed validation. Check the Output panel for the exact status code; 4xx errors are not retried.

**mTLS with only one of cert/key set**: both `mallard.shared.certificate.file` and `mallard.shared.certificate.keyFile` must be set together. Setting only one is logged as a warning and mTLS is skipped.

## MQTT password not working on a new machine {#mqtt-password-sync}

The MQTT password is stored in VS Code's SecretStorage, which is a local machine vault and is **not** synced by Settings Sync. The username (`mallard.mqtt.username`) and all other settings sync normally, but the password must be re-entered on each machine.

Run **Mallard: Set MQTT Export Password** from the Command Palette on the new machine.

## Snapshot looks stale {#snapshot-stale}

New usage appears within a few seconds: when a log file gains entries, Mallard stores them and rebuilds the snapshot after a short pause (about 1.5 s). A full re-scan and rebuild also runs every 10 minutes by default (`mallard.refreshIntervalMinutes`), and refreshes GitHub billing. A log folder that does not exist yet, such as the first Claude Code session after Mallard started, is looked for every 30 seconds.

Run **Mallard: Refresh Now** to force an immediate re-scan and recompute. If the dashboard still doesn't update, check the Output panel for ingest errors: a file that Mallard cannot read (permissions, lock) is skipped silently and logged there.

If the snapshot permanently shows zero after previously showing data, check whether VS Code moved its log directory (e.g. after an update or profile change). Run **Mallard: Show Detected Log Path** to confirm Mallard is still watching the right directory.

## Branch not detected {#branch-not-detected}

Mallard reads the active branch from VS Code's built-in Git extension. Branch detection returns nothing when:

- **Detached HEAD**: `git checkout <commit>` or a rebase in progress puts the repo in detached state. No branch name is available until you check out a branch.
- **No file open in a git repo**: Mallard uses the active editor's workspace folder to resolve the repository. With no editor open, it falls back to the first open repository. If no repository is open at all, branch is `undefined`.
- **Git extension disabled**: if the built-in `vscode.git` extension is disabled or fails to activate, Mallard cannot read branch state.

Events without a detected branch are stored with `branch = null` and excluded from per-branch budget checks.

## Claude Code usage not showing {#claude-code-not-showing}

Claude Code usage is read from the `projects` folder of Claude's config directory (one JSONL file per session). Mallard looks in `~/.claude/projects` and `~/.config/claude/projects` (or `$XDG_CONFIG_HOME/claude/projects`). If `CLAUDE_CONFIG_DIR` is set, only the directories it lists (comma-separated) are used. This is separate from Copilot log detection, and there is no Mallard setting for it. If none of these folders exists or holds `.jsonl` files, no Claude Code data appears.

Run **Mallard: Show Detected Log Path** to see which folders Mallard found. If the list is empty, check that one of them exists and contains `.jsonl` files from recent sessions; a missing folder means Claude Code has not run yet, or ran with a different home directory or `CLAUDE_CONFIG_DIR`.

Each session line records its working directory, and Mallard matches that directory to your open workspace folders to attribute the usage to a repo. Sessions run outside every open workspace folder are stored but not attributed to a repo.
