import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { HeldEdits } from './held-edits';
import { LocalUserStore } from './user-store';

const edit = (text: string) => {
  const d = new Y.Doc();
  d.getText('t').insert(0, text);
  return Y.encodeStateAsUpdate(d);
};
const textOf = (...updates: Uint8Array[]) => {
  const d = new Y.Doc();
  for (const u of updates) Y.applyUpdate(d, u);
  return d.getText('t').toString();
};
const leaving = () => {
  const e = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(e);
  return e.defaultPrevented;
};

describe('HeldEdits', () => {
  it('gives edits back only to the user who made them, once', () => {
    const h = new HeldEdits();
    h.hold('a', 'w', 'd', edit('one'));
    expect(h.take('b', 'd')).toBeNull();
    expect(textOf(h.take('a', 'd')!)).toBe('one');
    expect(h.take('a', 'd')).toBeNull();
  });

  it('merges a page’s edits; releasing an older entry keeps the newer one', () => {
    const h = new HeldEdits();
    const first = h.hold('a', 'w', 'd', edit('one'));
    h.hold('a', 'w', 'd', edit('two'));
    h.release('a', first);
    const both = textOf(h.take('a', 'd')!);
    expect(both).toContain('one');
    expect(both).toContain('two');
  });

  it('asks before the tab closes, exactly while something is held', () => {
    const h = new HeldEdits();
    expect(leaving()).toBe(false);
    h.hold('a', 'w', 'd', edit('one'));
    expect(leaving()).toBe(true);
    h.discard('a');
    expect(h.any()).toBe(false);
    expect(leaving()).toBe(false);
  });

  it('moves only the store owner’s edits into the store, and keeps what could not be written', async () => {
    const h = new HeldEdits();
    h.hold('a', 'w', 'd', edit('for a'));
    h.hold('b', 'w', 'd', edit('for b'));
    const store = (await LocalUserStore.open({
      factory: new IDBFactory(),
      userId: 'a',
      create: () => true,
    }))!;
    const append = vi.spyOn(store, 'appendUpdate').mockRejectedValueOnce(new Error('quota'));
    await expect(h.storeInto(store)).rejects.toThrow('quota');
    expect(h.any()).toBe(true);
    append.mockRestore();
    await h.storeInto(store);
    const doc = (await store.loadDoc('d'))!;
    expect(textOf(...doc.localUpdates)).toBe('for a');
    expect(doc.record.unsynced).toBe(true);
    expect(h.take('a', 'd')).toBeNull();
    expect(textOf(h.take('b', 'd')!)).toBe('for b');
    store.close();
  });

  it('counts edits as never stored only while that is certain', async () => {
    const h = new HeldEdits();
    const store = (await LocalUserStore.open({
      factory: new IDBFactory(),
      userId: 'a',
      create: () => true,
    }))!;
    const one = h.hold('a', 'w', 'd', edit('one'));
    expect(one.onlyHere).toBe(false); // not known yet
    const two = h.hold('a', 'w', 'd', edit('two'));
    h.neverStored(two);
    expect(two.onlyHere).toBe(false); // `one`, merged into it, may have been
    h.neverStored(one);
    h.neverStored(two);
    expect(two.onlyHere).toBe(true);

    const write = vi.spyOn(store, 'appendUpdate').mockRejectedValueOnce(new Error('full'));
    await expect(h.storeInto(store)).rejects.toThrow('full');
    expect(two.onlyHere).toBe(true);
    write.mockRestore();
    const storing = h.storeInto(store);
    expect(h.peek('a', 'd')!.onlyHere).toBe(false); // from the moment it is being written
    await storing;
    expect(two.onlyHere).toBe(false);
    expect(h.any()).toBe(false);
  });
});
