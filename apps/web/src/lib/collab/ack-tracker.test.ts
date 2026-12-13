import { describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { AckTracker } from './ack-tracker';

const REMOTE = { provider: true };

function b64(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

/** What the collab server does on COMMIT: store the state, acknowledge with its snapshot. */
function serverCommit(local: Y.Doc): { server: Y.Doc; ack: () => string } {
  const server = new Y.Doc({ gc: false });
  return {
    server,
    ack: () => {
      Y.applyUpdate(server, Y.encodeStateAsUpdate(local));
      return b64(Y.encodeSnapshot(Y.snapshot(server)));
    },
  };
}

describe('AckTracker', () => {
  it('clears local changes only once an acknowledgement covers them', () => {
    const doc = new Y.Doc();
    const onChange = vi.fn();
    const t = new AckTracker(doc, REMOTE, onChange);
    const before = new Y.Doc({ gc: false });
    const early = b64(Y.encodeSnapshot(Y.snapshot(before)));

    doc.getText('t').insert(0, 'hello');
    expect(t.count).toBe(1);
    expect(t.acknowledge(early)).toBe(0); // an old snapshot doesn't contain it
    expect(t.count).toBe(1);

    const { ack } = serverCommit(doc);
    expect(t.acknowledge(ack())).toBe(1);
    expect(t.count).toBe(0);
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it('keeps a deletion pending until the server has stored the deletion itself', () => {
    const doc = new Y.Doc();
    const t = new AckTracker(doc, REMOTE, () => {});
    const server = new Y.Doc({ gc: false });
    doc.getText('t').insert(0, 'hello');
    Y.applyUpdate(server, Y.encodeStateAsUpdate(doc));
    t.acknowledge(b64(Y.encodeSnapshot(Y.snapshot(server))));
    expect(t.count).toBe(0);

    doc.getText('t').delete(0, 2);
    // The state vector hasn't moved; a snapshot from before the deletion must not clear it.
    expect(t.acknowledge(b64(Y.encodeSnapshot(Y.snapshot(server))))).toBe(0);
    expect(t.count).toBe(1);
    Y.applyUpdate(server, Y.encodeStateAsUpdate(doc));
    expect(t.acknowledge(b64(Y.encodeSnapshot(Y.snapshot(server))))).toBe(1);
  });

  it('ignores changes applied by the provider (other people, server state)', () => {
    const doc = new Y.Doc();
    const t = new AckTracker(doc, REMOTE, () => {});
    const other = new Y.Doc();
    other.getText('t').insert(0, 'theirs');
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(other), REMOTE);
    expect(t.count).toBe(0);
  });

  it('acknowledges nothing for a malformed snapshot', () => {
    const doc = new Y.Doc();
    const t = new AckTracker(doc, REMOTE, () => {});
    doc.getText('t').insert(0, 'x');
    expect(t.acknowledge('not base64 !!')).toBe(0);
    expect(t.acknowledge(btoa('\u0001\u0002garbage'))).toBe(0);
    expect(t.count).toBe(1);
  });

  it('merges a long offline backlog and still clears it with one acknowledgement', () => {
    const doc = new Y.Doc();
    const t = new AckTracker(doc, REMOTE, () => {});
    for (let i = 0; i < 200; i++) doc.getText('t').insert(i, 'a');
    expect(t.count).toBeLessThanOrEqual(65);
    const { ack } = serverCommit(doc);
    t.acknowledge(ack());
    expect(t.count).toBe(0);
  });

  it('measures how long the oldest change has waited', () => {
    let now = 1000;
    const doc = new Y.Doc();
    const t = new AckTracker(
      doc,
      REMOTE,
      () => {},
      () => now,
    );
    expect(t.waitingMs()).toBe(0);
    doc.getText('t').insert(0, 'x');
    now = 5000;
    expect(t.waitingMs()).toBe(4000);
    t.destroy();
    doc.getText('t').insert(0, 'y');
    expect(t.count).toBe(1); // no longer listening
  });
});
