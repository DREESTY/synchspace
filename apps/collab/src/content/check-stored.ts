import {
  type ContentModel,
  DOCUMENT_FRAGMENT,
  isValidAttribute,
  isValidMarkValue,
  markNameOfFormatKey,
  MAX_NESTING_DEPTH,
} from '@syncspace/shared/editor';
import * as Y from 'yjs';

/** Problem categories and counts in a stored page (never content: safe to log and store). */
export type StoredProblems = Record<string, number>;

/**
 * Checks a page's stored state against the same rules as incoming updates (M8): finds content
 * stored before the rules existed that doesn't fit them. Read-only, on a private copy of the state:
 * the server never rewrites stored content (docs/ARCHITECTURE.md §4c, "Pages from before M8").
 */
export function checkStoredState(updates: Uint8Array[], model: ContentModel): StoredProblems {
  const problems: StoredProblems = {};
  const add = (kind: string) => {
    problems[kind] = (problems[kind] ?? 0) + 1;
  };
  const doc = new Y.Doc({ gc: false });
  try {
    for (const u of updates) Y.applyUpdate(doc, u);
    for (const name of doc.share.keys()) if (name !== DOCUMENT_FRAGMENT) add('unexpected-root');
    if (!doc.share.has(DOCUMENT_FRAGMENT)) return problems;
    let root: Y.XmlFragment;
    try {
      root = doc.getXmlFragment(DOCUMENT_FRAGMENT);
    } catch {
      add('unexpected-type');
      return problems;
    }
    // Map entries on the root itself.
    if (root._map.size > 0) add('unexpected-type');
    const walk = (
      parent: Y.XmlFragment | Y.XmlElement,
      allowed: ReadonlySet<string>,
      element: string | null,
      depth: number,
    ) => {
      const node = element === null ? null : model.nodes.get(element);
      for (const child of parent.toArray()) {
        if (child instanceof Y.XmlText) {
          if (!node?.text) add('misplaced-text');
          if (child._map.size > 0) add('unsupported-content');
          for (const op of child.toDelta() as {
            insert: unknown;
            attributes?: Record<string, unknown>;
          }[]) {
            if (typeof op.insert !== 'string') add('unsupported-content');
            for (const [key, value] of Object.entries(op.attributes ?? {})) {
              const mark = markNameOfFormatKey(key);
              const rules = model.marks.get(mark);
              if (!rules) add('unknown-mark');
              else if (!node?.marks.has(mark) || !isValidMarkValue(rules, value))
                add('invalid-mark');
            }
          }
          continue;
        }
        if (!(child instanceof Y.XmlElement) || child.constructor !== Y.XmlElement) {
          add('unexpected-type');
          continue;
        }
        const childNode = model.nodes.get(child.nodeName);
        if (!childNode) {
          add('unknown-node');
          continue;
        }
        if (!allowed.has(child.nodeName)) add('misplaced-node');
        if (depth > MAX_NESTING_DEPTH) {
          add('too-deep');
          continue;
        }
        for (const [k, v] of Object.entries(child.getAttributes()))
          if (!isValidAttribute(childNode.attributes, k, v)) add('invalid-attribute');
        walk(child, childNode.children, child.nodeName, depth + 1);
      }
    };
    walk(root, model.root, null, 1);
    return problems;
  } finally {
    doc.destroy();
  }
}

export function problemCount(p: StoredProblems): number {
  return Object.values(p).reduce((a, b) => a + b, 0);
}
