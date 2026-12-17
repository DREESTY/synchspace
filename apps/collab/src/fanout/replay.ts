import { randomBytes } from 'node:crypto';
import { SENDER_ID_BYTES } from './envelope.js';

/**
 * Message ids, freshness and replay protection (Phase 5 M2b; docs/PHASE_5_FANOUT_SPEC_DRAFT.md
 * §2.2, §2.7 steps 5–7).
 *
 * A message id is (sender id, seq): the sender id is random per process start and seq grows by
 * one for every message the process publishes, on any channel. One publisher connection delivers
 * in order, so an honest sender's seqs only ever increase at a receiver; gaps are normal (channels
 * the receiver isn't subscribed to). A receiver therefore accepts a sender's message only if it is
 * fresh (`sentAt` within the skew window) and its seq is above the last one accepted from that
 * sender. A sender's state can be forgotten once it has been idle longer than the skew window,
 * because anything it sent before then is refused as stale anyway.
 */

/** This process's sender id and its message counter. */
export class Sender {
  readonly id: Buffer;
  private seq = 0;

  constructor(id: Buffer = randomBytes(SENDER_ID_BYTES)) {
    if (id.length !== SENDER_ID_BYTES) throw new Error('sender id must be 16 bytes');
    this.id = id;
  }

  /** The next seq: 1, 2, 3, … (never reused). */
  next(): number {
    if (this.seq >= Number.MAX_SAFE_INTEGER) throw new Error('seq exhausted');
    return ++this.seq;
  }

  get idHex(): string {
    return this.id.toString('hex');
  }
}

export type ReplayVerdict = 'ok' | 'own' | 'stale' | 'replay' | 'too-many-senders';

export interface ReplayOptions {
  /** This process's sender id: its own messages come back through Redis and are ignored. */
  ownId: Buffer;
  /** `sentAt` must be within this many ms of the receiver's clock (COLLAB_FANOUT_MAX_SKEW_MS). */
  maxSkewMs: number;
  /** A sender's state is forgotten after this long without a message; at least 2 × maxSkewMs + 1 s. */
  idleMs?: number;
  /** Senders tracked at once; new senders beyond it are refused while all are recent. */
  maxSenders?: number;
}

interface SenderState {
  lastSeq: number;
  lastSeen: number;
}

export class ReplayGuard {
  private readonly ownHex: string;
  private readonly maxSkewMs: number;
  private readonly idleMs: number;
  private readonly maxSenders: number;
  private readonly senders = new Map<string, SenderState>();

  constructor(opts: ReplayOptions) {
    if (!Number.isSafeInteger(opts.maxSkewMs) || opts.maxSkewMs <= 0) {
      throw new Error('maxSkewMs must be a positive integer');
    }
    this.ownHex = opts.ownId.toString('hex');
    this.maxSkewMs = opts.maxSkewMs;
    // Forgetting a sender is safe only once anything it sent before is stale at any receiver,
    // allowing for its own clock being up to maxSkewMs off: hence 2 × skew, plus a margin.
    this.idleMs = Math.max(opts.idleMs ?? 10 * 60_000, 2 * opts.maxSkewMs + 1_000);
    this.maxSenders = opts.maxSenders ?? 1024;
  }

  /**
   * Checks an authenticated message and, if it is accepted (`ok`), records its seq: the same
   * message is refused from then on. Call only after the MAC has been verified.
   */
  accept(senderId: Buffer, seq: number, sentAt: number, now: number): ReplayVerdict {
    const sender = senderId.toString('hex');
    if (sender === this.ownHex) return 'own';
    if (Math.abs(now - sentAt) > this.maxSkewMs) return 'stale';
    const state = this.senders.get(sender);
    if (state) {
      if (seq <= state.lastSeq) return 'replay';
      state.lastSeq = seq;
      state.lastSeen = now;
      // Most recently seen last: the map's order is the eviction order.
      this.senders.delete(sender);
      this.senders.set(sender, state);
      return 'ok';
    }
    this.expire(now);
    if (this.senders.size >= this.maxSenders) return 'too-many-senders';
    this.senders.set(sender, { lastSeq: seq, lastSeen: now });
    return 'ok';
  }

  /**
   * Whether `seq` is newer than anything accepted from this known sender: only the sender itself
   * (or a key holder) can produce that, never someone replaying recorded messages (M6). Reads only.
   */
  advances(senderId: Buffer, seq: number): boolean {
    const state = this.senders.get(senderId.toString('hex'));
    return state !== undefined && seq > state.lastSeq;
  }

  /** Whether this sender is remembered (not forgotten as idle or quarantined). Reads only. */
  knows(senderHex: string): boolean {
    return this.senders.has(senderHex);
  }

  /** Forgets senders idle for longer than `idleMs` (oldest first). */
  expire(now: number): void {
    for (const [sender, state] of this.senders) {
      if (now - state.lastSeen <= this.idleMs) break;
      this.senders.delete(sender);
    }
  }

  /** Forgets one sender at once (quarantine, M2c, keeps its own list). */
  forget(senderId: Buffer): void {
    this.senders.delete(senderId.toString('hex'));
  }

  get size(): number {
    return this.senders.size;
  }
}
