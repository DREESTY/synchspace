import { describe, expect, it } from 'vitest';
import * as encoding from 'lib0/encoding';
import * as Y from 'yjs';
import { validateUpdate } from '../src/content/validate-update.js';
import { HeldContentGuard } from '../src/extensions/held-content.js';
import { documentContentModel } from '@syncspace/shared/editor';

/**
 * A server document never keeps a held part (Phase 5 M2c review D2/D3): Yjs puts pending
 * structs into every state it encodes, and they were never checked.
 */

const model = documentContentModel();

function attack(): { filler: Uint8Array; heldPart: Uint8Array } {
  const d = new Y.Doc();
  d.clientID = 99;
  const ups: Uint8Array[] = [];
  d.on('update', (u: Uint8Array) => ups.push(u));
  d.transact(() => {
    const p = new Y.XmlElement('paragraph');
    p.insert(0, [new Y.XmlText('a')]);
    d.getXmlFragment('default').insert(0, [p]);
  });
  d.transact(() => {
    const s = new Y.XmlElement('script');
    s.setAttribute('src', 'https://evil.example/x.js');
    d.getXmlFragment('default').insert(1, [s]);
  });
  return { filler: ups[0]!, heldPart: ups[1]! };
}

/** An update holding only a deletion of `client`'s clocks [clock, clock + len). */
function deletion(client: number, clock: number, len: number): Uint8Array {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, 0); // no structs
  encoding.writeVarUint(enc, 1); // one client in the delete set
  encoding.writeVarUint(enc, client);
  encoding.writeVarUint(enc, 1); // one range
  encoding.writeVarUint(enc, clock);
  encoding.writeVarUint(enc, len);
  return encoding.toUint8Array(enc);
}

describe('HeldContentGuard', () => {
  it('discards pending structs, so nothing unchecked is ever encoded for anyone', () => {
    const { filler, heldPart } = attack();
    const guard = new HeldContentGuard();
    const server = new Y.Doc();
    guard.watch(server);
    // What the rules say of the held part: ok, held (its content is not checked).
    expect(validateUpdate(server, heldPart, model)).toEqual({ ok: true, held: true });
    Y.applyUpdate(server, heldPart);
    expect(server.store.pendingStructs).toBeNull();
    expect(guard.discarded).toBe(1);
    // A browser syncing from this server gets nothing pending…
    const browser = new Y.Doc();
    Y.applyUpdate(browser, Y.encodeStateAsUpdate(server, Y.encodeStateVector(browser)));
    expect(browser.store.pendingStructs).toBeNull();
    // …so the gap's filler, from anywhere, brings only checked content.
    Y.applyUpdate(browser, filler);
    expect(browser.getXmlFragment('default').toString()).toBe('<paragraph>a</paragraph>');
    Y.applyUpdate(server, filler);
    expect(server.getXmlFragment('default').toString()).toBe('<paragraph>a</paragraph>');
  });

  it('without it (as before): the browser ends up with the script', () => {
    const { filler, heldPart } = attack();
    const server = new Y.Doc();
    Y.applyUpdate(server, heldPart);
    const browser = new Y.Doc();
    Y.applyUpdate(browser, Y.encodeStateAsUpdate(server, Y.encodeStateVector(browser)));
    Y.applyUpdate(browser, filler); // from another instance, which never held anything
    expect(browser.getXmlFragment('default').toString()).toContain('<script');
  });

  it('loses nothing honest: a held part comes back whole with its sender’s next sync', () => {
    const guard = new HeldContentGuard();
    const server = new Y.Doc();
    guard.watch(server);
    const client = new Y.Doc();
    const ups: Uint8Array[] = [];
    client.on('update', (u: Uint8Array) => ups.push(u));
    client.getXmlFragment('default').insert(0, [new Y.XmlElement('paragraph')]);
    (client.getXmlFragment('default').get(0) as Y.XmlElement).insert(0, [new Y.XmlText('x')]);
    Y.applyUpdate(server, ups[1]!); // the second one first: held, discarded
    expect(server.getXmlFragment('default').length).toBe(0);
    // The client's sync step 2 (all it has beyond the server's state vector).
    Y.applyUpdate(server, Y.encodeStateAsUpdate(client, Y.encodeStateVector(server)));
    expect(server.getXmlFragment('default').toString()).toBe('<paragraph>x</paragraph>');
  });

  it('D3: a forged held range under someone else’s client id no longer locks them out', () => {
    const victim = new Y.Doc();
    victim.clientID = 777;
    const victimUpdates: Uint8Array[] = [];
    victim.on('update', (u: Uint8Array) => victimUpdates.push(u));
    // Mallory writes as client 777, two clocks ahead, and sends only the part after the gap.
    const forger = new Y.Doc();
    forger.clientID = 777;
    const forged: Uint8Array[] = [];
    forger.on('update', (u: Uint8Array) => forged.push(u));
    forger.getXmlFragment('default').insert(0, [new Y.XmlElement('paragraph')]);
    forger.getXmlFragment('default').insert(1, [new Y.XmlElement('paragraph')]);
    for (const guarded of [false, true]) {
      const server = new Y.Doc();
      if (guarded) new HeldContentGuard().watch(server);
      expect(validateUpdate(server, forged[1]!, model)).toEqual({ ok: true, held: true });
      Y.applyUpdate(server, forged[1]!);
      // The victim's real first edit fills the gap without covering the forged range.
      const p = new Y.XmlElement('paragraph');
      victim.getXmlFragment('default').insert(0, [p]);
      const verdict = validateUpdate(server, victimUpdates.at(-1)!, model);
      expect(verdict.ok).toBe(guarded); // unguarded: refused (malformed), the victim's tab closed
      victim.getXmlFragment('default').delete(0, 1);
    }
  });

  it('R3: a held deletion of someone’s future text is discarded, so their typing stays', () => {
    const victim = new Y.Doc();
    victim.clientID = 880;
    const vu: Uint8Array[] = [];
    victim.on('update', (u: Uint8Array) => vu.push(u));
    victim.getXmlFragment('default').insert(0, [new Y.XmlElement('paragraph')]);
    // Mallory deletes clocks 1–40 of the victim's client: content not written yet.
    const forged = deletion(880, 1, 40);
    for (const guarded of [false, true]) {
      const server = new Y.Doc();
      if (guarded) new HeldContentGuard().watch(server);
      Y.applyUpdate(server, vu[0]!);
      expect(validateUpdate(server, forged, model).ok).toBe(true);
      Y.applyUpdate(server, forged);
      expect(server.store.pendingDs === null).toBe(guarded);
      const p = victim.getXmlFragment('default').get(0) as Y.XmlElement;
      if (!guarded) p.insert(0, [new Y.XmlText('hello')]);
      for (const u of vu.slice(1)) Y.applyUpdate(server, u);
      const shown = server.getXmlFragment('default').toString();
      expect(shown).toBe(guarded ? '<paragraph>hello</paragraph>' : '<paragraph></paragraph>');
    }
  });

  it('watches every document it loads', async () => {
    const guard = new HeldContentGuard();
    const doc = new Y.Doc();
    await guard.onLoadDocument({ document: doc } as never);
    Y.applyUpdate(doc, attack().heldPart);
    expect(doc.store.pendingStructs).toBeNull();
  });
});
