import * as Y from 'yjs';
import { DOCUMENT_FRAGMENT } from '@syncspace/shared/editor';

/**
 * Edits the server will never take (Phase 6 M4): why, which ones they are, and what the person
 * who wrote them can still read of them. Pure functions; storing them is `LocalUserStore`.
 */
export type RefusalReason =
  /** Access lost: the page is gone for this user, whatever becomes of it. */
  | 'access-revoked'
  | 'not-found'
  | 'document-deleted'
  /** The page is still there, but these edits are not wanted. */
  | 'too-large'
  | 'invalid-content'
  | 'read-only'
  /** Not refused by the server: whether they had been could not be checked, so they weren't sent. */
  | 'unverified'
  /** This device's copy could not be read back (nothing was refused). */
  | 'unreadable';

type Range = [from: number, to: number];
/** Per Yjs client id: the clocks covered, sorted and merged, `to` exclusive. */
type RangeMap = Record<string, Range[]>;

/** Which changes an update holds: what it inserts and what it deletes. */
export type Edits = { inserts: RangeMap; deletes: RangeMap };
/** Remembered for good, content or not, so the same edits are never sent again. */
export type Refusal = { at: number; reason: RefusalReason; edits: Edits };

/** A stretch of the page these edits wrote in: only the user's own text, never the page's. */
export type RecoveredBlock = {
  /** The editor's node name (`paragraph`, `heading`…). */
  kind: string;
  /** The user's text, in page order; other text of the page stood between two runs. */
  runs: string[];
  /** The block also held text that isn't theirs (not kept). */
  partial: boolean;
};
export type RecoveredContent = {
  blocks: RecoveredBlock[];
  /** Saved text was deleted by these edits (which, only the page could tell). */
  removed: boolean;
  /** False: the page around them was not at hand, so order and paragraphs are approximate. */
  exact: boolean;
};

function normalise(map: Map<string, Range[]>): RangeMap {
  const out: RangeMap = {};
  for (const [client, ranges] of map) {
    const merged: Range[] = [];
    for (const [from, to] of ranges.sort((a, b) => a[0] - b[0])) {
      const last = merged.at(-1);
      if (last && from <= last[1]) last[1] = Math.max(last[1], to);
      else if (to > from) merged.push([from, to]);
    }
    if (merged.length > 0) out[client] = merged;
  }
  return out;
}

const push = (map: Map<string, Range[]>, client: string, range: Range) => {
  const list = map.get(client);
  if (list) list.push(range);
  else map.set(client, [range]);
};

export function editsOf(update: Uint8Array): Edits {
  const { structs, ds } = Y.decodeUpdate(update);
  const inserts = new Map<string, Range[]>();
  const deletes = new Map<string, Range[]>();
  for (const s of structs) {
    if (s instanceof Y.Skip) continue; // a gap, not a change
    push(inserts, String(s.id.client), [s.id.clock, s.id.clock + s.length]);
  }
  for (const [client, items] of ds.clients)
    for (const d of items) push(deletes, String(client), [d.clock, d.clock + d.len]);
  return { inserts: normalise(inserts), deletes: normalise(deletes) };
}

export function union(all: readonly Edits[]): Edits {
  const join = (key: 'inserts' | 'deletes') => {
    const map = new Map<string, Range[]>();
    for (const e of all)
      for (const [client, ranges] of Object.entries(e[key]))
        for (const [from, to] of ranges) push(map, client, [from, to]);
    return normalise(map);
  };
  return { inserts: join('inserts'), deletes: join('deletes') };
}

const isEmptyMap = (m: RangeMap) => Object.keys(m).length === 0;
export const isEmpty = (e: Edits) => isEmptyMap(e.inserts) && isEmptyMap(e.deletes);

const someRange = (a: RangeMap, b: RangeMap) =>
  Object.entries(a).some(([client, ranges]) =>
    ranges.some(([from, to]) => (b[client] ?? []).some((r) => from < r[1] && r[0] < to)),
  );
const everyRange = (inner: RangeMap, outer: RangeMap) =>
  Object.entries(inner).every(([client, ranges]) =>
    ranges.every(([from, to]) => (outer[client] ?? []).some((r) => r[0] <= from && to <= r[1])),
  );

export const overlaps = (a: Edits, b: Edits): boolean =>
  someRange(a.inserts, b.inserts) || someRange(a.deletes, b.deletes);

/** Every change of `inner` is among `outer`. */
export function contains(outer: Edits, inner: Edits): boolean {
  return everyRange(inner.inserts, outer.inserts) && everyRange(inner.deletes, outer.deletes);
}

/** Every change `b` knows of, `a` does too: `b` is the older acknowledgement, or the same. */
export function snapshotCovers(a: Y.Snapshot, b: Y.Snapshot): boolean {
  for (const [client, clock] of b.sv) if ((a.sv.get(client) ?? 0) < clock) return false;
  const deletes = ({ ds }: Y.Snapshot) => {
    const map = new Map<string, Range[]>();
    for (const [client, items] of ds.clients)
      for (const d of items) push(map, String(client), [d.clock, d.clock + d.len]);
    return normalise(map);
  };
  return everyRange(deletes(b), deletes(a));
}

/**
 * Whether everything `update` builds on is in `doc` (or in the update itself), so that applying
 * it leaves nothing waiting for changes that may never come. `also`: what counts as there as well.
 * Throws for bytes that aren't one.
 */
export function standsOn(doc: Y.Doc, update: Uint8Array, also?: Edits): boolean {
  const { structs, ds } = Y.decodeUpdate(update);
  const end = new Map<number, number>();
  const upTo = (client: number) => {
    let clock = end.get(client) ?? Y.getState(doc.store, client);
    for (const [from, to] of also?.inserts[String(client)] ?? [])
      if (from <= clock) clock = Math.max(clock, to);
    return clock;
  };
  for (const s of structs) {
    if (s instanceof Y.Skip) continue; // a gap: noticed below, unless the page fills it
    if (s.id.clock > upTo(s.id.client)) return false;
    end.set(s.id.client, Math.max(upTo(s.id.client), s.id.clock + s.length));
  }
  const known = (id: unknown) => !(id instanceof Y.ID) || id.clock < upTo(id.client);
  for (const s of structs)
    if (s instanceof Y.Item && !(known(s.origin) && known(s.rightOrigin) && known(s.parent)))
      return false;
  for (const [client, items] of ds.clients)
    for (const d of items) if (d.clock + d.len > upTo(client)) return false;
  return true;
}

/** What of `edits` isn't in the acknowledged state. */
function beyondAck(edits: Edits, ack: Y.Snapshot): Edits {
  const saved: RangeMap = {};
  for (const [client, items] of ack.ds.clients)
    saved[String(client)] = items.map((d) => [d.clock, d.clock + d.len] as Range);
  const without = (map: RangeMap, gone: (client: string) => Range[]): RangeMap =>
    Object.fromEntries(
      Object.entries(map).map(([client, ranges]) => {
        let left = ranges;
        for (const [from, to] of gone(client))
          left = left.flatMap(([a, b]): Range[] =>
            to <= a || b <= from
              ? [[a, b]]
              : [[a, from] as Range, [to, b] as Range].filter(([x, y]) => x < y),
          );
        return [client, left];
      }),
    );
  return {
    inserts: without(edits.inserts, (client) => [[0, ack.sv.get(Number(client)) ?? 0]]),
    deletes: without(edits.deletes, (client) => saved[client] ?? []),
  };
}

/**
 * Whether `pending` holds a change that was refused before, and why. Inserted content is unique,
 * so finding it is proof. A deletion is not (the same text can be deleted again once access is
 * back): it counts only for edits begun before the refusal (`since`). What is in `ack`, the server
 * has: it doesn't count.
 */
export function refusedBefore(
  refusals: readonly Refusal[],
  pending: Uint8Array,
  since: number,
  ack?: Y.Snapshot | null,
): RefusalReason | null {
  if (refusals.length === 0) return null;
  const edits = ack ? beyondAck(editsOf(pending), ack) : editsOf(pending);
  for (const r of refusals) {
    if (someRange(edits.inserts, r.edits.inserts)) return r.reason;
    if (since <= r.at && someRange(edits.deletes, r.edits.deletes)) return r.reason;
  }
  return null;
}

const has = (map: RangeMap, client: string, clock: number) =>
  (map[client] ?? []).some((r) => r[0] <= clock && clock < r[1]);

function attachmentText(kind: string, el: Y.XmlElement): string | null {
  if (kind === 'image') {
    const alt: unknown = el.getAttribute('alt');
    return typeof alt === 'string' && alt ? `[Image: ${alt}]` : '[Image]';
  }
  if (kind === 'fileAttachment') return '[File]';
  if (kind === 'horizontalRule') return '———';
  return null;
}

/**
 * What `update`'s author can read of it: the text it wrote, in page order, taken from `page` (the
 * document with the update applied). Text of the page that is not theirs is left out, so keeping
 * this keeps no copy of a page they may have lost.
 */
export function recover(page: Y.Doc, update: Uint8Array): RecoveredContent {
  const edits = editsOf(update);
  const removed = !everyRange(edits.deletes, edits.inserts);
  if (page.store.pendingStructs === null) {
    const { blocks, found } = fromPage(page, edits.inserts);
    if (found) return { blocks, removed, exact: true };
  }
  return { blocks: fromUpdate(update, edits.deletes), removed, exact: false };
}

function fromPage(page: Y.Doc, own: RangeMap): { blocks: RecoveredBlock[]; found: boolean } {
  const blocks: RecoveredBlock[] = [];
  let shown = 0;

  const visit = (node: Y.XmlFragment | Y.XmlText, kind: string) => {
    let block: (RecoveredBlock & { open: boolean }) | null = null;
    const ensure = () => (block ??= { kind, runs: [], partial: false, open: false });
    const mine = (text: string) => {
      const b = ensure();
      if (b.open) b.runs[b.runs.length - 1] += text;
      else b.runs.push(text);
      b.open = true;
    };
    const theirs = () => {
      const b = ensure();
      b.partial = true;
      b.open = false;
    };
    const close = () => {
      if (block && block.runs.length > 0) {
        const { kind: k, runs, partial } = block;
        blocks.push({ kind: k, runs, partial });
      }
      block = null;
    };
    const items = (parent: Y.XmlFragment | Y.XmlText) => {
      for (let item = parent._start; item !== null; item = item.right) {
        if (item.deleted) continue;
        const { content } = item;
        const client = String(item.id.client);
        if (content instanceof Y.ContentString) {
          for (let i = 0; i < content.str.length; i++) {
            if (has(own, client, item.id.clock + i)) {
              mine(content.str[i]!);
              shown++;
            } else theirs();
          }
        } else if (content instanceof Y.ContentType) {
          const child = content.type;
          if (child instanceof Y.XmlText) items(child);
          else if (child instanceof Y.XmlElement) {
            const text =
              child.nodeName === 'hardBreak' ? '\n' : attachmentText(child.nodeName, child);
            if (text === null) {
              close();
              visit(child, child.nodeName);
            } else if (has(own, client, item.id.clock)) mine(text);
            else theirs();
          }
        }
      }
    };
    items(node);
    close();
  };

  visit(page.getXmlFragment(DOCUMENT_FRAGMENT), 'paragraph');
  // Text the edits wrote that is live in the page but outside its content would be missed here:
  // compare what was found with what is there.
  let live = 0;
  for (const [client, ranges] of Object.entries(own)) {
    for (const s of page.store.clients.get(Number(client)) ?? []) {
      if (!(s instanceof Y.Item) || s.deleted || !(s.content instanceof Y.ContentString)) continue;
      for (const [from, to] of ranges)
        live += Math.max(0, Math.min(to, s.id.clock + s.length) - Math.max(from, s.id.clock));
    }
  }
  return { blocks, found: shown >= live };
}

/** The text an update inserts, read from the update alone (the page it belongs to is missing). */
function fromUpdate(update: Uint8Array, deletes: RangeMap): RecoveredBlock[] {
  const blocks: RecoveredBlock[] = [];
  let block: RecoveredBlock | null = null;
  let last: { client: number; clock: number } | null = null;
  for (const s of Y.decodeUpdate(update).structs) {
    if (!(s instanceof Y.Item)) continue;
    if (s.content instanceof Y.ContentType && s.content.type instanceof Y.XmlElement) block = null;
    if (!(s.content instanceof Y.ContentString)) continue;
    const client = String(s.id.client);
    const text = [...Array(s.content.str.length).keys()]
      .filter((i) => !has(deletes, client, s.id.clock + i))
      .map((i) => (s.content as Y.ContentString).str[i])
      .join('');
    // Typed straight after the previous text: the same run.
    const follows =
      last !== null && s.origin?.client === last.client && s.origin.clock === last.clock;
    last = { client: s.id.client, clock: s.id.clock + s.length - 1 };
    if (!text) continue;
    if (!block) blocks.push((block = { kind: 'paragraph', runs: [text], partial: false }));
    else if (follows && block.runs.length > 0) block.runs[block.runs.length - 1] += text;
    else block.runs.push(text);
  }
  return blocks;
}

/** The recovered text for the clipboard: one block per line, a gap shown as an ellipsis. */
export function plainText(content: RecoveredContent): string {
  return content.blocks
    .map((b) => (b.runs.length === 1 ? b.runs[0]! : b.runs.map((r) => r.trim()).join(' … ')))
    .join('\n');
}
