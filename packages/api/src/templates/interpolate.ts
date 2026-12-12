/**
 * `{{variable}}` parsing and rendering for message templates.
 *
 * Syntax: `{{name}}` or `{{name|fallback}}`. Names are lowercase snake_case
 * (`first_name`, `recent_post`). A fallback is used when the value is missing
 * or blank, e.g. `{{company|your team}}`.
 *
 * Pure functions only (no Firestore), so routes, campaigns and tests share them.
 */

/** Longest allowed variable name inside `{{...}}`. */
export const MAX_VARIABLE_NAME_LENGTH = 40;
/** Longest allowed inline fallback text after the `|`. */
export const MAX_FALLBACK_LENGTH = 200;

/** Variables filled automatically from a CRM lead (see `leadTemplateValues`). */
export const LEAD_VARIABLES = ['first_name', 'name', 'username', 'location'] as const;

/** Any `{{...}}` block without nested braces. */
const TOKEN_PATTERN = /\{\{([^{}]*)\}\}/g;
/** The inside of a valid token: a name, then an optional `|fallback`. */
const INNER_PATTERN = /^\s*([a-z][a-z0-9_]*)\s*(?:\|([\s\S]*))?$/;

/** Values available while rendering. `null`, `undefined` or blank means "unknown". */
export type TemplateValues = Readonly<Record<string, string | null | undefined>>;

/** Result of `parseTemplate`: the variables used and any malformed tokens. */
export interface ParsedTemplate {
  /** Unique variable names, in first-seen order. */
  variables: string[];
  /** Raw `{{...}}` blocks that are not valid tokens, e.g. `{{First Name}}`. */
  invalid: string[];
}

/** Result of `renderTemplate`. */
export interface RenderResult {
  /** The message with every resolvable token replaced. */
  text: string;
  /** Variables that had no value and no fallback; their tokens stay in `text` as is. */
  missing: string[];
}

interface ParsedToken {
  name: string;
  fallback: string | null;
}

function parseToken(inner: string): ParsedToken | null {
  const match = INNER_PATTERN.exec(inner);
  if (!match) return null;
  const name = match[1]!;
  if (name.length > MAX_VARIABLE_NAME_LENGTH) return null;
  const fallback = match[2] === undefined ? null : match[2].trim();
  if (fallback !== null && fallback.length > MAX_FALLBACK_LENGTH) return null;
  return { name, fallback };
}

/** Returns the trimmed value for `name`, or null when it is unknown or blank. */
function lookupValue(values: TemplateValues, name: string): string | null {
  // `Object.hasOwn` stops names like `constructor` reading Object.prototype.
  if (!Object.hasOwn(values, name)) return null;
  const raw = values[name];
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed ? trimmed : null;
}

/** The text from `start` through the next `}}` run (capped), to show the user what is wrong. */
function snippetAt(body: string, start: number): string {
  const close = body.indexOf('}}', start);
  if (close === -1) return body.slice(start, start + 40);
  let end = close + 2;
  while (body[end] === '}') end += 1;
  return body.slice(start, Math.min(end, start + 60));
}

/**
 * Finds a `{{` that is not the start of a complete token, such as the outer
 * `{{name|` in `{{name|{{secret}}}}` or an unclosed `{{name`. Returns a snippet, or null.
 */
function findStrayOpen(body: string): string | null {
  let rest = '';
  let segmentStart = 0;
  const segments: Array<{ text: string; offset: number }> = [];
  for (const match of body.matchAll(TOKEN_PATTERN)) {
    segments.push({ text: body.slice(segmentStart, match.index), offset: segmentStart });
    segmentStart = match.index + match[0].length;
  }
  segments.push({ text: body.slice(segmentStart), offset: segmentStart });

  for (const segment of segments) {
    const at = segment.text.indexOf('{{');
    if (at !== -1) return snippetAt(body, segment.offset + at);
    rest += segment.text;
  }
  // A `{` before a token and a `{` after it can still join into `{{` once tokens are removed.
  const joined = rest.indexOf('{{');
  return joined === -1 ? null : rest.slice(joined, joined + 40);
}

/**
 * Lists the variables a template body uses and the parts that are malformed:
 * bad tokens like `{{First Name}}`, plus any `{{` left over once the valid
 * tokens are removed (nested or unclosed variables).
 */
export function parseTemplate(body: string): ParsedTemplate {
  const variables = new Set<string>();
  const invalid: string[] = [];
  for (const match of body.matchAll(TOKEN_PATTERN)) {
    const token = parseToken(match[1]!);
    if (token) {
      variables.add(token.name);
    } else {
      invalid.push(match[0]);
    }
  }
  const stray = findStrayOpen(body);
  if (stray !== null) invalid.push(stray);
  return { variables: [...variables], invalid };
}

/**
 * Fills a template body in one pass: value, else inline fallback, else the
 * token is left as is and reported in `missing`. Substituted values are never
 * re-scanned, so a lead bio containing `{{x}}` cannot inject a new token.
 */
export function renderTemplate(body: string, values: TemplateValues): RenderResult {
  const missing = new Set<string>();
  const text = body.replace(TOKEN_PATTERN, (raw: string, inner: string) => {
    const token = parseToken(inner);
    if (!token) return raw;
    const value = lookupValue(values, token.name);
    if (value !== null) return value;
    if (token.fallback !== null) return token.fallback;
    missing.add(token.name);
    return raw;
  });
  return { text, missing: [...missing] };
}

/** The lead fields `leadTemplateValues` reads. */
export interface LeadValueSource {
  displayName: string;
  username: string;
  location: string | null;
}

/** First word of a display name that contains a letter, without emoji or punctuation around it. */
function firstNameOf(displayName: string): string | null {
  for (const part of displayName.split(/[\s|,/•·]+/)) {
    const cleaned = part.replace(/^[^\p{L}]+/u, '').replace(/[^\p{L}'-]+$/u, '');
    if (/\p{L}/u.test(cleaned)) return cleaned;
  }
  return null;
}

/** Builds the `LEAD_VARIABLES` values for one CRM lead, skipping fields it does not have. */
export function leadTemplateValues(lead: LeadValueSource): Record<string, string> {
  const values: Record<string, string> = {};
  const name = lead.displayName.trim();
  if (name) values.name = name;
  const firstName = firstNameOf(name);
  if (firstName) values.first_name = firstName;
  const username = lead.username.trim().replace(/^@/, '');
  if (username) values.username = username;
  const location = lead.location?.trim();
  if (location) values.location = location;
  return values;
}
