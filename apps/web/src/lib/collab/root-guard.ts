import * as Y from 'yjs';

/** Origin of the cleanup when it is sent to the server (an editor's own change). */
export const ROOT_CLEANUP = Symbol('syncspace-root-cleanup');

/**
 * Removes what the editor binding can't show at the top level of the page: anything but an element
 * (text, maps, raw values). The server has refused such content since M8, but a page stored before
 * then may hold it, and y-tiptap throws on it, for everyone who opens the page, instead of dropping
 * it as it does with invalid content further down. The server kept a backup of such a page before
 * anyone could change it (docs/ARCHITECTURE.md §4c).
 *
 * Returns how many items were removed.
 */
export function dropUnrenderableRootContent(fragment: Y.XmlFragment, origin: unknown): number {
  const doc = fragment.doc;
  if (!doc) return 0;
  const bad: Y.Item[] = [];
  for (let item = fragment._start; item !== null; item = item.right as Y.Item | null) {
    if (item.deleted) continue;
    // Exactly y-tiptap's test (ProsemirrorBinding: `type instanceof Y.XmlElement`).
    if (item.content instanceof Y.ContentType && item.content.type instanceof Y.XmlElement)
      continue;
    bad.push(item);
  }
  if (bad.length > 0) doc.transact((tr) => bad.forEach((item) => item.delete(tr)), origin);
  return bad.length;
}

/**
 * Keeps the fragment's top level renderable from now on. Must be installed before the editor binds
 * to the fragment: a type's own observers run before deep observers (the binding's), so the
 * binding never sees such content. `origin()` says how a removal is applied: an editor's is sent
 * and saved like any change; a viewer's uses the provider's origin, so it stays local.
 */
export function guardRootContent(fragment: Y.XmlFragment, origin: () => unknown): () => void {
  const check = () => {
    dropUnrenderableRootContent(fragment, origin());
  };
  fragment.observe(check);
  check();
  return () => fragment.unobserve(check);
}
