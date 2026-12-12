/**
 * Presence (Yjs awareness) shapes that both the collab server and the web client check.
 *
 * Every receiving editor decodes a peer's cursor without guarding (y-tiptap
 * `createRelativePositionFromJSON`). A malformed one, `{anchor: null, head: null}` for instance,
 * throws inside the cursor plugin, which then rejects the editor's next remote transaction: the
 * receiver stops seeing other people's changes and, when they type, writes their stale view back
 * over them. So the server drops anything but the exact shape, and the client neutralises it too.
 */

/** A presence colour: `#rrggbb` only (rendered as a CSS value). */
export function isPresenceColor(value: unknown): value is string {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);
}

/** `null`, or exactly `{anchor, head}`, each a Yjs relative position in JSON form; at most 1 KB. */
export function isCaretCursor(value: unknown): boolean {
  if (value === null) return true;
  if (!isPlainObject(value) || !hasExactly(value, ['anchor', 'head'])) return false;
  return (
    isRelativePosition(value.anchor) &&
    isRelativePosition(value.head) &&
    JSON.stringify(value).length <= 1024
  );
}

/** `{type?, tname?, item?, assoc?}`: ids `{client, clock}` (non-negative integers) or null. */
export function isRelativePosition(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  const allowed = ['type', 'tname', 'item', 'assoc'];
  if (!Object.keys(value).every((k) => allowed.includes(k))) return false;
  const { type, tname, item, assoc } = value;
  return (
    isOptionalId(type) &&
    isOptionalId(item) &&
    (tname === undefined || tname === null || (typeof tname === 'string' && tname.length <= 64)) &&
    (assoc === undefined || assoc === null || Number.isSafeInteger(assoc))
  );
}

function isOptionalId(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  return (
    isPlainObject(value) &&
    hasExactly(value, ['client', 'clock']) &&
    isUint(value.client) &&
    isUint(value.clock)
  );
}

const isUint = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function hasExactly(o: Record<string, unknown>, keys: string[]): boolean {
  const own = Object.keys(o);
  return own.length === keys.length && keys.every((k) => own.includes(k));
}
