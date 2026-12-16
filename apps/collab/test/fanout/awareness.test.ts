import * as encoding from 'lib0/encoding';
import { describe, expect, it } from 'vitest';
import { Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { decodeAwareness, encodeAwareness, isStampedState } from '../../src/fanout/awareness.js';

const UID = '0190d7a4-5f3b-7c2e-9a1d-3b4c5d6e7f80';

function raw(entries: [number, number, string][], extra?: number): Uint8Array {
  const e = encoding.createEncoder();
  encoding.writeVarUint(e, entries.length);
  for (const [id, clock, json] of entries) {
    encoding.writeVarUint(e, id);
    encoding.writeVarUint(e, clock);
    encoding.writeVarString(e, json);
  }
  if (extra !== undefined) encoding.writeUint8(e, extra);
  return encoding.toUint8Array(e);
}

describe('remote presence (awareness) checks', () => {
  it('decodes what y-protocols encodes, and round-trips', () => {
    const a = new Awareness(new Y.Doc());
    a.setLocalState({ user: { id: UID } });
    const decoded = decodeAwareness(encodeAwarenessUpdate(a, [a.clientID]));
    expect(decoded).toEqual([{ clientId: a.clientID, clock: 1, state: { user: { id: UID } } }]);
    expect(decodeAwareness(encodeAwareness(decoded!))).toEqual(decoded);
    expect(decodeAwareness(raw([[5, 2, 'null']]))).toEqual([
      { clientId: 5, clock: 2, state: null },
    ]);
  });

  it('refuses anything that is not exactly one well-formed update', () => {
    expect(decodeAwareness(new Uint8Array(0))).toBeNull(); // truncated
    expect(decodeAwareness(raw([[1, 1, '{']]))).toBeNull(); // not JSON
    expect(decodeAwareness(raw([[1, 1, '[1]']]))).toBeNull(); // an array
    expect(decodeAwareness(raw([[1, 1, '"text"']]))).toBeNull(); // not an object
    expect(decodeAwareness(raw([[1, 1, '{}']], 0))).toBeNull(); // trailing bytes
    const many = Array.from({ length: 257 }, (_, i) => [i, 1, '{}'] as [number, number, string]);
    expect(decodeAwareness(raw(many))).toBeNull(); // too many entries
  });

  it('accepts only what a peer’s Presence produces', () => {
    expect(isStampedState({ user: { id: UID } })).toBe(true);
    expect(isStampedState({ user: { id: UID.toUpperCase(), color: '#a1b2c3' } })).toBe(true);
    expect(isStampedState({ user: { id: UID }, cursor: null })).toBe(true);
    for (const bad of [
      {},
      { user: null },
      { user: [UID] },
      { user: 'me' },
      { user: { id: 'not-a-uuid' } },
      { user: { id: 7 } },
      { user: { id: UID, name: 'Mallory' } },
      { user: { id: UID, color: 'red' } },
      { user: { id: UID }, cursor: { anchor: 1 } },
      { user: { id: UID }, script: 'x' },
    ]) {
      expect(isStampedState(bad as Record<string, unknown>), JSON.stringify(bad)).toBe(false);
    }
  });
});
