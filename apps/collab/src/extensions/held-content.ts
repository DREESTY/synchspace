import type { Extension, onLoadDocumentPayload } from '@hocuspocus/server';
import type * as Y from 'yjs';

/**
 * A server document never keeps a held part (Phase 5 M2c review, D2/D3).
 *
 * When an update reaches past a gap in one client's clocks, Yjs keeps the part after the gap
 * aside as *pending* structs and integrates it once the gap is filled. The content rules check
 * only what is integrated now (`validateUpdate` returns `ok` + `held`), so a pending part is
 * **unchecked**. Yjs also puts pending structs into every `encodeStateAsUpdate`: Hocuspocus's
 * sync step 2 to browsers, compaction snapshots, and the fan-out's catch-up diffs. With more than
 * one instance a browser could then integrate a forbidden element it got pending from one
 * instance, once another instance (which never held it) sent it the gap's filler; and a forged
 * held range under a real client id made that client's next edits refused.
 *
 * Held deletions (`pendingDs`: deletions of clocks the document doesn't have yet) are the same
 * kind of thing (second review, R3): kept, they would delete another person's text as they type
 * it, and they travel the same way.
 *
 * So both are discarded at the end of every transaction on a server document. Nothing honest is
 * lost: content after a gap is never applied from a held part anyway (the rules made a filler cover
 * it), and an honest client's next sync carries it again, whole, with the content its deletions
 * refer to, to be checked then.
 */
export class HeldContentGuard implements Extension {
  readonly extensionName = 'syncspace-held-content';
  /** First of all: before Persistence applies what is stored (old snapshots may hold some). */
  readonly priority = 1100;
  discarded = 0;

  async onLoadDocument({ document }: onLoadDocumentPayload): Promise<void> {
    this.watch(document);
  }

  /** Discards the document's pending structs and deletions after every transaction. */
  watch(doc: Y.Doc): void {
    doc.on('afterTransaction', () => {
      if (doc.store.pendingStructs || doc.store.pendingDs) {
        doc.store.pendingStructs = null;
        doc.store.pendingDs = null;
        this.discarded++;
      }
    });
  }
}
