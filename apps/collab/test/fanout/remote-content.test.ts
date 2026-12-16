import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import type { Verdict } from '../../src/content/validate-update.js';
import { validateUpdate } from '../../src/content/validate-update.js';
import {
  DEFAULT_REMOTE_LIMITS,
  deletesAhead,
  type DropReason,
  RemoteContent,
  type RemoteContentOptions,
} from '../../src/fanout/remote-content.js';
import { documentContentModel } from '@syncspace/shared/editor';

/**
 * The deferral queue and quarantine for content received from other instances (M2c, spec §4.3):
 * V4 (memory caps), V5 (CPU budget), V6 (invalid content never lands), with the real validator
 * where the content matters and a scripted one where only the queue's rules do.
 */

const model = documentContentModel();
const ROOM = 'room-1';

interface Harness {
  remote: RemoteContent;
  doc: Y.Doc;
  applied: Uint8Array[];
  syncs: [string, DropReason][];
  quarantined: [string, string][];
  clock: { t: number };
}

function harness(
  opts: Partial<RemoteContentOptions> & { verdicts?: (u: Uint8Array) => Verdict } = {},
): Harness {
  const doc = new Y.Doc();
  const applied: Uint8Array[] = [];
  const syncs: [string, DropReason][] = [];
  const quarantined: [string, string][] = [];
  const clock = { t: 0 };
  const remote = new RemoteContent({
    validate: opts.verdicts ? (_d, u) => opts.verdicts!(u) : (d, u) => validateUpdate(d, u, model),
    apply: (_room, d, u) => {
      Y.applyUpdate(d, u);
      applied.push(u);
    },
    requestSync: (room, reason) => syncs.push([room, reason]),
    onQuarantine: (sender, reason) => quarantined.push([sender, reason]),
    now: () => clock.t,
    nextTurn: (fn) => fn(), // each call a turn of its own, unless a test says otherwise
    ...opts,
  });
  return { remote, doc, applied, syncs, quarantined, clock };
}

/** A paragraph (from client `client`) and, separately, text inside it. */
function parentAndChild(client: number, text = 'child'): { parent: Uint8Array; child: Uint8Array } {
  const d = new Y.Doc();
  d.clientID = client;
  d.getXmlFragment('default').insert(0, [new Y.XmlElement('paragraph')]);
  const parent = Y.encodeStateAsUpdate(d);
  const sv = Y.encodeStateVector(d);
  const c = new Y.Doc();
  c.clientID = client + 1;
  Y.applyUpdate(c, parent);
  (c.getXmlFragment('default').get(0) as Y.XmlElement).insert(0, [new Y.XmlText(text)]);
  return { parent, child: Y.encodeStateAsUpdate(c, sv) };
}

function texts(doc: Y.Doc): string {
  return doc.getXmlFragment('default').toString();
}

describe('remote content: apply, defer, refuse', () => {
  it('applies valid content at once', () => {
    const h = harness();
    const { parent } = parentAndChild(10);
    expect(h.remote.receive(ROOM, h.doc, 's1', parent)).toBe('applied');
    expect(texts(h.doc)).toBe('<paragraph></paragraph>');
  });

  it('V1: defers an update whose parent is not here, and applies it once the parent is', () => {
    const h = harness();
    const { parent, child } = parentAndChild(20);
    expect(h.remote.receive(ROOM, h.doc, 's2', child)).toBe('deferred');
    expect(texts(h.doc)).toBe(''); // not applied, not even held by Yjs
    expect(h.doc.store.pendingStructs).toBeNull();
    expect(h.remote.pending(ROOM)).toBe(1);
    expect(h.remote.receive(ROOM, h.doc, 's1', parent)).toBe('applied');
    h.remote.recheck(ROOM, h.doc);
    expect(texts(h.doc)).toBe('<paragraph>child</paragraph>');
    expect(h.remote.pending(ROOM)).toBe(0);
    expect(h.remote.stats()).toEqual({ entries: 0, bytes: 0, documents: 0, quarantined: 0 });
  });

  it("keeps one sender's order: its later updates wait behind its waiting one", () => {
    const h = harness();
    const { parent, child } = parentAndChild(30);
    // The same sender sends the child, then more content of its own that needs nothing.
    const own = new Y.Doc();
    own.clientID = 99;
    own.getXmlFragment('default').insert(0, [new Y.XmlElement('paragraph')]);
    const later = Y.encodeStateAsUpdate(own);
    expect(h.remote.receive(ROOM, h.doc, 'sx', child)).toBe('deferred');
    expect(h.remote.receive(ROOM, h.doc, 'sx', later)).toBe('deferred'); // valid, but waits
    expect(h.remote.pending(ROOM)).toBe(2);
    h.remote.receive(ROOM, h.doc, 'sy', parent);
    h.remote.recheck(ROOM, h.doc);
    expect(h.remote.pending(ROOM)).toBe(0);
    expect(h.applied).toHaveLength(3);
    expect(h.quarantined).toEqual([]);
  });

  it('V6: content a rule forbids is refused and its sender quarantined, deferred or not', () => {
    const h = harness();
    const bad = new Y.Doc();
    bad.getXmlFragment('default').insert(0, [new Y.XmlElement('script')]);
    expect(h.remote.receive(ROOM, h.doc, 'evil', Y.encodeStateAsUpdate(bad))).toBe('refused');
    expect(h.quarantined).toEqual([['evil', 'unknown-node']]);
    expect(h.remote.isQuarantined('evil')).toBe(true);
    expect(texts(h.doc)).toBe('');
    expect(h.remote.stats().quarantined).toBe(1);
  });

  it('V6: forbidden content behind its sender’s waiting update is refused at once', () => {
    const h = harness();
    const { child } = parentAndChild(40);
    const bad = new Y.Doc();
    bad.getXmlFragment('default').insert(0, [new Y.XmlElement('script')]);
    expect(h.remote.receive(ROOM, h.doc, 'evil', child)).toBe('deferred');
    expect(h.remote.receive(ROOM, h.doc, 'evil', Y.encodeStateAsUpdate(bad))).toBe('refused');
    // Quarantine removes the sender's waiting entries too.
    expect(h.remote.pending(ROOM)).toBe(0);
    expect(h.remote.stats().bytes).toBe(0);
  });

  it('V6: a deferred update refused once its parent arrives quarantines its sender', () => {
    let parentHere = false;
    const h = harness({
      verdicts: () =>
        parentHere
          ? { ok: false, reason: 'misplaced-text' }
          : { ok: false, reason: 'unknown-parent' },
    });
    expect(h.remote.receive(ROOM, h.doc, 's2', Uint8Array.of(1))).toBe('deferred');
    parentHere = true;
    h.remote.recheck(ROOM, h.doc);
    expect(h.quarantined).toEqual([['s2', 'misplaced-text']]);
    expect(h.remote.pending(ROOM)).toBe(0);
  });

  it("a sender's later update is not tried while its earlier one still waits", () => {
    const tried: number[] = [];
    let ready = false;
    const h = harness({
      verdicts: (u) => {
        tried.push(u[0]!);
        return u[0] === 1 && !ready ? { ok: false, reason: 'unknown-parent' } : { ok: true };
      },
    });
    expect(h.remote.receive(ROOM, h.doc, 's', Uint8Array.of(1))).toBe('deferred');
    expect(h.remote.receive(ROOM, h.doc, 's', Uint8Array.of(2))).toBe('deferred');
    tried.length = 0;
    h.remote.recheck(ROOM, h.doc);
    expect(tried).toEqual([1]); // 2 is skipped: it must not overtake 1
    ready = true;
    h.remote.recheck(ROOM, h.doc);
    expect(tried).toEqual([1, 1, 2]);
    expect(h.remote.pending(ROOM)).toBe(0);
  });

  it("quarantine removes only that sender's entries, wherever they are", () => {
    const h = harness({
      verdicts: (u) =>
        u[0] === 9
          ? { ok: false, reason: 'unknown-node' }
          : { ok: false, reason: 'unknown-parent' },
    });
    h.remote.receive('r1', h.doc, 'bad', Uint8Array.of(1));
    h.remote.receive('r1', h.doc, 'good', Uint8Array.of(2));
    h.remote.receive('r2', h.doc, 'good', Uint8Array.of(3));
    expect(h.remote.receive('r3', h.doc, 'bad', Uint8Array.of(9))).toBe('refused');
    expect(h.remote.pending('r1')).toBe(1);
    expect(h.remote.pending('r2')).toBe(1);
    expect(h.remote.stats()).toMatchObject({ entries: 2, bytes: 2, documents: 2 });
  });

  it('a structural verdict behind a waiting update waits (it may be an artefact of order)', () => {
    let calls = 0;
    const h = harness({
      verdicts: () =>
        ++calls === 1
          ? { ok: false, reason: 'unknown-parent' }
          : { ok: false, reason: 'malformed' },
    });
    expect(h.remote.receive(ROOM, h.doc, 's', Uint8Array.of(1))).toBe('deferred');
    expect(h.remote.receive(ROOM, h.doc, 's', Uint8Array.of(2))).toBe('deferred');
    expect(h.quarantined).toEqual([]);
  });

  it('D2: a held part (past a gap in a client’s clocks) is never applied: it waits, whole', () => {
    const h = harness();
    const d = new Y.Doc();
    d.clientID = 600;
    const ups: Uint8Array[] = [];
    d.on('update', (u: Uint8Array) => ups.push(u));
    d.transact(() => {
      const p = new Y.XmlElement('paragraph');
      p.insert(0, [new Y.XmlText('a')]);
      d.getXmlFragment('default').insert(0, [p]);
    });
    d.transact(() => {
      const s = new Y.XmlElement('script'); // forbidden, but after the gap: unchecked if held
      d.getXmlFragment('default').insert(1, [s]);
    });
    const [filler, heldPart] = ups;
    expect(validateUpdate(new Y.Doc(), heldPart!, model)).toEqual({ ok: true, held: true });
    expect(h.remote.receive(ROOM, h.doc, 'k', heldPart!)).toBe('deferred');
    expect(h.doc.store.pendingStructs).toBeNull(); // not in the document, so never sent on
    expect(h.applied).toHaveLength(0);
    // Its gap filled, it is checked whole: refused, and its sender quarantined.
    expect(h.remote.receive(ROOM, h.doc, 'f', filler!)).toBe('applied');
    h.remote.recheck(ROOM, h.doc);
    expect(texts(h.doc)).toBe('<paragraph>a</paragraph>');
    expect(h.quarantined).toEqual([['k', 'unknown-node']]);
  });

  it('D1: malformed is dropped and caught up, never a quarantine (it can depend on local state)', () => {
    let first = true;
    const h = harness({
      verdicts: () => {
        if (first) {
          first = false;
          return { ok: false, reason: 'malformed' };
        }
        return { ok: false, reason: 'unknown-parent' };
      },
    });
    expect(h.remote.receive(ROOM, h.doc, 's', Uint8Array.of(1))).toBe('dropped');
    expect(h.syncs).toEqual([[ROOM, 'malformed']]);
    expect(h.quarantined).toEqual([]);
    // Deferred, then malformed once re-checked: dropped the same way.
    expect(h.remote.receive(ROOM, h.doc, 's', Uint8Array.of(2))).toBe('deferred');
    const g = harness({ verdicts: () => ({ ok: false, reason: 'malformed' }) });
    (g.remote as unknown as { queues: unknown }).queues = (
      h.remote as unknown as { queues: unknown }
    ).queues;
    (g.remote as unknown as { senderBytes: unknown }).senderBytes = (
      h.remote as unknown as { senderBytes: unknown }
    ).senderBytes;
    (g.remote as unknown as { totalBytes: number }).totalBytes = 1;
    g.remote.recheck(ROOM, g.doc);
    expect(g.remote.pending(ROOM)).toBe(0);
    expect(g.syncs).toEqual([[ROOM, 'malformed']]);
    expect(g.quarantined).toEqual([]);
  });

  it('R1: a catch-up diff never waits behind its sender’s held update; it unblocks it', () => {
    const h = harness();
    const p = new Y.Doc();
    p.clientID = 610;
    const ups: Uint8Array[] = [];
    p.on('update', (u: Uint8Array) => ups.push(u));
    p.getXmlFragment('default').insert(0, [new Y.XmlElement('paragraph')]);
    (p.getXmlFragment('default').get(0) as Y.XmlElement).insert(0, [new Y.XmlText('ab')]);
    // The first update was lost: the live one is held here, so it waits.
    expect(h.remote.receive(ROOM, h.doc, 'P', ups[1]!)).toBe('deferred');
    // P's catch-up reply (everything beyond our state vector) applies at once, not behind it.
    const reply = Y.encodeStateAsUpdate(p, Y.encodeStateVector(h.doc));
    expect(h.remote.receive(ROOM, h.doc, 'P', reply, { complete: true })).toBe('applied');
    expect(texts(h.doc)).toBe('<paragraph>ab</paragraph>');
    // The waiting one is now old news: re-checked, applied (a no-op), the queue empty.
    h.remote.recheck(ROOM, h.doc);
    expect(h.remote.pending(ROOM)).toBe(0);
    // A plain update in the same position still waits (its sender's order is kept).
    expect(h.remote.receive(ROOM, h.doc, 'Q', parentAndChild(620).child)).toBe('deferred');
    expect(h.remote.receive(ROOM, h.doc, 'Q', Y.encodeStateAsUpdate(p))).toBe('deferred');
    // A complete diff that must wait (it refers to another sender's item) isn't blocked in a re-check.
    const { parent, child } = parentAndChild(630);
    expect(h.remote.receive(ROOM, h.doc, 'Q', child, { complete: true })).toBe('deferred');
    expect(h.remote.receive(ROOM, h.doc, 'R', parent)).toBe('applied');
    h.remote.recheck(ROOM, h.doc);
    expect(texts(h.doc)).toContain('child');
  });

  it('R3: deletions of items not here yet wait for them (Yjs would keep them pending)', () => {
    const h = harness();
    const author = new Y.Doc();
    author.clientID = 640;
    author.getXmlFragment('default').insert(0, [new Y.XmlElement('paragraph')]);
    const created = Y.encodeStateAsUpdate(author);
    const before = Y.encodeStateVector(author);
    author.getXmlFragment('default').delete(0, 1);
    const deletion = Y.encodeStateAsUpdate(author, before); // only a delete set
    expect(deletesAhead(h.doc, deletion)).toBe(true);
    expect(h.remote.receive(ROOM, h.doc, 'D', deletion)).toBe('deferred');
    expect(h.doc.store.pendingDs).toBeNull();
    expect(h.remote.receive(ROOM, h.doc, 'C', created)).toBe('applied');
    expect(deletesAhead(h.doc, deletion)).toBe(false);
    h.remote.recheck(ROOM, h.doc);
    expect(h.doc.getXmlFragment('default').length).toBe(0);
    expect(h.remote.pending(ROOM)).toBe(0);
    // An update deleting its own new item is complete in itself.
    const own = new Y.Doc();
    own.clientID = 650;
    const ups: Uint8Array[] = [];
    own.on('update', (u: Uint8Array) => ups.push(u));
    own.transact(() => {
      own.getXmlFragment('default').insert(0, [new Y.XmlElement('paragraph')]);
      own.getXmlFragment('default').delete(0, 1);
    });
    expect(deletesAhead(h.doc, ups[0]!)).toBe(false);
    expect(deletesAhead(h.doc, Uint8Array.of(1, 2))).toBe(false); // not decodable: verdict decides
  });

  it('D4: quarantine ends after its time (sender ids are not secret)', () => {
    const h = harness({
      verdicts: () => ({ ok: false, reason: 'unknown-node' }),
      limits: { quarantineMs: 1_000 },
    });
    h.remote.receive(ROOM, h.doc, 'x', Uint8Array.of(1));
    expect(h.remote.isQuarantined('x')).toBe(true);
    h.clock.t = 999;
    expect(h.remote.isQuarantined('x')).toBe(true);
    h.clock.t = 1_000;
    expect(h.remote.isQuarantined('x')).toBe(false);
    expect(h.remote.stats().quarantined).toBe(0);
    h.remote.receive(ROOM, h.doc, 'x', Uint8Array.of(2)); // refused again: a new alert
    expect(h.quarantined).toHaveLength(2);
  });

  it('stores the same bytes once (duplicates)', () => {
    const h = harness();
    const { child } = parentAndChild(60);
    expect(h.remote.receive(ROOM, h.doc, 'a', child)).toBe('deferred');
    expect(h.remote.receive(ROOM, h.doc, 'b', child)).toBe('duplicate');
    expect(h.remote.pending(ROOM)).toBe(1);
  });

  it('an apply that throws is reported, and a re-check goes on past it', () => {
    let valid = true;
    let failures = 2;
    const h = harness({
      verdicts: () => (valid ? { ok: true } : { ok: false, reason: 'unknown-parent' }),
      apply: () => {
        if (failures-- > 0) throw new Error('yjs');
      },
    });
    expect(h.remote.receive(ROOM, h.doc, 's', Uint8Array.of(1))).toBe('apply-failed');
    valid = false;
    expect(h.remote.receive(ROOM, h.doc, 't', Uint8Array.of(2))).toBe('deferred');
    expect(h.remote.receive(ROOM, h.doc, 'u', Uint8Array.of(3))).toBe('deferred');
    valid = true;
    h.remote.recheck(ROOM, h.doc); // t's apply throws (dropped), u's succeeds
    expect(h.remote.pending(ROOM)).toBe(0);
    expect(failures).toBe(-1);
  });

  it('forget() drops a closed document’s queue and its bytes', () => {
    const h = harness();
    const { child } = parentAndChild(70);
    h.remote.receive(ROOM, h.doc, 's', child);
    h.remote.forget(ROOM);
    h.remote.forget('never-seen');
    expect(h.remote.stats()).toEqual({ entries: 0, bytes: 0, documents: 0, quarantined: 0 });
    h.remote.recheck(ROOM, h.doc); // nothing queued: nothing to do
  });
});

describe('V4: memory caps on the deferral queue', () => {
  const waiting = (): Verdict => ({ ok: false, reason: 'unknown-parent' });
  const bytes = (n: number, fill: number) => new Uint8Array(n).fill(fill);

  it('entries per document: the queue is dropped and a catch-up requested', () => {
    const h = harness({ verdicts: waiting, limits: { maxEntriesPerDocument: 3 } });
    for (let i = 0; i < 3; i++) {
      expect(h.remote.receive(ROOM, h.doc, `s${i}`, bytes(10, i))).toBe('deferred');
    }
    expect(h.remote.receive(ROOM, h.doc, 's9', bytes(10, 9))).toBe('dropped');
    expect(h.syncs).toEqual([[ROOM, 'entries']]);
    expect(h.remote.stats()).toEqual({ entries: 0, bytes: 0, documents: 0, quarantined: 0 });
  });

  it('bytes per document: same, and a single update over the cap is never queued', () => {
    const h = harness({ verdicts: waiting, limits: { maxBytesPerDocument: 100 } });
    expect(h.remote.receive(ROOM, h.doc, 'a', bytes(101, 1))).toBe('dropped');
    expect(h.syncs).toEqual([[ROOM, 'bytes']]);
    expect(h.remote.receive(ROOM, h.doc, 'a', bytes(60, 2))).toBe('deferred');
    expect(h.remote.receive(ROOM, h.doc, 'b', bytes(60, 3))).toBe('dropped');
    expect(h.syncs).toEqual([
      [ROOM, 'bytes'],
      [ROOM, 'bytes'],
    ]);
  });

  it('bytes per sender: that sender’s newest update is dropped, others go on', () => {
    const h = harness({ verdicts: waiting, limits: { maxBytesPerSender: 100 } });
    expect(h.remote.receive('r1', h.doc, 'greedy', bytes(80, 1))).toBe('deferred');
    expect(h.remote.receive('r2', h.doc, 'greedy', bytes(30, 2))).toBe('dropped');
    expect(h.remote.receive('r2', h.doc, 'honest', bytes(30, 3))).toBe('deferred');
    expect(h.syncs).toEqual([['r2', 'sender']]); // what was lost there is caught up
  });

  it('bytes for the whole instance: the oldest document queue is dropped first', () => {
    const h = harness({
      verdicts: waiting,
      limits: { maxBytesTotal: 100, maxBytesPerDocument: 100, maxBytesPerSender: 1000 },
    });
    h.clock.t = 1;
    h.remote.receive('old', h.doc, 'a', bytes(60, 1));
    h.clock.t = 2;
    h.remote.receive('new', h.doc, 'b', bytes(30, 2));
    h.clock.t = 3;
    expect(h.remote.receive('third', h.doc, 'c', bytes(30, 3))).toBe('deferred');
    expect(h.syncs).toEqual([['old', 'total']]);
    expect(h.remote.stats().bytes).toBe(60);
    // One bigger than the whole budget can't be made room for.
    const tiny = harness({ verdicts: waiting, limits: { maxBytesTotal: 10 } });
    expect(tiny.remote.receive('r', tiny.doc, 'a', bytes(11, 1))).toBe('dropped');
    expect(tiny.syncs).toEqual([['r', 'total']]);
  });

  it('age: entries older than the limit drop their queue at the next expiry pass', () => {
    const h = harness({ verdicts: waiting, limits: { maxAgeMs: 1_000 } });
    h.remote.receive(ROOM, h.doc, 'a', bytes(5, 1));
    h.clock.t = 1_000;
    h.remote.expire();
    expect(h.remote.pending(ROOM)).toBe(1);
    h.clock.t = 1_001;
    h.remote.expire();
    expect(h.remote.pending(ROOM)).toBe(0);
    expect(h.syncs).toEqual([[ROOM, 'expired']]);
  });

  it('the defaults are the spec’s', () => {
    expect(DEFAULT_REMOTE_LIMITS).toEqual({
      maxEntriesPerDocument: 256,
      maxBytesPerDocument: 8 * 1024 * 1024,
      maxBytesPerSender: 16 * 1024 * 1024,
      maxBytesTotal: 64 * 1024 * 1024,
      maxAgeMs: 10_000,
      passBudgetMs: 20,
      overBudgetMs: 5_000,
      maxQuarantined: 1_024,
      quarantineMs: 300_000,
    });
  });

  it('the quarantine list is bounded (oldest sender forgotten)', () => {
    const h = harness({
      verdicts: () => ({ ok: false, reason: 'unknown-node' }),
      limits: { maxQuarantined: 2 },
    });
    for (const s of ['a', 'b', 'c']) h.remote.receive(ROOM, h.doc, s, Uint8Array.of(1));
    h.remote.receive(ROOM, h.doc, 'c', Uint8Array.of(2)); // already quarantined: no new alert
    expect(h.quarantined.map(([s]) => s)).toEqual(['a', 'b', 'c', 'c'].slice(0, 3));
    expect(h.remote.isQuarantined('a')).toBe(false);
    expect(h.remote.isQuarantined('c')).toBe(true);
  });
});

describe('V5: CPU budget of re-check passes', () => {
  it('a pass stops at its budget; over budget for long enough, the queue is dropped', () => {
    const clock = { t: 0 };
    let parentHere = false;
    const h = harness({
      now: () => clock.t,
      verdicts: (u) => {
        clock.t += 15; // each validation "takes" 15 ms
        return parentHere || u[0] === 0 ? { ok: true } : { ok: false, reason: 'unknown-parent' };
      },
      limits: { passBudgetMs: 20, overBudgetMs: 200 },
    });
    for (let i = 1; i <= 5; i++) h.remote.receive(ROOM, h.doc, `s${i}`, Uint8Array.of(i));
    expect(h.remote.pending(ROOM)).toBe(5);
    h.remote.recheck(ROOM, h.doc); // budget runs out after 2 validations
    expect(h.remote.pending(ROOM)).toBe(5);
    clock.t += 50;
    h.remote.recheck(ROOM, h.doc);
    expect(h.remote.pending(ROOM)).toBe(5);
    clock.t += 100;
    h.remote.recheck(ROOM, h.doc); // over budget for > 200 ms in a row: dropped
    expect(h.remote.pending(ROOM)).toBe(0);
    expect(h.syncs).toEqual([[ROOM, 'over-budget']]);
    // Within budget, the over-budget streak is reset.
    parentHere = false;
    const g = harness({
      now: () => clock.t,
      verdicts: () => {
        clock.t += 15;
        return parentHere ? { ok: true } : { ok: false, reason: 'unknown-parent' };
      },
      limits: { passBudgetMs: 20, overBudgetMs: 100 },
    });
    for (let i = 1; i <= 3; i++) g.remote.receive(ROOM, g.doc, `s${i}`, Uint8Array.of(i));
    g.remote.recheck(ROOM, g.doc); // over budget
    g.remote.forget(ROOM);
    g.remote.receive(ROOM, g.doc, 'z', Uint8Array.of(7));
    g.remote.recheck(ROOM, g.doc); // one entry: within budget
    expect(g.remote.pending(ROOM)).toBe(1);
    parentHere = true;
    g.remote.recheck(ROOM, g.doc);
    expect(g.remote.pending(ROOM)).toBe(0);
  });

  it('D8: all documents share one budget per event-loop turn', () => {
    const clock = { t: 0 };
    const turns: (() => void)[] = [];
    let validations = 0;
    const h = harness({
      now: () => clock.t,
      nextTurn: (fn) => turns.push(fn),
      verdicts: () => {
        clock.t += 15;
        validations++;
        return { ok: false, reason: 'unknown-parent' };
      },
      limits: { passBudgetMs: 20 },
    });
    for (const room of ['r1', 'r2', 'r3']) {
      h.remote.receive(room, h.doc, `s-${room}`, Uint8Array.of(room.length, room.charCodeAt(1)));
    }
    validations = 0;
    h.remote.recheck('r1', h.doc); // 15 ms spent, 5 left: one more validation may start
    h.remote.recheck('r2', h.doc); // 30 ms spent: the turn's budget is gone
    expect(h.remote.recheck('r3', h.doc)).toBe(true); // nothing left this turn: try again
    expect(validations).toBe(2);
    expect(turns).toHaveLength(1); // one reset scheduled
    turns[0]!();
    h.remote.recheck('r3', h.doc);
    expect(validations).toBe(3);
  });

  it('measures real validation of worst-case updates (recorded for M5)', () => {
    const times: number[] = [];
    const h = harness({ onValidate: (ms) => times.push(ms), now: () => performance.now() });
    // ~1 MiB of marked text in many paragraphs.
    const d = new Y.Doc();
    const frag = d.getXmlFragment('default');
    for (let i = 0; i < 200; i++) {
      const p = new Y.XmlElement('paragraph');
      const t = new Y.XmlText();
      t.insert(0, 'x'.repeat(5_000), { bold: {}, italic: {} });
      p.insert(0, [t]);
      frag.insert(frag.length, [p]);
    }
    const big = Y.encodeStateAsUpdate(d);
    expect(big.byteLength).toBeGreaterThan(1_000_000);
    expect(h.remote.receive(ROOM, h.doc, 'peer', big)).toBe('applied');
    expect(times).toHaveLength(1);
    console.log(`V5: validating a ${big.byteLength}-byte update took ${times[0]!.toFixed(1)} ms`);
  });
});
