import * as encoding from 'lib0/encoding';
import * as syncProtocol from 'y-protocols/sync';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { affects, parseRevocationEvent } from '../src/extensions/revocation-events.js';
import { isDocumentWrite } from '../src/extensions/wire.js';

function message(type: number, body?: (enc: encoding.Encoder) => void): Uint8Array {
  const enc = encoding.createEncoder();
  encoding.writeVarString(enc, 'ws:a:doc:b');
  encoding.writeVarUint(enc, type);
  body?.(enc);
  return encoding.toUint8Array(enc);
}

describe('isDocumentWrite', () => {
  const doc = new Y.Doc();
  doc.getText('content').insert(0, 'hello');
  const update = Y.encodeStateAsUpdate(doc);

  it('counts sync step 2 and updates (Sync and SyncReply) as writes', () => {
    for (const type of [0, 4]) {
      expect(isDocumentWrite(message(type, (e) => syncProtocol.writeUpdate(e, update)))).toBe(true);
      expect(isDocumentWrite(message(type, (e) => syncProtocol.writeSyncStep2(e, doc)))).toBe(true);
      expect(isDocumentWrite(message(type, (e) => syncProtocol.writeSyncStep1(e, doc)))).toBe(
        false,
      );
    }
  });

  it('does not count awareness, auth, stateless or query messages', () => {
    for (const type of [1, 2, 3, 5]) {
      expect(isDocumentWrite(message(type, (e) => encoding.writeVarString(e, '{}')))).toBe(false);
    }
  });

  it('treats a message it cannot parse as a write', () => {
    expect(isDocumentWrite(new Uint8Array([200]))).toBe(true);
    expect(isDocumentWrite(message(0))).toBe(true); // sync without its type
  });
});

describe('heartbeat events', () => {
  it('parse, and affect no connection', () => {
    const e = parseRevocationEvent('{"scope":"HEARTBEAT","instance":"i-1","failures":3}');
    expect(e).toEqual({ scope: 'HEARTBEAT', instance: 'i-1', failures: 3 });
    expect(affects(e!, { userId: 'u', sessionId: 's', workspaceId: 'w', documentId: 'd' })).toBe(
      false,
    );
    expect(parseRevocationEvent('{"scope":"HEARTBEAT","instance":"i-1","failures":-1}')).toBeNull();
  });
});
