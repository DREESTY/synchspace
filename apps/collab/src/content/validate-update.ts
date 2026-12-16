import {
  type ContentModel,
  DOCUMENT_FRAGMENT,
  isValidAttribute,
  isValidMarkValue,
  markNameOfFormatKey,
  MAX_NESTING_DEPTH,
} from '@syncspace/shared/editor';
import * as decoding from 'lib0/decoding';
import * as Y from 'yjs';

/**
 * Server-side validation of client document updates (Phase 4 M8).
 *
 * Every struct an update would add is checked against the shared content rules before the update
 * is applied, stored or relayed (docs/ARCHITECTURE.md §4c). A page is stored the way
 * `@tiptap/y-tiptap` writes it:
 *
 * - one root, the XmlFragment `default`;
 * - each node is an `XmlElement` named after its type, its attributes set as map entries
 *   (`parentSub` = attribute name, one JSON value);
 * - each run of text is an `XmlText`: strings, plus formatting entries whose key is a mark name
 *   (or `name--hash` for marks that may overlap) and whose value is the mark's attributes, or
 *   null where the mark ends.
 *
 * Anything else is refused: other roots, other shared types (maps, arrays, plain text, hooks,
 * sub-documents), embeds, binary or JSON content, unknown nodes, marks or attributes, values that
 * fail a rule, children in the wrong place, and nesting deeper than {@link MAX_NESTING_DEPTH}.
 *
 * Deletions are never refused: removing content can't add anything unsafe, and honest editors
 * delete whatever they can't display (old content included).
 *
 * The checks see only where a struct goes, not ProseMirror's content order or counts (the editor
 * repairs those), so concurrent and offline edits that are each valid stay valid when merged.
 * Where a struct goes is found exactly as Yjs finds it: its parent, or the parent of its left or
 * right neighbour; content whose neighbour has been garbage-collected is discarded by Yjs, so it is
 * allowed through.
 */

export type Rejection =
  | 'malformed'
  | 'unexpected-root'
  | 'unexpected-type'
  | 'unknown-node'
  | 'misplaced-node'
  | 'invalid-attribute'
  | 'unknown-mark'
  | 'invalid-mark'
  | 'misplaced-text'
  | 'unsupported-content'
  | 'too-deep'
  | 'unknown-parent';

/**
 * `held`: part of the update follows a gap in its client's clocks, so Yjs keeps it aside as pending
 * (it is never applied from there: see {@link UpdateCheck}).
 */
export type Verdict = { ok: true; held?: true } | { ok: false; reason: Rejection };

type Struct = Y.Item | Y.GC | Y.Skip;

/** Where content goes. */
type Place =
  /** Yjs will garbage-collect it (its parent or a neighbour is gone): nothing is kept. */
  | { kind: 'gc' }
  | { kind: 'root'; name: string }
  | { kind: 'element'; name: string; depth: number }
  | { kind: 'text'; element: string | null }
  /** Inside a shared type the rules don't allow. */
  | { kind: 'other' };

class Refused extends Error {
  constructor(readonly reason: Rejection) {
    super(reason);
  }
}

const GC_PLACE: Place = { kind: 'gc' };

/** Where an item goes, and under which key when it is a map entry (an attribute). */
interface Slot {
  place: Place;
  /** Yjs takes this from the neighbour when the update doesn't carry it. */
  sub: string | null;
}

const GC_SLOT: Slot = { place: GC_PLACE, sub: null };

/**
 * Checks one Yjs update (v1 encoding) against the rules, in the context of `doc`, the server's
 * copy of the page. Never throws.
 */
export function validateUpdate(doc: Y.Doc, update: Uint8Array, model: ContentModel): Verdict {
  let structs: Struct[];
  try {
    // `decodeUpdate` runs a client's entries together; Yjs keeps only its last one.
    const clients = clientEntries(update);
    if (new Set(clients).size !== clients.length) return { ok: false, reason: 'malformed' };
    const decoded = Y.decodeUpdate(update);
    // An empty deletion range: Yjs integrates the structs, then throws while keeping the range
    // for later, leaving the update half applied. No encoder writes one.
    for (const ranges of decoded.ds.clients.values()) {
      if (ranges.some((r) => r.len < 1)) return { ok: false, reason: 'malformed' };
    }
    structs = decoded.structs as Struct[];
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  try {
    const check = new UpdateCheck(doc, structs, model);
    check.run();
    return check.held ? { ok: true, held: true } : { ok: true };
  } catch (e) {
    if (e instanceof Refused) return { ok: false, reason: e.reason };
    return { ok: false, reason: 'malformed' };
  }
}

/**
 * The client of each entry of a v1 update, in order: reads the structs exactly as Yjs does
 * (`readClientsStructRefs`, `readItemContent`) and keeps only the headers. Throws on bytes Yjs
 * couldn't read either.
 */
function clientEntries(update: Uint8Array): number[] {
  const d = new Y.UpdateDecoderV1(decoding.createDecoder(update));
  const rest = d.restDecoder;
  const clients: number[] = [];
  const entries = decoding.readVarUint(rest);
  for (let i = 0; i < entries; i++) {
    const count = decoding.readVarUint(rest);
    clients.push(d.readClient());
    decoding.readVarUint(rest); // first clock
    for (let j = 0; j < count; j++) {
      const info = d.readInfo();
      const kind = info & 0b11111;
      if (kind === 0) {
        d.readLen(); // GC
        continue;
      }
      if (kind === 10) {
        decoding.readVarUint(rest); // Skip
        continue;
      }
      if (info & 0x80) d.readLeftID(); // origin
      if (info & 0x40) d.readRightID(); // right origin
      if ((info & 0xc0) === 0) {
        if (d.readParentInfo()) d.readString();
        else d.readLeftID();
        if (info & 0x20) d.readString(); // parentSub
      }
      switch (kind) {
        case 1: // deleted
          d.readLen();
          break;
        case 2: {
          // JSON
          const n = d.readLen();
          for (let k = 0; k < n; k++) d.readString();
          break;
        }
        case 3: // binary
          d.readBuf();
          break;
        case 4: // string
          d.readString();
          break;
        case 5: // embed
          d.readJSON();
          break;
        case 6: // format
          d.readKey();
          d.readJSON();
          break;
        case 7: {
          // type: XmlElement (3) and XmlHook (5) carry a name
          const ref = d.readTypeRef();
          if (ref > 6) throw new RangeError('unknown type');
          if (ref === 3 || ref === 5) d.readKey();
          break;
        }
        case 8: {
          // any
          const n = d.readLen();
          for (let k = 0; k < n; k++) d.readAny();
          break;
        }
        case 9: // subdocument
          d.readString();
          d.readAny();
          break;
        default:
          throw new RangeError('unknown content');
      }
    }
  }
  return clients;
}

/**
 * What Yjs does with an update, mirrored exactly (yjs `integrateStructs`, `Item.getMissing`,
 * `Item.integrate`), because the checks are only as good as their idea of where each struct lands:
 *
 * - **Each client once, clocks contiguous.** Yjs keeps only the last entry when a client appears
 *   twice; `decodeUpdate` returns both. An update listing a client twice, or with clocks out of
 *   order, is refused.
 * - **Clocks the server already has** are skipped by Yjs, and references to them resolve to the
 *   server's items, never to the update's copy (which may claim anything, a GC range say).
 * - **A struct that partly overlaps** the server's clocks is integrated from the first new clock,
 *   linked after the server's item at the clock before. That item must be a live item in the same
 *   parent the struct resolves to; otherwise the struct would land somewhere it wasn't checked.
 * - **Clocks after a gap** (the client's earlier clocks haven't arrived: a client typing while it
 *   reconnects, before its sync reply) are kept aside by Yjs as pending. They are never applied
 *   from there: an update that fills the gap must also cover everything held for that client, so
 *   the held copy is always superseded by checked content; and an update that adds to the held
 *   part must start after it. Nothing may refer to held clocks. So held structs need no checks of
 *   their own, and an honest client's update during a reconnect is not refused for referring to
 *   its own edits that are still on the way.
 */
class UpdateCheck {
  /** The update's structs that Yjs integrates now, by client, in clock order. */
  private readonly byClient = new Map<number, Struct[]>();
  private readonly own = new Set<Struct>();
  /** Where each of the update's items goes (memo; also guards against cycles). */
  private readonly slotOf = new Map<Y.Item, Slot | 'resolving'>();
  /** What each of the update's type items is, as a container. */
  private readonly asContainer = new Map<Y.Item, Place>();
  /** The server's clock per client (what it has integrated). */
  private readonly state = new Map<number, number>();
  /** Part of the update is held as pending (after a gap). */
  held = false;

  constructor(
    private readonly doc: Y.Doc,
    private readonly structs: Struct[],
    private readonly model: ContentModel,
  ) {
    const runs = new Map<number, Struct[]>();
    let current: number | null = null;
    for (const s of structs) {
      const client = s.id.client;
      let run = runs.get(client);
      if (client !== current) {
        if (run) throw new Refused('malformed'); // the client appears twice
        run = [];
        runs.set(client, run);
        current = client;
      }
      const prev = run!.at(-1);
      if (prev && s.id.clock !== prev.id.clock + prev.length) throw new Refused('malformed');
      run!.push(s);
    }
    const pending = this.pendingRanges();
    for (const [client, run] of runs) {
      const state = this.stateOf(client);
      const start = run[0]!.id.clock;
      // Integrated now: from a start the server has reached, up to the first Skip (a gap).
      const now: Struct[] = [];
      if (start <= state) {
        for (const s of run) {
          if (s instanceof Y.Skip) break;
          now.push(s);
        }
      }
      const nowEnd = now.length ? now.at(-1)!.id.clock + now.at(-1)!.length : start;
      const heldPart = now.length < run.length;
      if (heldPart) this.held = true;
      const held = pending.get(client);
      if (held) {
        // Filling the gap: must cover everything held, so none of it is ever applied from there.
        if (now.length > 0 && nowEnd < held.end) throw new Refused('malformed');
        // Adding to the held part: only after it.
        if (heldPart && now.length === 0 && start < held.end) throw new Refused('malformed');
      }
      this.byClient.set(client, now);
      for (const s of now) this.own.add(s);
    }
  }

  run(): void {
    for (const [client, structs] of this.byClient) {
      const state = this.stateOf(client);
      for (const s of structs) {
        if (!(s instanceof Y.Item)) continue; // GC and Skip add nothing
        if (s.id.clock + s.length <= state) continue; // the server has it: Yjs skips it
        const slot = this.slot(s);
        if (s.id.clock < state) this.checkOverlap(s, slot);
        this.check(s, slot);
      }
    }
  }

  private stateOf(client: number): number {
    let st = this.state.get(client);
    if (st === undefined) {
      st = this.doc.store.clients.has(client) ? Y.getState(this.doc.store, client) : 0;
      this.state.set(client, st);
    }
    return st;
  }

  /** Clock ranges Yjs holds as pending (from earlier updates), by client. */
  private pendingRanges(): Map<number, { end: number }> {
    const out = new Map<number, { end: number }>();
    const pending = this.doc.store.pendingStructs;
    if (!pending) return out;
    for (const s of Y.decodeUpdateV2(pending.update).structs) {
      const end = s.id.clock + s.length;
      const r = out.get(s.id.client);
      if (!r || r.end < end) out.set(s.id.client, { end });
    }
    return out;
  }

  /**
   * A struct starting below the server's clock: Yjs integrates the rest of it after the server's
   * item at the clock before, whatever its origin said. That item must sit where the struct
   * resolves to.
   */
  private checkOverlap(item: Y.Item, slot: Slot): void {
    const state = this.stateOf(item.id.client);
    const left = this.find(Y.createID(item.id.client, state - 1));
    if (!(left instanceof Y.Item) || this.own.has(left)) throw new Refused('malformed');
    if (slot.place.kind === 'gc') return; // Yjs collects it: nothing is kept
    const parent = this.declaredParent(item);
    if (parent === null) return; // collected
    if (left.parent !== parent || (left.parentSub ?? null) !== (slot.sub ?? null))
      throw new Refused('malformed');
  }

  /** The type Yjs takes as the item's parent (`getMissing`), from the server's items only. */
  private declaredParent(item: Y.Item): object | null {
    const neighbour = item.origin
      ? this.find(item.origin)
      : item.rightOrigin
        ? this.find(item.rightOrigin)
        : null;
    if (neighbour !== null) {
      if (neighbour === 'missing' || this.own.has(neighbour as Struct))
        throw new Refused('malformed');
      if (neighbour instanceof Y.GC) return null;
      if (!(neighbour instanceof Y.Item)) throw new Refused('malformed');
      return neighbour.parent as object;
    }
    const parent = item.parent as unknown;
    if (typeof parent === 'string') {
      const root = this.doc.share.get(parent);
      if (!root) throw new Refused('malformed');
      return root;
    }
    if (parent instanceof Y.ID) {
      const p = this.find(parent);
      if (p === 'missing' || this.own.has(p)) throw new Refused('malformed');
      if (p instanceof Y.GC) return null;
      if (!(p instanceof Y.Item) || !(p.content instanceof Y.ContentType)) return null;
      return p.content.type;
    }
    throw new Refused('malformed');
  }

  // ---- what may go where -----------------------------------------------------------------------

  private check(item: Y.Item, { place, sub }: Slot): void {
    const content = item.content;
    if (place.kind === 'gc') return;
    if (place.kind === 'root') {
      if (place.name !== DOCUMENT_FRAGMENT) throw new Refused('unexpected-root');
      if (content instanceof Y.ContentDeleted) return;
      if (sub !== null) throw new Refused('unexpected-type');
      this.childElement(content, this.model.root, 1);
      return;
    }
    if (content instanceof Y.ContentDeleted) return;
    if (place.kind === 'other') throw new Refused('unexpected-type');
    if (place.kind === 'element') {
      const node = this.model.nodes.get(place.name);
      if (!node) throw new Refused('unknown-node');
      if (sub !== null) {
        if (!(content instanceof Y.ContentAny) || content.arr.length !== 1)
          throw new Refused('invalid-attribute');
        if (!isValidAttribute(node.attributes, sub, content.arr[0]))
          throw new Refused('invalid-attribute');
        return;
      }
      if (content instanceof Y.ContentType && content.type.constructor === Y.XmlText) {
        if (!node.text) throw new Refused('misplaced-text');
        return;
      }
      this.childElement(content, node.children, place.depth + 1);
      return;
    }
    // Text.
    const node = place.element === null ? undefined : this.model.nodes.get(place.element);
    if (!node?.text) throw new Refused('misplaced-text');
    if (sub !== null) throw new Refused('unsupported-content');
    if (content instanceof Y.ContentString) return;
    if (content instanceof Y.ContentFormat) {
      const mark = markNameOfFormatKey(content.key);
      const rules = this.model.marks.get(mark);
      if (!rules) throw new Refused('unknown-mark');
      if (!node.marks.has(mark) || !isValidMarkValue(rules, content.value))
        throw new Refused('invalid-mark');
      return;
    }
    throw new Refused('unsupported-content');
  }

  private childElement(content: Y.Item['content'], allowed: ReadonlySet<string>, depth: number) {
    if (!(content instanceof Y.ContentType)) {
      throw new Refused(
        content instanceof Y.ContentString ? 'misplaced-text' : 'unsupported-content',
      );
    }
    const type = content.type;
    if (type.constructor !== Y.XmlElement) throw new Refused('unexpected-type');
    const name = (type as Y.XmlElement).nodeName;
    if (!this.model.nodes.has(name)) throw new Refused('unknown-node');
    if (!allowed.has(name)) throw new Refused('misplaced-node');
    if (depth > MAX_NESTING_DEPTH) throw new Refused('too-deep');
  }

  // ---- where things go -------------------------------------------------------------------------

  /** Where an item of the update goes (as Yjs's Item.getMissing decides). */
  private slot(item: Y.Item): Slot {
    const known = this.slotOf.get(item);
    if (known === 'resolving') throw new Refused('malformed');
    if (known) return known;
    this.slotOf.set(item, 'resolving');
    const slot = this.resolve(item);
    this.slotOf.set(item, slot);
    return slot;
  }

  private resolve(item: Y.Item): Slot {
    const left = item.origin ? this.find(item.origin) : null;
    const right = item.rightOrigin ? this.find(item.rightOrigin) : null;
    if (left === 'missing' || right === 'missing') throw new Refused('unknown-parent');
    if (left instanceof Y.GC || right instanceof Y.GC) return GC_SLOT;
    const parent = item.parent as unknown;
    if (typeof parent === 'string')
      return { place: { kind: 'root', name: parent }, sub: item.parentSub };
    if (parent instanceof Y.ID) {
      const p = this.find(parent);
      if (p === 'missing' || p instanceof Y.Skip) throw new Refused('unknown-parent');
      if (p instanceof Y.GC) return GC_SLOT;
      return { place: this.containerPlace(p), sub: item.parentSub };
    }
    if (parent !== null && parent !== undefined) throw new Refused('malformed');
    // No parent given: the left neighbour's, else the right one's (parent and key).
    const neighbour = left ?? right;
    if (!neighbour || neighbour instanceof Y.Skip) throw new Refused('unknown-parent');
    if (neighbour instanceof Y.GC) return GC_SLOT;
    if (this.own.has(neighbour)) return this.slot(neighbour);
    const outer = neighbour.parent;
    if (!(outer instanceof Y.AbstractType)) return GC_SLOT;
    return { place: this.typePlace(outer), sub: neighbour.parentSub };
  }

  /** The place inside a struct that is a shared type (the parent of other items). */
  private containerPlace(item: Y.Item): Place {
    if (this.own.has(item)) {
      const memo = this.asContainer.get(item);
      if (memo) return memo;
      const outer = this.slot(item);
      let p: Place;
      if (outer.place.kind === 'gc') p = GC_PLACE;
      else if (!(item.content instanceof Y.ContentType)) {
        if (item.content instanceof Y.ContentDeleted) p = GC_PLACE;
        else throw new Refused('unexpected-type');
      } else p = this.inside(item.content.type, outer.place, outer.sub);
      this.asContainer.set(item, p);
      return p;
    }
    if (item.content instanceof Y.ContentType) return this.typePlace(item.content.type);
    return GC_PLACE; // a deleted, collected type: Yjs discards what is put in it
  }

  /** The place inside a stored shared type. */
  private typePlace(type: Y.AbstractType<unknown>): Place {
    const item = type._item;
    if (item === null) {
      const name = Y.findRootTypeKey(type);
      return { kind: 'root', name };
    }
    const parent = item.parent;
    if (!(parent instanceof Y.AbstractType)) return GC_PLACE;
    return this.inside(type, this.typePlace(parent), item.parentSub);
  }

  /** The place inside `type`, which sits at `outer`. */
  private inside(type: Y.AbstractType<unknown>, outer: Place, parentSub?: string | null): Place {
    if (outer.kind === 'gc') return GC_PLACE;
    if (parentSub) return { kind: 'other' }; // a type stored as an attribute value
    if (type.constructor === Y.XmlElement) {
      const name = (type as Y.XmlElement).nodeName;
      const depth = outer.kind === 'element' ? outer.depth + 1 : 1;
      if (depth > MAX_NESTING_DEPTH + 1) throw new Refused('too-deep');
      return { kind: 'element', name, depth };
    }
    if (type.constructor === Y.XmlText) {
      return { kind: 'text', element: outer.kind === 'element' ? outer.name : null };
    }
    return { kind: 'other' };
  }

  // ---- finding structs -------------------------------------------------------------------------

  /**
   * The struct containing `id` as Yjs will see it: the server's item below the server's clock for
   * that client, else the update's struct integrated with it; 'missing' if neither (held clocks
   * included).
   */
  private find(id: Y.ID): Struct | 'missing' {
    const store = this.doc.store;
    if (id.clock < this.stateOf(id.client)) {
      try {
        return Y.getItem(store, id) as Struct;
      } catch {
        return 'missing';
      }
    }
    const own = this.byClient.get(id.client);
    if (own) {
      // A client's structs are in clock order: binary search.
      let lo = 0;
      let hi = own.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const s = own[mid]!;
        if (id.clock < s.id.clock) hi = mid - 1;
        else if (id.clock >= s.id.clock + s.length) lo = mid + 1;
        else return s instanceof Y.Skip ? 'missing' : s;
      }
    }
    return 'missing';
  }
}
