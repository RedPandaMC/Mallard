import * as os from 'os';
import * as path from 'path';

/**
 * Expands a leading `~` in a user-typed file path to the home directory of the machine the
 * extension host runs on (the remote host under Remote-SSH, WSL, Dev Containers and Codespaces).
 * VS Code does not expand `~` in settings and Node's `fs` does not either, so a path such as
 * `~/certs/client.pem` would otherwise be read relative to the process's working directory.
 * Both `/` and `\` follow the `~`; `~user` and a `~` anywhere but the start are left alone.
 */
export function expandHome(file: string, home: string = os.homedir(), p: typeof path = path): string {
  if (file === '~') return home;
  if (file.startsWith('~/') || file.startsWith('~\\')) return p.join(home, file.slice(2));
  return file;
}
