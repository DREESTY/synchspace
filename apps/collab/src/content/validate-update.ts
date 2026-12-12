import {
  type ContentModel,
  DOCUMENT_FRAGMENT,
  isValidAttribute,
  isValidMarkValue,
  markNameOfFormatKey,
  MAX_NESTING_DEPTH,
} from '@syncspace/shared/editor';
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

export type Verdict = { ok: true } | { ok: false; reason: Rejection };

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
    structs = Y.decodeUpdate(update).structs as Struct[];
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  try {
    new UpdateCheck(doc, structs, model).run();
    return { ok: true };
  } catch (e) {
    if (e instanceof Refused) return { ok: false, reason: e.reason };
    return { ok: false, reason: 'malformed' };
  }
}

class UpdateCheck {
  /** The update's own structs by client, in clock order. */
  private readonly byClient = new Map<number, Struct[]>();
  private readonly own = new Set<Struct>();
  /** Where each of the update's items goes (memo; also guards against cycles). */
  private readonly slotOf = new Map<Y.Item, Slot | 'resolving'>();
  /** What each of the update's type items is, as a container. */
  private readonly asContainer = new Map<Y.Item, Place>();

  constructor(
    private readonly doc: Y.Doc,
    private readonly structs: Struct[],
    private readonly model: ContentModel,
  ) {
    for (const s of structs) {
      this.own.add(s);
      const list = this.byClient.get(s.id.client);
      if (list) list.push(s);
      else this.byClient.set(s.id.client, [s]);
    }
  }

  run(): void {
    for (const s of this.structs) {
      if (!(s instanceof Y.Item)) continue; // GC and Skip add nothing
      this.check(s, this.slot(s));
    }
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

  /** The struct containing `id`: in the update, else in the server's copy; 'missing' if neither. */
  private find(id: Y.ID): Struct | 'missing' {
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
        else return s;
      }
    }
    const store = this.doc.store;
    if (!store.clients.has(id.client) || id.clock >= Y.getState(store, id.client)) return 'missing';
    try {
      return Y.getItem(store, id) as Struct;
    } catch {
      return 'missing';
    }
  }
}
