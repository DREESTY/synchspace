import { HocuspocusProvider } from '@hocuspocus/provider';

type Send = HocuspocusProvider['send'];

/**
 * The provider, with its one automatic upload under control (Phase 6 M5). Asked by the server for
 * what it lacks, the provider answers with it at once; here the page decides (`onReply`) whether
 * that answer may go. Unconfirmed edits are never in it: its document doesn't have them.
 */
export class PageProvider extends HocuspocusProvider {
  /** The server asked, with this state vector; `reply` sends the answer. */
  onReply: ((stateVector: Uint8Array, reply: () => void) => void) | undefined;
  private asked: Uint8Array | undefined;

  /** From the `message` event, before the provider handles the message. */
  serverAsked(stateVector: Uint8Array | undefined): void {
    this.asked = stateVector;
  }

  override send(...args: Parameters<Send>): void {
    const { asked } = this;
    if (asked && this.onReply && (args[1] as { encoder?: unknown }).encoder) {
      this.asked = undefined;
      this.onReply(asked, () => super.send(...args));
    } else super.send(...args);
  }

  /** One submission of edits (see `Submissions`). */
  submit(update: Uint8Array): void {
    this.documentUpdateHandler(update, undefined);
  }
}
