import * as Y from 'yjs';
import type { RefusalCheck } from '../local/doc-persistence';
import { editsOf, standsOn, union } from '../local/refused';
import type { Claim } from '../local/tab-sync';
import { type AckTracker, type Edit, merge } from './ack-tracker';

/**
 * How this tab's unconfirmed edits reach the server (Phase 6 M5): one session's at a time, so that
 * when the server refuses something it is known exactly what, and whose, it was.
 *
 * - Nothing else carries them: the provider's own document has only what the server sent or
 *   confirmed, so its handshakes and retries can't (see `CollabSession`).
 * - Edits of two sessions are never on their way together. The next one's go out once the server
 *   has confirmed everything sent for the one before; after a refusal nothing more goes out.
 * - An edit goes out only if all it builds on is in the server's page, or was sent just before it:
 *   one that builds on another session's waits until that is confirmed.
 * - Before sending, the tab must hold the claim to that session's edits, and then read that they
 *   weren't refused. It keeps the claim until they are confirmed, the connection is gone, or their
 *   refusal is recorded: another tab can't send them in between.
 * - An edit without a verdict (the connection was lost) is sent again only after the same checks.
 */
export type SubmissionOptions = {
  tracker: AckTracker;
  /** This session (`Edit.by`). */
  own: string;
  /** Connected and synced, and nothing else of this page is on its way to the server. */
  ready: () => boolean;
  claim: (by: string, onGranted: () => void) => Claim;
  /** False: no telling whether another tab is sending an edit, so only what isn't taken over goes. */
  canClaim: () => boolean;
  /** The page as the server has it, as far as this tab knows. */
  remote: Y.Doc;
  /** Everything else shown here is in `remote`: what is typed builds on nothing the server lacks. */
  complete: () => boolean;
  /** Nothing they build on is here, nor will come: they can be neither shown nor sent. */
  onOrphans: (updates: readonly Uint8Array[]) => void;
  check: (update: Uint8Array) => Promise<RefusalCheck>;
  /** They were refused before, or (`unknown`) that can't be read. */
  onHeld: (check: Exclude<RefusalCheck, null>) => void;
  send: (update: Uint8Array) => void;
};

export class Submissions {
  private readonly claims = new Map<string, Claim>();
  /** Counts connections: what was checked on an earlier one is checked again. */
  private connection = 0;
  /** This session's own edits were checked, and its claim held since: what is typed goes at once. */
  private checked = false;
  private running = false;
  private again = false;
  private ended = false;

  constructor(private readonly o: SubmissionOptions) {}

  /** On their way since the last handshake, unconfirmed. All of one session. */
  get inFlight(): readonly Edit[] {
    return this.o.tracker.edits.filter((e) => e.sent);
  }

  /** The page is synced on a new connection: the server owes no answer from the old one. */
  synced(): void {
    for (const e of this.o.tracker.edits) e.sent = false;
    this.poke();
  }

  /** The connection is gone, and with it any verdict still to come. */
  lost(): void {
    this.connection++;
    this.checked = false;
    // After the reason for it, if one follows, has been dealt with.
    const claims = [...this.claims];
    setTimeout(() => {
      if (this.ended) return;
      for (const [by, claim] of claims) {
        claim.release();
        if (this.claims.get(by) === claim) this.claims.delete(by);
      }
      this.poke();
    });
  }

  /** Nothing more is sent. The claims are kept until `recorded`: what was refused is known then. */
  end(recorded?: Promise<boolean>): void {
    if (this.ended) return;
    this.ended = true;
    const release = () => {
      for (const c of this.claims.values()) c.release();
      this.claims.clear();
    };
    // Not recorded: no other tab can know, so none may send them while this one is open.
    if (recorded) void recorded.then((ok) => ok && release());
    else release();
  }

  /** Something changed: sends what may be sent now. */
  poke(): void {
    if (this.ended || !this.o.ready()) return;
    const { edits } = this.o.tracker;
    this.letGo(edits);
    const { own, complete } = this.o;
    if (this.checked && !this.running && edits.every((e) => e.by === own) && complete()) {
      // The usual case: only this session's own typing, no other edits to keep apart from it.
      for (const e of edits) if (!e.sent) this.dispatch([e]);
      return;
    }
    if (this.running) this.again = true;
    else void this.run();
  }

  private async run(): Promise<void> {
    this.running = true;
    try {
      do {
        this.again = false;
        while (await this.step());
      } while (this.again);
    } finally {
      this.running = false;
    }
  }

  private dispatch(edits: readonly Edit[]): void {
    for (const e of edits) e.sent = true;
    this.o.send(merge(edits)!);
  }

  /** Another session's edits are all confirmed: that session may need its claim again. */
  private letGo(edits: readonly Edit[]): void {
    for (const [by, claim] of this.claims)
      if (by !== this.o.own && !edits.some((e) => e.by === by)) {
        claim.release();
        this.claims.delete(by);
      }
  }

  private claimed(by: string): boolean {
    let claim = this.claims.get(by);
    if (!claim) this.claims.set(by, (claim = this.o.claim(by, () => this.poke())));
    return claim.granted;
  }

  /** Sends the next submission, or adds to the one on its way. True: look again. */
  private async step(): Promise<boolean> {
    const { o } = this;
    if (this.ended || !o.ready()) return false;
    const { edits } = o.tracker;
    this.letGo(edits);
    const has = contains(o.remote);
    const open = edits.filter((e) => e.sent || !has(e.update));
    const batch = this.next(open);
    if (batch.length === 0) {
      if (!open.some((e) => e.sent)) this.orphans(open);
      return false;
    }
    const { by } = batch[0]!;
    const { connection } = this;
    const claim = this.claims.get(by);
    if (by !== o.own || !this.checked) {
      const check = await o.check(merge(batch)!);
      if (this.ended || connection !== this.connection || !o.ready()) return false;
      if (check !== null) {
        o.onHeld(check);
        return false;
      }
      // The claim must have been held all along, and nothing have changed meanwhile.
      if (!claim?.granted || this.claims.get(by) !== claim) return true;
      if (batch.some((e) => e.sent || !o.tracker.edits.includes(e))) return true;
      if (by === o.own) this.checked = true;
    }
    this.dispatch(batch);
    return true;
  }

  /** Edits left without what they were typed on (refused, in a tab that closed before it knew). */
  private orphans(open: readonly Edit[]): void {
    // Nothing here can ever go out, whichever tab may send it.
    const stuck = open.every((e) => sendable(this.o.remote, open, e.by).length === 0);
    if (!stuck && !this.o.complete()) return; // what they build on may still get its place
    const all = union(open.map((e) => editsOf(e.update)));
    let lost = open.filter((e) => !standsOn(this.o.remote, e.update, all));
    if (stuck && lost.length === 0) lost = [...open];
    if (lost.length > 0) this.o.onOrphans(lost.map((e) => e.update));
  }

  private next(open: readonly Edit[]): Edit[] {
    const flying = open.find((e) => e.sent)?.by;
    const tried = new Set<string>();
    for (const { by, sent, taken } of open) {
      if (sent || tried.has(by) || (taken && !this.o.canClaim())) continue;
      tried.add(by);
      const batch = sendable(this.o.remote, open, by);
      if (batch.length === 0 || !this.claimed(by)) continue;
      // Edits of another session are on their way: these are next.
      return flying === undefined || flying === by ? batch : [];
    }
    return [];
  }
}

/**
 * The edits of `by` not sent yet that the server can take now: each stands on its page, on what is
 * already on its way (if that is of `by` too), and on those before it here.
 */
export function sendable(remote: Y.Doc, open: readonly Edit[], by: string): Edit[] {
  let there = union(open.filter((e) => e.sent && e.by === by).map((e) => editsOf(e.update)));
  return open.filter((e) => {
    if (e.by !== by || e.sent || !standsOn(remote, e.update, there)) return false;
    there = union([there, editsOf(e.update)]);
    return true;
  });
}

/** Whether every change of an update is in `doc`. */
export function contains(doc: Y.Doc): (update: Uint8Array) => boolean {
  const snapshot = Y.snapshot(doc);
  return (update) => Y.snapshotContainsUpdate(snapshot, update);
}
