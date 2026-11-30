import * as vscode from 'vscode';

export interface VscodeHost {
  showWarningMessage(msg: string, ...actions: string[]): Thenable<string | undefined>;
  executeCommand(command: string, ...args: unknown[]): Thenable<unknown>;
  /** Runs `task` behind a notification with a spinner, so a slow step (a browser sign-in) is visibly under way. */
  withProgress?<T>(title: string, task: () => Thenable<T>): Thenable<T>;
}

export const defaultVscodeHost: VscodeHost = {
  showWarningMessage: (msg, ...actions) => vscode.window.showWarningMessage(msg, ...actions),
  executeCommand: (cmd, ...args) => vscode.commands.executeCommand(cmd, ...args),
  withProgress: (title, task) =>
    vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title }, () => task()),
  /* c8 ignore next */
};
