# Supported platforms

Mallard is one universal package: TypeScript compiled to JavaScript, with no native code. Its store is
Node's built-in `node:sqlite`, so it runs wherever VS Code's extension host runs, as long as that host is
Node 22.15 or newer.

## Operating systems and architectures

| Platform | Unit suite in CI | Real VS Code in CI | Status |
| --- | --- | --- | --- |
| Linux x64 | `ubuntu-latest`, also on the minimum Node 22.15 and with `TZ=Pacific/Auckland` | VS Code 1.101.0 and stable | Tested |
| Linux arm64 | `ubuntu-24.04-arm` | not run | Unit-tested; VS Code itself reasoned |
| Alpine Linux (musl) x64 and arm64 | `node:22-alpine` container | not run | Unit-tested; VS Code itself reasoned |
| Windows x64 | `windows-latest` | VS Code 1.101.0 and stable | Tested |
| Windows arm64 | `windows-11-arm` (allowed to fail: see below) | not run | Reasoned, unit run is best effort |
| macOS arm64 (Apple silicon) | `macos-latest` | VS Code 1.101.0 and stable | Tested |
| macOS x64 (Intel) | `macos-15-intel` | not run | Unit-tested; VS Code itself reasoned |

"Reasoned" means the code path is the same one a tested platform runs (no native code, no per-architecture
branch) and the platform-specific behaviour is covered by tests that inject Windows paths and Windows file
errors on any host, but nothing runs it end to end on that exact combination. The Windows arm64 unit job is
marked non-blocking because the Bun toolchain that installs the dependencies in CI has not been confirmed on
that runner; a failure there is a CI-tooling signal, not necessarily a Mallard bug.

What the platform work covers:

- **Windows file locking.** Windows refuses to rename or delete a file another process has open. Writes of
  small state files (restriction state, export retry queues) are atomic (temp file, then rename) and retry
  briefly on `EPERM`, `EBUSY` and `EACCES`; deleting the database during a reset retries the same way; the
  temporary database copy Mallard makes when it must read another program's database is removed with retries
  and is left to the OS temp cleanup if it still cannot go. Log files are read through handles that allow
  other processes to rename and delete them.
- **Paths.** `\` and `/`, drive letters and UNC paths are handled when matching sessions to workspace folders
  and when expanding log globs; Windows paths compare case-insensitively. Storage paths containing spaces,
  non-ASCII text, `#`, `%`, `&` or an apostrophe work (`node:sqlite` is given a plain path, not a URI).
- **`~` in path settings.** `mallard.copilotOtelPath` and `mallard.shared.certificate.*` accept a leading
  `~` or `~/`, expanded on the machine that runs the extension.
- **File watching.** If the system limit on watchers is reached (Linux `fs.inotify.max_user_watches`), or a
  watched folder is deleted, Mallard logs one warning and relies on its refresh interval instead of live
  updates. Folders on filesystems that do not deliver change events (WSL's `/mnt/c`, network shares) are
  covered by the same refresh interval.
- **Line endings.** Log files with CRLF or LF are both read correctly.

## VS Code version

**VS Code 1.101 or newer** (`engines.vscode: ^1.101.0`). 1.101 is the first release whose extension host
(Electron 35, Node 22.15) loads `node:sqlite` without a command-line flag; an extension cannot pass flags to
the host. The Marketplace does not offer Mallard to older versions. If you install the `.vsix` on one
anyway, Mallard shows a warning and keeps usage **in memory only**: the dashboard works, but history is
rebuilt from your logs on every start and is lost when the window closes. See
[Mallard needs VS Code 1.101+](./troubleshooting.md#vscode-version).

## VS Code forks and other hosts

Cursor, VSCodium, Windsurf, code-server and similar editors work when their extension host runs **Node 22.15
or newer**, because `node:sqlite` is unflagged from 22.13 but crashed the test process on 22.13 in CI, so Mallard refuses anything older than 22.15 and uses its in-memory fallback instead. To check:

- Desktop editors: **Help → About** lists the `Node.js` version.
- code-server and other server builds: run `node --version` on the server (it is the host that runs
  extensions), or open the developer console of the editor and evaluate `process.versions.node`.

If it is older, Mallard falls back to the in-memory store described above.

## Remote development (SSH, WSL, Dev Containers, Codespaces, Tunnels)

Mallard declares `"extensionKind": ["workspace"]`. In a remote window it therefore runs on the **remote**
extension host, next to your files, and reads logs from the **remote** machine's file system. That is the
right place for the tools it reads, because both write on the machine where their extension or terminal
runs:

| Source | Where it writes in a remote window | What to do |
| --- | --- | --- |
| Claude Code (extension or `claude` in the integrated terminal) | `~/.claude/projects` on the remote | Nothing: found automatically |
| GitHub Copilot Chat | the remote, when its base extension runs there | See [Remote SSH / Remote Tunnels](./troubleshooting.md#remote-ssh) |

The database (`events.sqlite`) lives in that host's extension storage, so each remote has its own history.

Common arrangements:

- **Claude Code runs on the other side.** If you run `claude` on your Windows or macOS machine but edit in
  WSL, SSH or a container, its logs are not on the host Mallard runs on. Either install Mallard in a local
  window as well, or make the folder visible on the remote and point Mallard at it with
  `CLAUDE_CONFIG_DIR`, a comma-separated list of Claude config directories (for WSL:
  `export CLAUDE_CONFIG_DIR=/mnt/c/Users/you/.claude`). The variable must be in the extension host's
  environment: the remote shell profile for SSH and WSL, `remoteEnv` in `devcontainer.json` for Dev
  Containers. `/mnt/c` does not deliver change events to Linux, so updates arrive on the refresh interval.
- **Copilot's OpenTelemetry file.** Set `mallard.copilotOtelPath` (a machine-scoped setting that can be
  overridden per remote) to the file's path on the remote host.
- **Codespaces and containers** are ephemeral: logs and the database disappear with the machine unless the
  directories are on a persistent volume or a dotfiles setup restores them.

## Web editors

**Not supported:** vscode.dev, github.dev and the web version of Codespaces have no local file system and no
Node.js, so there is nothing to read and no `node:sqlite`. The manifest has no `browser` entry and the
extension kind is `workspace` only, so a web extension host never loads it. A desktop window on a
**virtual workspace** (for example GitHub Repositories) does load it; the manifest declares
`virtualWorkspaces: limited`, and repository and branch attribution needs a real folder.
