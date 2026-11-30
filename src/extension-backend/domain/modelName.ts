/**
 * Readable names for model ids: `claude-sonnet-4-5-20250929` reads "Claude Sonnet 4.5". Ids the rules do
 * not recognise come back as they are, so a new model is never mislabelled, only less pretty. The id stays
 * the key everywhere (filters, pricing); this is display only.
 */

const CLAUDE_NAMED_VERSION = /^claude-(opus|sonnet|haiku|fable)-(\d+(?:[.-]\d{1,2})?)(?:-\d{8})?(:[a-z]+)?$/i;
const CLAUDE_VERSION_FIRST = /^claude-(\d+(?:[.-]\d{1,2})?)-(opus|sonnet|haiku)(?:-\d{8})?$/i;
const GPT = /^gpt-(\d[\w.]*)(?:-(.+))?$/i;

const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);
const dotted = (v: string): string => v.replace('-', '.');

/** "Claude Sonnet 4.5", "GPT-4o mini"; the id itself when there is no rule for it. */
export function friendlyModelName(id: string): string {
  const bare = id.replace(/^models\//, '');
  const named = CLAUDE_NAMED_VERSION.exec(bare);
  if (named) return `Claude ${cap(named[1]!)} ${dotted(named[2]!)}${named[3] ? ` (${named[3].slice(1)})` : ''}`;
  const first = CLAUDE_VERSION_FIRST.exec(bare);
  if (first) return `Claude ${cap(first[2]!)} ${dotted(first[1]!)}`;
  const gpt = GPT.exec(bare);
  if (gpt) return `GPT-${gpt[1]}${gpt[2] ? ` ${gpt[2].replace(/-/g, ' ')}` : ''}`;
  return bare;
}

/** The same without the vendor word ("Sonnet 4.5"), for places too narrow for the full name. */
export function shortModelName(id: string): string {
  return friendlyModelName(id).replace(/^Claude /, '');
}
