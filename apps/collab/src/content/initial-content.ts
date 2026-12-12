import {
  builtInTemplate,
  checkDocumentJSON,
  type ContentModel,
  DOCUMENT_FRAGMENT,
  markNameOfFormatKey,
  remapAttachmentIds,
  sanitizeDocumentJSON,
} from '@syncspace/shared/editor';
import { prosemirrorJSONToYDoc, yXmlFragmentToProsemirrorJSON } from '@tiptap/y-tiptap';
import * as Y from 'yjs';
import type { SourceStep } from '../auth/authorizer.js';
import { validateUpdate } from './validate-update.js';

type JSONNode = {
  type?: string;
  attrs?: Record<string, unknown>;
  content?: JSONNode[];
  marks?: { type: string; attrs?: Record<string, unknown> }[];
  text?: string;
};

/** Why a page starts empty although it has a source (for logs and metrics; never content). */
export type EmptyBecause = 'no-source' | 'not-allowed' | 'source-empty' | 'too-large' | 'invalid';

export type InitialUpdate = { update: Uint8Array } | { empty: EmptyBecause };

/**
 * The first content of a page created from a template or as a copy (M8), as one Yjs update.
 *
 * `steps` comes from the backend (POST /internal/collab/initial-content), which has re-checked that
 * whoever created the page can still read each source. Content is taken from the first source that
 * has stored state, following never-opened sources back to theirs; a built-in template's content
 * is in `@syncspace/shared`.
 *
 * Whatever it comes from, the content is rebuilt from scratch: read as ProseMirror JSON, cleaned
 * with the content rules (so nothing that breaks them, such as content stored before M8, is ever
 * copied), attachment ids replaced by the page's own copies (ids without a copy cleared), then
 * written as a new Yjs document with no history. The result is checked once more like a client
 * update before it is stored.
 */
export async function buildInitialUpdate(
  steps: SourceStep[],
  loadState: (documentId: string) => Promise<Uint8Array[]>,
  model: ContentModel,
  maxBytes: number,
): Promise<InitialUpdate> {
  const maps: Map<string, string>[] = [];
  let json: JSONNode | undefined;
  for (const step of steps) {
    if (step.type === 'NONE') return { empty: 'no-source' };
    if (!step.allowed) return { empty: 'not-allowed' };
    if (step.type === 'BUILT_IN_TEMPLATE') {
      const t = step.templateKey ? builtInTemplate(step.templateKey) : undefined;
      if (!t) return { empty: 'invalid' };
      json = t.content as JSONNode;
      break;
    }
    if (!step.sourceId) return { empty: 'invalid' };
    maps.push(new Map(Object.entries(step.attachments)));
    const state = await loadState(step.sourceId);
    if (state.length > 0) {
      json = readPage(state);
      break;
    }
    // The source was never opened: its content is its own source's (the next step), if any.
  }
  if (!json) return { empty: 'source-empty' };

  // Ids of the deepest source's files → … → this page's copies.
  let page = sanitizeDocumentJSON(normaliseMarks(json), model) as JSONNode;
  for (let i = maps.length - 1; i >= 0; i--) page = remapAttachmentIds(page, maps[i]!) as JSONNode;
  if (checkDocumentJSON(page, model).length > 0) return { empty: 'invalid' };
  if (!page.content?.length) return { empty: 'source-empty' };

  let node;
  try {
    node = model.schema.nodeFromJSON(page);
  } catch {
    return { empty: 'invalid' };
  }
  const ydoc = prosemirrorJSONToYDoc(model.schema, node.toJSON(), DOCUMENT_FRAGMENT);
  try {
    const update = Y.encodeStateAsUpdate(ydoc);
    if (update.byteLength > maxBytes) return { empty: 'too-large' };
    if (!validateUpdate(new Y.Doc(), update, model).ok) return { empty: 'invalid' };
    return { update };
  } finally {
    ydoc.destroy();
  }
}

/** A stored page as ProseMirror JSON (whatever it contains: cleaned afterwards). */
function readPage(state: Uint8Array[]): JSONNode {
  const doc = new Y.Doc();
  try {
    for (const u of state) Y.applyUpdate(doc, u);
    if (!doc.share.has(DOCUMENT_FRAGMENT)) return { type: 'doc', content: [] };
    try {
      return yXmlFragmentToProsemirrorJSON(doc.getXmlFragment(DOCUMENT_FRAGMENT)) as JSONNode;
    } catch {
      return { type: 'doc', content: [] }; // `default` isn't a fragment: nothing usable
    }
  } finally {
    doc.destroy();
  }
}

/** Formatting keys of overlapping marks (`link--hash`) back to mark names. */
function normaliseMarks(node: JSONNode): JSONNode {
  const out: JSONNode = { ...node };
  if (node.marks) out.marks = node.marks.map((m) => ({ ...m, type: markNameOfFormatKey(m.type) }));
  if (node.content) out.content = node.content.map(normaliseMarks);
  return out;
}
