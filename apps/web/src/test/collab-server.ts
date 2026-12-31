import * as Y from 'yjs';
import { type Edits, editsOf, overlaps } from '../lib/local/refused';

/**
 * A collaboration server for tests, speaking the provider's real protocol over a fake socket: it
 * authenticates, syncs both ways, relays, confirms what it stored, refuses, and can crash with
 * what it hadn't stored. It keeps every payload it got, so a test can say what was sent, when, and
 * by whom. One page.
 */
type Reason = 'too-large' | 'invalid-content';
export type Payload = {
  from: string;
  kind: 'answer' | 'submission';
  update: Uint8Array;
  edits: Edits;
  text: string;
  refused: Reason | null;
  /** The refusal reached the tab: it was not closed, nor its connection gone, before that. */
  told: boolean;
};

const encoder = new TextEncoder();
function bytes(...parts: (number | string | Uint8Array)[]): Uint8Array {
  const out: number[] = [];
  const uint = (n: number) => {
    for (; n > 127; n = Math.floor(n / 128)) out.push((n % 128) | 128);
    out.push(n);
  };
  for (const p of parts) {
    if (typeof p === 'number') uint(p);
    else {
      const b = typeof p === 'string' ? encoder.encode(p) : p;
      uint(b.length);
      for (const x of b) out.push(x);
    }
  }
  return Uint8Array.from(out);
}
function reader(data: Uint8Array) {
  let at = 0;
  const uint = () => {
    let n = 0;
    for (let shift = 1; ; shift *= 128) {
      const b = data[at++]!;
      n += (b & 127) * shift;
      if (b < 128) return n;
    }
  };
  const part = () => {
    const length = uint();
    return data.slice(at, (at += length));
  };
  return { uint, part, text: () => new TextDecoder().decode(part()) };
}

class Connection {
  readyState = 0;
  binaryType = 'arraybuffer';
  authenticated = false;
  /** Refused: whatever else arrives on this connection is ignored, as by the real server. */
  ended = false;
  private readonly listeners = new Map<string, Set<(e: unknown) => void>>();
  constructor(
    readonly server: FakeCollab,
    readonly tab: string,
  ) {
    setTimeout(() => {
      if (this.readyState !== 0) return;
      if (server.isDown(tab)) return this.drop();
      this.readyState = 1;
      server.connections.add(this);
      this.emit('open', {});
    });
  }
  addEventListener(name: string, fn: (e: unknown) => void) {
    (this.listeners.get(name) ?? this.listeners.set(name, new Set()).get(name)!).add(fn);
  }
  removeEventListener(name: string, fn: (e: unknown) => void) {
    this.listeners.get(name)?.delete(fn);
  }
  emit(name: string, e: unknown) {
    for (const fn of [...(this.listeners.get(name) ?? [])]) fn(e);
  }
  send(data: Uint8Array) {
    if (this.readyState === 1) setTimeout(() => this.server.receive(this, data));
  }
  close() {
    this.readyState = 3;
    this.server.connections.delete(this);
  }
  drop() {
    if (this.readyState === 3) return;
    this.close();
    this.emit('close', { code: 1006, reason: '' });
  }
  /** Messages keep their order, and arrive later. */
  deliver(...message: (number | string | Uint8Array)[]) {
    this.tell(message);
  }
  tell(message: (number | string | Uint8Array)[], onTold?: () => void) {
    setTimeout(() => {
      if (this.readyState !== 1) return;
      onTold?.();
      this.emit('message', { data: bytes(this.server.name, ...message) });
    });
  }
}

export class FakeCollab {
  readonly connections = new Set<Connection>();
  readonly payloads: Payload[] = [];
  name = '';
  /** What is in memory, and what of it is stored. */
  doc = new Y.Doc();
  private stored: Uint8Array = Y.encodeStateAsUpdate(new Y.Doc());
  private readonly down = new Set<string>();
  /** Decides on each payload. */
  refuse: (p: Omit<Payload, 'refused' | 'told'>) => Reason | null = () => null;
  /** Stores and confirms by itself after this long; null: only when told (`persist`). */
  persistAfter: number | null = 15;
  private timer: ReturnType<typeof setTimeout> | undefined;

  /** The WebSocket for one tab. */
  socketFor(tab: string) {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const server = this;
    return class extends Connection {
      constructor() {
        super(server, tab);
      }
    };
  }
  isDown = (tab: string) => this.down.has(tab) || this.down.has('*');
  cut(tab = '*') {
    this.down.add(tab);
    for (const c of [...this.connections]) if (this.isDown(c.tab)) c.drop();
  }
  restore(tab = '*') {
    this.down.delete(tab);
  }
  /** Everything not stored yet is gone. */
  crash() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.doc = new Y.Doc();
    Y.applyUpdate(this.doc, this.stored);
    for (const c of [...this.connections]) c.drop();
  }
  persist() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.stored = Y.encodeStateAsUpdate(this.doc);
    for (const c of this.connections) if (c.authenticated) this.confirm(c);
  }
  private confirm(c: Connection) {
    const stored = new Y.Doc();
    Y.applyUpdate(stored, this.stored);
    const snapshot = btoa(String.fromCharCode(...Y.encodeSnapshot(Y.snapshot(stored))));
    c.deliver(5, JSON.stringify({ type: 'persisted', snapshot }));
  }

  receive(c: Connection, data: Uint8Array) {
    if (c.readyState !== 1 || c.ended) return;
    const r = reader(data);
    this.name = r.text();
    const type = r.uint();
    if (type === 2) {
      r.uint();
      if (!r.text()) return c.deliver(2, 1, 'unauthenticated');
      c.authenticated = true;
      c.deliver(2, 2, 'read-write');
      return this.confirm(c);
    }
    if (type !== 0 || !c.authenticated) return;
    const step = r.uint();
    const update = r.part();
    if (step === 0) {
      c.deliver(0, 1, Y.encodeStateAsUpdate(this.doc, update));
      return c.deliver(0, 0, Y.encodeStateVector(this.doc));
    }
    const p = {
      from: c.tab,
      kind: step === 1 ? ('answer' as const) : ('submission' as const),
      update,
      edits: editsOf(update),
      text: new TextDecoder().decode(update),
    };
    const refused = this.refuse(p);
    const payload: Payload = { ...p, refused, told: false };
    this.payloads.push(payload);
    if (refused) {
      c.ended = true;
      return c.tell([7, refused], () => (payload.told = true));
    }
    const before = Y.snapshot(this.doc);
    Y.applyUpdate(this.doc, update);
    if (this.doc.store.pendingStructs || this.doc.store.pendingDs)
      throw new Error('the server got edits without what they build on');
    c.deliver(8, 1);
    if (Y.snapshotContainsUpdate(before, update)) return;
    for (const other of this.connections)
      if (other !== c && other.authenticated) other.deliver(0, 2, update);
    if (this.persistAfter !== null)
      this.timer ??= setTimeout(() => this.persist(), this.persistAfter);
  }

  /**
   * What a payload held of an earlier refused one: must always be empty. A refusal no tab was told
   * of doesn't count: to this device that is a connection lost without an answer.
   */
  resent(): string[] {
    const found: string[] = [];
    this.payloads.forEach((bad, i) => {
      if (!bad.told) return;
      for (const later of this.payloads.slice(i + 1))
        if (overlaps({ ...later.edits, deletes: {} }, { ...bad.edits, deletes: {} }))
          found.push(`${later.kind} of ${later.from} repeats what ${bad.from} was refused`);
    });
    return found;
  }
  sent = (text: string) => this.payloads.filter((p) => p.text.includes(text));
}
