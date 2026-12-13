import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';

// Hocuspocus wire format: varString documentName, varUint messageType, payload.
const SYNC = 0;
const AWARENESS = 1;
const AUTH = 2;
const QUERY_AWARENESS = 3;
const SYNC_REPLY = 4;
const STATELESS = 5;
const CLOSE = 7;
const SYNC_STATUS = 8;
const AUTH_TOKEN = 0;
const AUTH_DENIED = 1;
const AUTH_OK = 2;

export type ClientState = 'connecting' | 'authenticated' | 'denied' | 'closed';

/**
 * The text the tests type into. Since M8 the server accepts only the editor's own format, so this
 * is the text of one paragraph of the `default` fragment. Every client creates that paragraph from
 * the same seed (same Yjs ids: client 1), so they all share it and edits merge exactly as they
 * would in one shared text.
 */
const SEED_CLIENT = 1;
const SEED = (() => {
  const d = new Y.Doc();
  d.clientID = SEED_CLIENT;
  const p = new Y.XmlElement('paragraph');
  p.insert(0, [new Y.XmlText()]);
  d.getXmlFragment('default').insert(0, [p]);
  return Y.encodeStateAsUpdate(d);
})();

function seeded(doc: Y.Doc): Y.XmlText | undefined {
  if (!doc.store.clients.has(SEED_CLIENT)) return undefined;
  for (const n of doc.getXmlFragment('default').toArray()) {
    if (n instanceof Y.XmlElement && n._item?.id.client === SEED_CLIENT) {
      const t = n.get(0);
      if (t instanceof Y.XmlText) return t;
    }
  }
  return undefined;
}

/** The shared test text of `doc`, created (in the current transaction, if any) when missing. */
export function contentText(doc: Y.Doc): Y.XmlText {
  let t = seeded(doc);
  if (!t) {
    doc.transact(() => Y.applyUpdate(doc, SEED));
    t = seeded(doc)!;
  }
  return t;
}

/** The shared test text of `doc` ('' if nobody typed yet). Reads only. */
export function contentString(doc: Y.Doc): string {
  return seeded(doc)?.toString() ?? '';
}

/**
 * A minimal Hocuspocus protocol client over Node's WebSocket, so tests control every message
 * (send an update at an exact moment, ignore a close, answer or ignore token requests). It speaks
 * the same protocol as @hocuspocus/provider: auth, Yjs sync steps 1/2 and updates, stateless.
 */
export class TestClient {
  readonly doc: Y.Doc;
  state: ClientState = 'connecting';
  scope: 'read-write' | 'readonly' | undefined;
  deniedReason: string | undefined;
  closeReason: string | undefined;
  /** Every stateless payload received, parsed. */
  readonly stateless: Array<Record<string, unknown>> = [];
  /** Sync status answers: true = applied, false = refused (read-only). */
  readonly syncStatus: boolean[] = [];
  tokenRequests = 0;
  /** Presence (awareness) states the server relayed, by Yjs client id; null = removed. */
  readonly presence = new Map<number, Record<string, unknown> | null>();
  /** The server's initial state arrived (sync step 2): the document is loaded. */
  synced = false;
  /** Answer token requests with this (undefined: ignore them). */
  tokenSupplier: (() => string) | undefined;
  /** This client's own updates not yet covered by a `persisted` acknowledgement. */
  unacked: Uint8Array[];
  private ws!: WebSocket;
  private socketClosed = false;
  private readonly onUpdate = (update: Uint8Array, origin: unknown) => {
    if (origin === this) return; // from the server
    this.unacked.push(update);
    if (this.state === 'authenticated' && !this.socketClosed) {
      this.sendSync((enc) => syncProtocol.writeUpdate(enc, update));
    }
  };

  /** `unacked`: carried over from an earlier client of the same document (a reconnect). */
  constructor(
    readonly url: string,
    readonly name: string,
    readonly token: string,
    doc?: Y.Doc,
    unacked: Uint8Array[] = [],
  ) {
    this.doc = doc ?? new Y.Doc();
    this.unacked = [...unacked];
    this.doc.on('update', this.onUpdate);
  }

  static async open(url: string, name: string, token: string, doc?: Y.Doc): Promise<TestClient> {
    const c = new TestClient(url, name, token, doc);
    await c.connect();
    return c;
  }

  /** Opens the socket, authenticates and starts the sync; resolves once authenticated or denied. */
  async connect(): Promise<void> {
    this.state = 'connecting';
    this.synced = false;
    this.deniedReason = undefined;
    this.closeReason = undefined;
    this.socketClosed = false;
    this.ws = new WebSocket(this.url);
    this.ws.binaryType = 'arraybuffer';
    this.ws.addEventListener('message', (ev) =>
      this.receive(new Uint8Array(ev.data as ArrayBuffer)),
    );
    this.ws.addEventListener('close', () => {
      this.socketClosed = true;
      if (this.state === 'authenticated' || this.state === 'connecting') this.state = 'closed';
    });
    await new Promise<void>((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve(), { once: true });
      this.ws.addEventListener('error', () => reject(new Error('websocket error')), { once: true });
    });
    this.sendRaw((enc) => {
      encoding.writeVarUint(enc, AUTH);
      encoding.writeVarUint(enc, AUTH_TOKEN);
      encoding.writeVarString(enc, this.token);
    });
    await waitFor(() => this.state !== 'connecting', 10_000, `auth answer for ${this.name}`);
    // Like the provider's "synced": the server loads the document after authenticating.
    // (re-read: the message handler changed it while we waited)
    if ((this.state as ClientState) === 'authenticated') {
      await waitFor(
        () => this.synced || this.state !== 'authenticated',
        10_000,
        `initial sync of ${this.name}`,
      );
    }
  }

  get authenticated(): boolean {
    return this.state === 'authenticated';
  }

  /** Inserts text at the start (the default) or at `index` of the shared test text. */
  type(text: string, index = 0): void {
    // One transaction: the seed (if new) and the text go out as one update.
    this.doc.transact(() => contentText(this.doc).insert(index, text));
  }

  text(): string {
    return contentString(this.doc);
  }

  /** Adds a paragraph at the start of the editor's document fragment (as the web editor stores it). */
  typeParagraph(text: string, field = 'default'): void {
    const p = new Y.XmlElement('paragraph');
    p.insert(0, [new Y.XmlText(text)]);
    this.doc.getXmlFragment(field).insert(0, [p]);
  }

  /**
   * Adds any element, with any attributes, at the start of the editor's fragment: what a modified
   * client could write (the server's content rules decide whether it is accepted).
   */
  insertElement(nodeName: string, attributes: Record<string, string> = {}, text = ''): void {
    const el = new Y.XmlElement(nodeName);
    for (const [k, v] of Object.entries(attributes)) el.setAttribute(k, v);
    if (text) el.insert(0, [new Y.XmlText(text)]);
    this.doc.getXmlFragment('default').insert(0, [el]);
  }

  /** The editor document's plain text, one line per top-level block. */
  paragraphs(field = 'default'): string[] {
    return this.doc
      .getXmlFragment(field)
      .toArray()
      .map((n) => (n instanceof Y.XmlElement ? textOf(n) : n.toString()));
  }

  /** Sends an arbitrary Yjs update as this client (as if typed), bypassing the local doc. */
  sendUpdate(update: Uint8Array): void {
    this.sendSync((enc) => syncProtocol.writeUpdate(enc, update));
  }

  /** Sends an arbitrary update as a sync step 2 (the reply to the server's state vector). */
  sendSyncStep2(update: Uint8Array): void {
    this.sendSync((enc) => {
      encoding.writeVarUint(enc, syncProtocol.messageYjsSyncStep2);
      encoding.writeVarUint8Array(enc, update);
    });
  }

  /** Sends raw bytes after the room name (a malformed message, say). */
  sendBytes(bytes: Uint8Array): void {
    this.sendRaw((enc) => encoding.writeUint8Array(enc, bytes));
  }

  /**
   * Publishes presence entries as raw awareness: `clientId` defaults to this document's own, so a
   * test can also claim someone else's id. `state: null` removes the entry.
   */
  sendPresence(
    entries: Array<{ clientId?: number; clock: number; state: Record<string, unknown> | null }>,
  ): void {
    const update = encoding.createEncoder();
    encoding.writeVarUint(update, entries.length);
    for (const e of entries) {
      encoding.writeVarUint(update, e.clientId ?? this.doc.clientID);
      encoding.writeVarUint(update, e.clock);
      encoding.writeVarString(update, JSON.stringify(e.state));
    }
    this.sendRaw((enc) => {
      encoding.writeVarUint(enc, AWARENESS);
      encoding.writeVarUint8Array(enc, encoding.toUint8Array(update));
    });
  }

  async waitPresence(
    check: (p: Map<number, Record<string, unknown> | null>) => boolean,
    what = 'presence',
    timeoutMs = 5_000,
  ): Promise<void> {
    await waitFor(() => check(this.presence), timeoutMs, `${what} at ${this.name}`);
  }

  /** Sends the client's current token (or another) in a token-sync message. */
  sendToken(token: string): void {
    this.sendRaw((enc) => {
      encoding.writeVarUint(enc, AUTH);
      encoding.writeVarUint(enc, AUTH_TOKEN);
      encoding.writeVarString(enc, token);
    });
  }

  /** Every update this client made is covered by a `persisted` acknowledgement ("Saved"). */
  persistedAll(): boolean {
    return this.unacked.length === 0;
  }

  persistedAcks(): number {
    return this.stateless.filter((m) => m.type === 'persisted').length;
  }

  async waitPersisted(timeoutMs = 5_000): Promise<void> {
    await waitFor(() => this.persistedAll(), timeoutMs, `persisted ack for ${this.name}`);
  }

  async waitClosed(timeoutMs = 5_000): Promise<string> {
    await waitFor(() => this.closeReason !== undefined, timeoutMs, `close of ${this.name}`);
    return this.closeReason!;
  }

  async waitText(expected: string, timeoutMs = 5_000): Promise<void> {
    await waitFor(
      () => this.text() === expected,
      timeoutMs,
      `text "${expected}" (has "${this.text()}")`,
    );
  }

  /** Closes the socket. The local document (and anything unacknowledged) is kept for a reconnect. */
  async disconnect(): Promise<void> {
    // Local edits keep being tracked as unsaved while offline, like a real client.
    if (this.socketClosed || !this.ws) return;
    const closed = new Promise<void>((r) =>
      this.ws.addEventListener('close', () => r(), { once: true }),
    );
    this.ws.close();
    await closed;
    this.state = 'closed';
  }

  // ---- protocol ---------------------------------------------------------------------------------

  private sendRaw(write: (enc: encoding.Encoder) => void): void {
    if (this.ws.readyState !== WebSocket.OPEN) return;
    const enc = encoding.createEncoder();
    encoding.writeVarString(enc, this.name);
    write(enc);
    this.ws.send(encoding.toUint8Array(enc));
  }

  private sendSync(write: (enc: encoding.Encoder) => void): void {
    this.sendRaw((enc) => {
      encoding.writeVarUint(enc, SYNC);
      write(enc);
    });
  }

  private receive(data: Uint8Array): void {
    const dec = decoding.createDecoder(data);
    const name = decoding.readVarString(dec);
    if (name.split('\0')[0] !== this.name) return;
    const type = decoding.readVarUint(dec);
    switch (type) {
      case AUTH: {
        const sub = decoding.readVarUint(dec);
        if (sub === AUTH_OK) {
          this.scope = decoding.readVarString(dec) as 'read-write' | 'readonly';
          this.state = 'authenticated';
          // Sync step 1: our state vector; the server answers with what we lack, and asks for ours.
          this.sendSync((enc) => syncProtocol.writeSyncStep1(enc, this.doc));
          this.sendRaw((enc) => encoding.writeVarUint(enc, QUERY_AWARENESS));
        } else if (sub === AUTH_DENIED) {
          this.deniedReason = decoding.readVarString(dec);
          this.state = 'denied';
        } else if (sub === AUTH_TOKEN) {
          this.tokenRequests++;
          if (this.tokenSupplier) this.sendToken(this.tokenSupplier());
        }
        break;
      }
      case SYNC:
      case SYNC_REPLY: {
        const reply = encoding.createEncoder();
        encoding.writeVarString(reply, this.name);
        encoding.writeVarUint(reply, SYNC);
        const header = encoding.length(reply);
        const kind = syncProtocol.readSyncMessage(dec, reply, this.doc, this);
        if (kind === syncProtocol.messageYjsSyncStep2) this.synced = true;
        if (encoding.length(reply) > header && this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(encoding.toUint8Array(reply));
        }
        break;
      }
      case STATELESS: {
        const message = JSON.parse(decoding.readVarString(dec)) as Record<string, unknown>;
        this.stateless.push(message);
        if (message.type === 'persisted') {
          const snapshot = Y.decodeSnapshot(Buffer.from(String(message.snapshot), 'base64'));
          this.unacked = this.unacked.filter((u) => !Y.snapshotContainsUpdate(snapshot, u));
        }
        break;
      }
      case CLOSE:
        this.closeReason = decoding.readVarString(dec);
        this.state = 'closed';
        break;
      case SYNC_STATUS:
        this.syncStatus.push(decoding.readVarUint(dec) === 1);
        break;
      case AWARENESS: {
        const update = decoding.createDecoder(decoding.readVarUint8Array(dec));
        const n = decoding.readVarUint(update);
        for (let i = 0; i < n; i++) {
          const clientId = decoding.readVarUint(update);
          decoding.readVarUint(update); // clock
          const state = JSON.parse(decoding.readVarString(update)) as Record<
            string,
            unknown
          > | null;
          this.presence.set(clientId, state);
        }
        break;
      }
      default:
        break;
    }
  }
}

export async function waitFor(
  check: () => boolean,
  timeoutMs = 5_000,
  what = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function textOf(el: Y.XmlElement | Y.XmlText): string {
  if (el instanceof Y.XmlText) return el.toString().replace(/<[^>]+>/g, '');
  return el
    .toArray()
    .map((c) => textOf(c as Y.XmlElement | Y.XmlText))
    .join('');
}
