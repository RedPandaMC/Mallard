/**
 * Expands the connectors' file patterns without a glob library. Supported
 * shapes (all the connectors build): a literal path, `<dir>/*.ext` and
 * `<dir>/**` + `/*.ext`; `*` matches within one path segment, a `**` segment
 * any number of directories (including none). Forward and back slashes both
 * separate segments. A directory that cannot be read yields nothing.
 */
import { promises as fs } from 'fs';
import * as path from 'path';

function segmentMatcher(segment: string): (name: string) => boolean {
  if (!segment.includes('*')) return (name) => name === segment;
  const body = segment.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/\\\\]*');
  // eslint-disable-next-line security/detect-non-literal-regexp -- every character of the pattern but `*` is escaped above
  const re = new RegExp(`^${body}$`);
  return (name) => re.test(name);
}

async function listDir(dir: string): Promise<Array<{ name: string; isDir: boolean }>> {
  try {
    return (await fs.readdir(dir, { withFileTypes: true })).map((e) => ({ name: e.name, isDir: e.isDirectory() }));
  } catch {
    return [];
  }
}

/** Files below `dir` matching `rest` (the remaining pattern segments). */
async function walk(dir: string, rest: string[], out: string[]): Promise<void> {
  const [head, ...tail] = rest;
  if (head === undefined) return;
  const entries = await listDir(dir);
  if (head === '**') {
    // Zero directories deep, then one level down at a time.
    await walk(dir, tail, out);
    for (const e of entries) if (e.isDir) await walk(path.join(dir, e.name), rest, out);
    return;
  }
  const matches = segmentMatcher(head);
  for (const e of entries) {
    if (!matches(e.name)) continue;
    if (tail.length === 0) {
      if (!e.isDir) out.push(path.join(dir, e.name));
    } else if (e.isDir) {
      await walk(path.join(dir, e.name), tail, out);
    }
  }
}

/**
 * Where the walk for `glob` starts and the pattern segments left to match, or undefined for a literal path
 * (no `*`). Separators of either kind split segments; the start keeps the root of an absolute path: the
 * empty first segment of '/a/b' joins back to '/a/b', a bare drive 'C:' needs its slash ('C:/'), and a UNC
 * share (\\server\share\x) keeps its leading double slash.
 */
export function splitGlob(glob: string): { base: string; rest: string[] } | undefined {
  const segments = glob.split(/[\\/]/);
  const firstWild = segments.findIndex((s) => s.includes('*'));
  if (firstWild < 0) return undefined;
  const joined = segments.slice(0, firstWild).join('/');
  const base = /^[A-Za-z]:$/.test(joined) ? `${joined}/` : joined || (segments[0] === '' ? '/' : '.');
  return { base, rest: segments.slice(firstWild) };
}

/** The files matching any of `globs`, sorted and de-duplicated. */
export async function expandGlobs(globs: readonly string[], sep: string = path.sep): Promise<string[]> {
  // One spelling per file: on Windows a literal pattern keeps the caller's `/` while `walk` joins with
  // `\`, so the same file would otherwise appear twice (and be ingested twice). On POSIX a backslash is a
  // legal filename character, so nothing is rewritten there.
  const norm = (p: string): string => (sep === '\\' ? p.replace(/\\/g, '/') : p);
  const found = new Set<string>();
  for (const glob of globs) {
    const split = splitGlob(glob);
    if (split === undefined) {
      found.add(norm(glob));
      continue;
    }
    const files: string[] = [];
    await walk(split.base, split.rest, files);
    for (const f of files) found.add(norm(f));
  }
  return [...found].sort();
}
