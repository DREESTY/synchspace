/**
 * Just enough of the Hocuspocus wire format to tell a document write from everything else, without
 * applying anything: `varString documentName, varUint messageType, payload`; for Sync (0) and
 * SyncReply (4) the payload starts with the y-protocols sync type: step 1 (0, a state vector: a
 * read), step 2 (1) or update (2), both of which change the document.
 */
const SYNC = 0;
const SYNC_REPLY = 4;
const SYNC_STEP_2 = 1;
const SYNC_UPDATE = 2;

class Reader {
  pos = 0;
  constructor(private readonly buf: Uint8Array) {}

  varUint(): number {
    let num = 0;
    let mult = 1;
    for (let i = 0; i < 8; i++) {
      if (this.pos >= this.buf.length) throw new RangeError('truncated');
      const byte = this.buf[this.pos++]!;
      num += (byte & 0x7f) * mult;
      if (byte < 0x80) return num;
      mult *= 128;
    }
    throw new RangeError('varUint too long');
  }

  bytes(): Uint8Array {
    const len = this.varUint();
    if (this.pos + len > this.buf.length) throw new RangeError('truncated');
    const out = this.buf.subarray(this.pos, this.pos + len);
    this.pos += len;
    return out;
  }

  skipVarString(): void {
    const len = this.varUint();
    if (this.pos + len > this.buf.length) throw new RangeError('truncated');
    this.pos += len;
  }
}

/**
 * Whether the message would change the document. A message that cannot be parsed counts as a write,
 * so it gets the strictest treatment (Hocuspocus then rejects it anyway).
 */
export function isDocumentWrite(message: Uint8Array): boolean {
  try {
    const r = new Reader(message);
    r.skipVarString();
    const type = r.varUint();
    if (type !== SYNC && type !== SYNC_REPLY) return false;
    const sync = r.varUint();
    return sync === SYNC_STEP_2 || sync === SYNC_UPDATE;
  } catch {
    return true;
  }
}

/**
 * The Yjs update a document write carries (sync step 2 or update), or null when the message is
 * not a document write. Throws if it can't be parsed (the caller refuses the message).
 */
export function documentUpdateOf(message: Uint8Array): Uint8Array | null {
  const r = new Reader(message);
  r.skipVarString();
  const type = r.varUint();
  if (type !== SYNC && type !== SYNC_REPLY) return null;
  const sync = r.varUint();
  if (sync !== SYNC_STEP_2 && sync !== SYNC_UPDATE) return null;
  return r.bytes();
}
