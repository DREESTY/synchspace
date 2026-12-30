/** Refused edits and lost access in the user's store (Phase 6 M4), on fake-indexeddb. */
import { DOCUMENT_FRAGMENT } from '@syncspace/shared/editor';
import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { LocalData, RETAIN_UNOPENED_MS } from './local-data';
import { plainText } from './refused';
import { LocalUserStore } from './user-store';

let factory: IDBFactory;
let clock: number;
beforeEach(() => {
  factory = new IDBFactory();
  clock = 1_700_000_000_000;
});
const open = async (userId = 'user-a') =>
  (await LocalUserStore.open({ factory, userId, create: () => true, now: () => clock }))!;
const ackOf = (doc: Y.Doc) => btoa(String.fromCharCode(...Y.encodeSnapshot(Y.snapshot(doc))));

/** A page loaded from the server ("Server text."), then edited here. */
async function editedPage(s: LocalUserStore, docId = 'd1', mine = ' Mine.', title = 'Plans') {
  const doc = new Y.Doc();
  const updates: Uint8Array[] = [];
  const p = new Y.XmlElement('paragraph');
  const t = new Y.XmlText('Server text.');
  p.push([t]);
  doc.getXmlFragment(DOCUMENT_FRAGMENT).push([p]);
  await s.appendUpdate(docId, 'w1', Y.encodeStateAsUpdate(doc), false, title);
  await s.recordAck(docId, ackOf(doc));
  doc.on('update', (u: Uint8Array) => updates.push(u));
  if (mine) {
    t.insert(t.length, mine);
    await s.appendUpdate(docId, 'w1', updates[0]!, true, title);
  }
  return { doc, text: t, updates };
}
const lost = { reason: 'not-found', workspaceId: 'w1' } as const;

async function rawBytes(s: LocalUserStore): Promise<string> {
  let all = '';
  for (const d of await s.listDocs())
    for (const u of (await s.loadDoc(d.docId))!.updates) all += new TextDecoder().decode(u);
  return all;
}

describe('refusing a page', () => {
  it('a saved copy is deleted; nothing is kept', async () => {
    const s = await open();
    await editedPage(s, 'd1', '');
    expect(await s.refuse('d1', lost)).toBe('none');
    expect(await s.listDocs()).toEqual([]);
    expect(await s.listSetAside()).toEqual([]);
    expect(await s.refuse('d1', lost)).toBe('none'); // idempotent
  });

  it('keeps only the user’s unsaved edits: the rest of the page leaves the device', async () => {
    const s = await open();
    await editedPage(s);
    expect(await s.refuse('d1', lost)).toBe('set-aside');
    expect(await s.loadDoc('d1')).toBeNull();
    const [entry] = await s.listSetAside();
    expect(entry).toMatchObject({
      pageId: 'd1',
      workspaceId: 'w1',
      title: 'Plans',
      reason: 'not-found',
      content: { exact: true, blocks: [{ runs: [' Mine.'], partial: true }] },
    });
    const raw = await rawBytes(s);
    expect(raw).toContain('Mine.');
    expect(raw).not.toContain('Server text');
    expect(await s.unsyncedCount()).toBe(1); // sign-out still warns about it
  });

  it('compaction keeps the server’s text and the user’s apart, so it still tells them apart', async () => {
    const s = await open();
    const { text, updates } = await editedPage(s);
    text.insert(text.length, ' More.');
    await s.appendUpdate('d1', 'w1', updates[1]!, true);
    // A colleague's text that arrived after the last acknowledgement.
    const theirs = new Y.Doc();
    const p = new Y.XmlElement('paragraph');
    p.push([new Y.XmlText('Server text, newer.')]);
    theirs.getXmlFragment(DOCUMENT_FRAGMENT).push([p]);
    await s.appendUpdate('d1', 'w1', Y.encodeStateAsUpdate(theirs), false);
    expect(await s.compact('d1')).toBe(4);
    expect(await s.compact('d1')).toBe(0);
    await s.refuse('d1', lost);
    expect(plainText((await s.listSetAside())[0]!.content)).toBe(' Mine. More.');
    expect(await rawBytes(s)).not.toContain('Server text');
  });

  it('takes what an open page has not stored yet', async () => {
    const s = await open();
    const { doc, text } = await editedPage(s);
    const sv = Y.encodeStateVector(doc);
    text.insert(text.length, ' Unstored.');
    await s.refuse('d1', {
      ...lost,
      reason: 'too-large',
      pending: Y.encodeStateAsUpdate(doc, sv),
      page: Y.encodeStateAsUpdate(doc),
    });
    expect(plainText((await s.listSetAside())[0]!.content)).toBe(' Mine. Unstored.');
  });

  it('two tabs refusing the same page at once keep the edits once', async () => {
    const [a, b] = [await open(), await open()];
    const { doc, updates } = await editedPage(a);
    const o = { ...lost, pending: updates[0]!, page: Y.encodeStateAsUpdate(doc) };
    const outcomes = await Promise.all([a.refuse('d1', o), b.refuse('d1', o)]);
    expect(outcomes.sort()).toEqual(['known', 'set-aside']);
    expect(await a.listSetAside()).toHaveLength(1);
  });

  it('two different refusals in the same millisecond are both kept', async () => {
    const [a, b] = [await open(), await open()];
    const one = await editedPage(a, 'other', ' One.');
    const two = await editedPage(a, 'other2', ' Two.');
    await Promise.all([
      a.refuse('d1', { ...lost, pending: one.updates[0]!, page: Y.encodeStateAsUpdate(one.doc) }),
      b.refuse('d1', { ...lost, pending: two.updates[0]!, page: Y.encodeStateAsUpdate(two.doc) }),
    ]);
    const kept = (await a.listSetAside()).map((e) => plainText(e.content)).sort();
    expect(kept).toEqual([' One.', ' Two.']);
  });

  it('does nothing when the page was stored again since the question was asked', async () => {
    const s = await open();
    const { text, updates } = await editedPage(s);
    const asked = (await s.listCopies())[0]!.revision;
    clock += 5;
    text.insert(0, 'New. ');
    await s.appendUpdate('d1', 'w1', updates[1]!, true);
    expect(await s.refuse('d1', { ...lost, unchangedSince: asked })).toBe('changed');
    expect((await s.loadDoc('d1'))!.updates).toHaveLength(3);
  });

  describe('a change is noticed whatever the clock and the size say', () => {
    const same = new Uint8Array([0, 0]); // a valid, empty Yjs update: always the same size
    const seen = async (s: LocalUserStore) => (await s.listCopies())[0]!;

    it('deleted and stored again: same time, row count and size', async () => {
      const s = await open();
      await s.appendUpdate('d1', 'w1', same, false);
      const before = await seen(s);
      await s.deleteDoc('d1', { discardUnsynced: false });
      await s.appendUpdate('d1', 'w1', same, false);
      const after = await seen(s);
      expect(after.record).toEqual(before.record); // nothing in the record tells them apart
      expect(await s.refuse('d1', { ...lost, unchangedSince: before.revision })).toBe('changed');
      expect(await s.refuse('d1', { ...lost, unchangedSince: after.revision })).toBe('none');
    });

    it('stored again with the clock set back', async () => {
      const s = await open();
      await s.appendUpdate('d1', 'w1', same, false);
      const { revision } = await seen(s);
      clock -= 5;
      await s.appendUpdate('d1', 'w1', same, false);
      expect(await s.refuse('d1', { ...lost, unchangedSince: revision })).toBe('changed');
    });

    it('two tabs at the same moment: the later one sees what the earlier did', async () => {
      const a = await open();
      const b = await open();
      await a.appendUpdate('d1', 'w1', same, false);
      const first = (await seen(a)).revision;
      const [, outcome] = await Promise.all([
        b.appendUpdate('d1', 'w1', same, true),
        a.refuse('d1', { ...lost, unchangedSince: first }),
      ]);
      expect(outcome).toBe('changed');
      expect((await a.loadDoc('d1'))!.updates).toHaveLength(2);

      const second = (await seen(a)).revision;
      const [gone] = await Promise.all([
        a.refuse('d1', { ...lost, unchangedSince: second }),
        b.appendUpdate('d1', 'w1', same, true),
      ]);
      expect(gone).not.toBe('changed');
      expect((await a.loadDoc('d1'))!.updates).toHaveLength(1); // stored after: not touched
    });

    it('other pages, reading and acknowledgements are not a change', async () => {
      const s = await open();
      await s.appendUpdate('d1', 'w1', same, false);
      const { revision } = await seen(s);
      await s.appendUpdate('d2', 'w1', same, false);
      await s.touchDoc('d1');
      await s.loadDoc('d1');
      expect((await seen(s)).revision).toEqual(revision);
      expect(await s.refuse('d1', { ...lost, unchangedSince: revision })).toBe('none');
    });
  });

  it('a whole copy set aside earlier is reduced to the user’s edits', async () => {
    const s = await open();
    await editedPage(s);
    const id = (await s.setAside('d1'))!;
    expect(plainText((await s.listSetAside())[0]!.content)).toBe(' Mine.');
    expect(await rawBytes(s)).toContain('Server text');
    expect(await s.refuse('d1', { ...lost, from: id })).toBe('set-aside');
    expect(await rawBytes(s)).not.toContain('Server text');
    expect((await s.listSetAside()).map((e) => plainText(e.content))).toEqual([' Mine.']);
  });
});

describe('letting go', () => {
  it('only what is named goes, twice is fine, and a page’s own copy can’t be deleted this way', async () => {
    const s = await open();
    await editedPage(s, 'd1');
    await editedPage(s, 'd2');
    await editedPage(s, 'd3');
    await s.refuse('d1', lost);
    await s.refuse('d2', lost);
    const id = (await s.listSetAside()).find((e) => e.pageId === 'd1')!.id;
    await s.dismissSetAside(id);
    await s.dismissSetAside(id);
    await s.dismissSetAside('d3');
    expect((await s.listSetAside()).map((e) => e.pageId)).toEqual(['d2']);
    expect(await s.loadDoc('d3')).not.toBeNull();
  });

  it('dismissed edits are still recognised, and don’t come back', async () => {
    const s = await open();
    const { updates, doc } = await editedPage(s);
    await s.refuse('d1', lost);
    await s.dismissSetAside((await s.listSetAside())[0]!.id);
    expect(await s.refusedBefore('d1', updates[0]!, clock + 1)).toBe('not-found');
    const again = { ...lost, pending: updates[0]!, page: Y.encodeStateAsUpdate(doc) };
    expect(await s.refuse('d1', again)).toBe('known');
    expect(await s.listSetAside()).toEqual([]);
  });
});

describe('users and retention', () => {
  const tab = () =>
    new LocalData({ factory: () => factory, now: () => clock, sessionPresent: () => true });

  it('one user’s set-aside edits are not another’s', async () => {
    const a = await open('user-a');
    await editedPage(a);
    await a.refuse('d1', lost);
    a.close();
    const t = tab();
    t.setSignedIn('user-b');
    await expect(t.storeFor('user-a', { create: false })).rejects.toMatchObject({ kind: 'closed' });
    expect(await (await t.storeFor('user-b', { create: true }))!.listSetAside()).toEqual([]);
  });

  it('no age deletes them: 30 days, 90 days, 10 years, swept by several tabs at once', async () => {
    const a = await open('user-a');
    await editedPage(a);
    await a.refuse('d1', lost);
    a.close();
    for (const days of [31, 91, 3650]) {
      clock = 1_700_000_000_000 + days * 86_400_000;
      expect(await Promise.all([tab().sweep('user-b'), tab().sweep('user-b')])).toEqual([[], []]);
    }
    expect(await (await open('user-a')).listSetAside()).toHaveLength(1);
  });

  it('sign-out keeps them unless the user agreed to discard', async () => {
    const a = await open('user-a');
    await editedPage(a);
    await a.refuse('d1', lost);
    a.close();
    expect(await tab().signOut('user-a', { discardUnsynced: false })).toBe('kept-unsynced');
    expect(await tab().signOut('user-a', { discardUnsynced: true })).toBe('deleted');
  });

  it('a sweep never deletes a store its owner opened, or wrote to, meanwhile', async () => {
    const a = await open('user-a');
    await editedPage(a, 'd1', '');
    const cutoff = clock;
    clock += RETAIN_UNOPENED_MS + 10;
    const sweeping = await open('user-a'); // another tab's sweep has it open
    await a.markOpened();
    expect(await sweeping.markDeleting({ discardUnsynced: false, unopenedSince: cutoff })).toBe(
      'in-use',
    );
    await editedPage(a, 'd2');
    expect(await sweeping.markDeleting({ discardUnsynced: false })).toBe('unsynced');
    expect((await a.readState()).deleting).toBe(false);
  });

  it('once deletion is decided, opening does not undo it', async () => {
    const a = await open('user-a');
    expect(await a.markDeleting({ discardUnsynced: false })).toBe('marked');
    expect(await a.markOpened()).toBe(false);
    expect((await a.readState()).deleting).toBe(true);
  });
});
