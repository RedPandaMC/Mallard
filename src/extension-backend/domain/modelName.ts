/**
 * Readable names for model ids: `claude-sonnet-4-5-20250929` reads "Claude Sonnet 4.5". Ids the rules do
 * not recognise come back as they are, so a new model is never mislabelled, only less pretty. The id stays
 * the key everywhere (filters, pricing); this is display only.
 */

const CLAUDE_FAMILIES = new Set(['opus', 'sonnet', 'haiku', 'fable']);
const TWO_DIGITS = /^\d{1,2}$/;
/** "4" or "4.5": one or two short numbers, never a build date. */
const isVersionPart = (p: string): boolean => p.split('.').length <= 2 && p.split('.').every((n) => TWO_DIGITS.test(n));
const DATE_PART = /^\d{8}$/;

const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/** "Claude Sonnet 4.5", "GPT-4o mini"; the id itself when there is no rule for it. */
export function friendlyModelName(id: string): string {
  const bare = id.replace(/^models\//, '');
  const colon = bare.indexOf(':');
  const base = colon === -1 ? bare : bare.slice(0, colon);
  const variant = colon === -1 ? '' : bare.slice(colon + 1);
  const parts = base.split('-');

  if (parts[0] === 'claude') {
    const rest = parts.slice(1);
    if (rest.length > 0 && DATE_PART.test(rest[rest.length - 1]!)) rest.pop();
    const families = rest.filter((p) => CLAUDE_FAMILIES.has(p));
    const numbers = rest.filter(isVersionPart);
    // Only the shapes claude-<family>-<version> and claude-<version>-<family> are named; anything else stays an id.
    if (families.length !== 1 || families.length + numbers.length !== rest.length) return bare;
    const version = numbers.join('.');
    return `Claude ${cap(families[0]!)}${version ? ` ${version}` : ''}${variant ? ` (${variant})` : ''}`;
  }
  if (parts[0] === 'gpt' && parts.length > 1 && /^\d/.test(parts[1]!)) {
    const rest = parts.slice(2).join(' ');
    return `GPT-${parts[1]}${rest ? ` ${rest}` : ''}`;
  }
  return bare;
}

/** The same without the vendor word ("Sonnet 4.5"), for places too narrow for the full name. */
export function shortModelName(id: string): string {
  return friendlyModelName(id).replace(/^Claude /, '');
}
