import { getSchema, type JSONContent } from '@tiptap/core';
import type { NodeType, Schema } from '@tiptap/pm/model';
import { altTextOf, attachmentIdOf, IMAGE_ALIGNMENTS, IMAGE_WIDTHS } from './attachments.js';
import { HIGHLIGHT_COLORS, paletteName, TEXT_COLORS } from './colors.js';
import {
  codeLanguageOf,
  documentExtensions,
  HEADING_LEVELS,
  TEXT_ALIGNMENTS,
} from './extensions.js';
import { safeHref } from './links.js';

/**
 * What a page may contain, as explicit rules: every node, every mark and every attribute of the
 * document schema has a rule here (Phase 4 M8). The collaboration server checks each client update
 * against them before applying, storing or relaying it, and the server-side template and
 * duplication code checks its output with them too.
 *
 * {@link contentModel} refuses to build if the schema and these rules disagree: a node, mark or
 * attribute without a rule, or a rule for something the schema doesn't have. So adding an
 * extension without deciding what it may store fails the tests (and the collab server's start).
 *
 * A rule says which stored values are acceptable, not how to render them (rendering re-checks,
 * M6/M7). Rules accept every value the shared editor itself writes, including values the M6/M7
 * editor wrote before M8 (for example any short `type` on an ordered list), so a legitimate client
 * moving old content is never refused; values that could reach a link, a style or a class are
 * strict.
 */

export type ValueRule = (value: unknown) => boolean;

const nullable =
  (rule: ValueRule): ValueRule =>
  (v) =>
    v === null || rule(v);
const oneOf =
  (values: readonly unknown[]): ValueRule =>
  (v) =>
    values.includes(v);
const isBoolean: ValueRule = (v) => typeof v === 'boolean';

/** Ordered-list start: any whole number (typed markers like "1000." produce large ones). */
export const isListStart: ValueRule = (v) => typeof v === 'number' && Number.isSafeInteger(v);

/**
 * Ordered-list `type`. The editor now stores only `1 a A i I`, but before M8 it kept any pasted
 * `type`; it renders as a plain HTML attribute, so any short printable string is harmless.
 */
// eslint-disable-next-line no-control-regex -- refusing control characters is the point
const CONTROL = /[\u0000-\u001f\u007f]/;
export const isListType: ValueRule = (v) =>
  typeof v === 'string' && v.length <= 32 && !CONTROL.test(v);

const isAttachmentId: ValueRule = (v) => typeof v === 'string' && attachmentIdOf(v) === v;
const isAltText: ValueRule = (v) => typeof v === 'string' && altTextOf(v) === v;
const isHref: ValueRule = (v) => typeof v === 'string' && safeHref(v) !== null;
const isTextColor: ValueRule = (v) => typeof v === 'string' && paletteName(TEXT_COLORS, v) === v;
const isHighlight: ValueRule = (v) =>
  typeof v === 'string' && paletteName(HIGHLIGHT_COLORS, v) === v;
const isLanguage: ValueRule = (v) => typeof v === 'string' && codeLanguageOf(v) === v;

/** Attribute rules of every node type (an empty object: the node has no attributes). */
export const NODE_ATTRIBUTE_RULES: Readonly<Record<string, Readonly<Record<string, ValueRule>>>> = {
  doc: {},
  text: {},
  paragraph: { textAlign: nullable(oneOf(TEXT_ALIGNMENTS)) },
  heading: { textAlign: nullable(oneOf(TEXT_ALIGNMENTS)), level: oneOf(HEADING_LEVELS) },
  blockquote: {},
  bulletList: {},
  orderedList: { start: isListStart, type: nullable(isListType) },
  listItem: {},
  taskList: {},
  taskItem: { checked: isBoolean },
  codeBlock: { language: nullable(isLanguage) },
  horizontalRule: {},
  hardBreak: {},
  // M7 attachments: exactly these attributes; never a URL, style or class.
  image: {
    attachmentId: nullable(isAttachmentId),
    alt: isAltText,
    width: oneOf(IMAGE_WIDTHS),
    align: oneOf(IMAGE_ALIGNMENTS),
  },
  fileAttachment: { attachmentId: nullable(isAttachmentId) },
};

/** Attribute rules of every mark type. */
export const MARK_ATTRIBUTE_RULES: Readonly<Record<string, Readonly<Record<string, ValueRule>>>> = {
  bold: {},
  italic: {},
  underline: {},
  strike: {},
  code: {},
  link: { href: isHref },
  textStyle: { textColor: nullable(isTextColor) },
  highlight: { color: nullable(isHighlight) },
};

/** Elements nested deeper than this are refused (deep nesting is a way to break renderers). */
export const MAX_NESTING_DEPTH = 40;

export interface NodeModel {
  readonly name: string;
  readonly attributes: Readonly<Record<string, ValueRule>>;
  /** Element types that may appear directly inside (placement, not order or count). */
  readonly children: ReadonlySet<string>;
  /** Whether text may appear directly inside. */
  readonly text: boolean;
  /** Marks its text may carry. */
  readonly marks: ReadonlySet<string>;
}

export interface ContentModel {
  readonly schema: Schema;
  /** Element types allowed at the top of the page. */
  readonly root: ReadonlySet<string>;
  /** Every node type that may be stored as an element (not `doc` or `text`). */
  readonly nodes: ReadonlyMap<string, NodeModel>;
  readonly marks: ReadonlyMap<string, Readonly<Record<string, ValueRule>>>;
}

/** Node types that may appear anywhere in a type's content expression. */
function allowedChildren(type: NodeType): Set<string> {
  const out = new Set<string>();
  const seen = new Set<unknown>();
  const queue = [type.contentMatch];
  while (queue.length) {
    const m = queue.pop()!;
    if (seen.has(m)) continue;
    seen.add(m);
    for (let i = 0; i < m.edgeCount; i++) {
      const edge = m.edge(i);
      out.add(edge.type.name);
      queue.push(edge.next);
    }
  }
  return out;
}

function sameKeys(a: object, b: object): boolean {
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i]);
}

/**
 * The content model of a schema, built from the schema and the rules above. Throws if they
 * disagree in any way (see the module comment).
 */
export function contentModel(schema: Schema = getSchema(documentExtensions())): ContentModel {
  const problems: string[] = [];
  for (const [name, type] of Object.entries(schema.nodes)) {
    const rules = NODE_ATTRIBUTE_RULES[name];
    if (!rules) problems.push(`node "${name}" has no validation rules`);
    else if (!sameKeys(rules, type.spec.attrs ?? {}))
      problems.push(
        `node "${name}": rules for [${Object.keys(rules)}], schema has [${Object.keys(type.spec.attrs ?? {})}]`,
      );
  }
  for (const name of Object.keys(NODE_ATTRIBUTE_RULES))
    if (!schema.nodes[name]) problems.push(`rules for unknown node "${name}"`);
  for (const [name, type] of Object.entries(schema.marks)) {
    const rules = MARK_ATTRIBUTE_RULES[name];
    if (!rules) problems.push(`mark "${name}" has no validation rules`);
    else if (!sameKeys(rules, type.spec.attrs ?? {}))
      problems.push(
        `mark "${name}": rules for [${Object.keys(rules)}], schema has [${Object.keys(type.spec.attrs ?? {})}]`,
      );
  }
  for (const name of Object.keys(MARK_ATTRIBUTE_RULES))
    if (!schema.marks[name]) problems.push(`rules for unknown mark "${name}"`);
  if (problems.length)
    throw new Error(`Document schema and content rules disagree:\n${problems.join('\n')}`);

  const nodes = new Map<string, NodeModel>();
  for (const [name, type] of Object.entries(schema.nodes)) {
    if (name === 'doc' || name === 'text') continue;
    const kids = allowedChildren(type);
    const marks = new Set<string>();
    for (const m of Object.values(schema.marks)) if (type.allowsMarkType(m)) marks.add(m.name);
    nodes.set(name, {
      name,
      attributes: NODE_ATTRIBUTE_RULES[name]!,
      text: kids.delete('text'),
      children: kids,
      marks: type.inlineContent ? marks : new Set(),
    });
  }
  const root = allowedChildren(schema.topNodeType);
  root.delete('text');
  return {
    schema,
    root,
    nodes,
    marks: new Map(Object.keys(schema.marks).map((m) => [m, MARK_ATTRIBUTE_RULES[m]!])),
  };
}

let defaultModel: ContentModel | undefined;
/** The model of the shared document schema (built once). */
export function documentContentModel(): ContentModel {
  return (defaultModel ??= contentModel());
}

/**
 * Whether a stored attribute value is acceptable. `null` means "not set" (the default), which is
 * always acceptable: Yjs omits attributes that hold null.
 */
export function isValidAttribute(
  rules: Readonly<Record<string, ValueRule>>,
  name: string,
  value: unknown,
): boolean {
  if (!Object.hasOwn(rules, name)) return false;
  return value === null || value === undefined || rules[name]!(value);
}

/** Mark attributes as Yjs stores them on text: `null` ends the mark, else a plain object. */
export function isValidMarkValue(
  rules: Readonly<Record<string, ValueRule>>,
  value: unknown,
): boolean {
  if (value === null) return true;
  if (typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) return false;
  return Object.entries(value as Record<string, unknown>).every(([k, v]) =>
    isValidAttribute(rules, k, v),
  );
}

// Yjs text formatting keys: a mark that may overlap itself is stored as `name--<8-char hash>`
// (y-prosemirror / @tiptap/y-tiptap); every other mark under its own name.
const HASHED_MARK = /^(.*)(--[a-zA-Z0-9+/=]{8})$/;
/** The mark a Yjs formatting key stands for. */
export function markNameOfFormatKey(key: string): string {
  return HASHED_MARK.exec(key)?.[1] ?? key;
}

export interface ContentProblem {
  /** Category only, never content: safe to log and count. */
  kind:
    | 'unknown-node'
    | 'misplaced-node'
    | 'invalid-attribute'
    | 'unknown-mark'
    | 'invalid-mark'
    | 'misplaced-text'
    | 'too-deep';
  /** Node or mark type (from the schema, or "?" when not one). */
  type: string;
}

/**
 * Checks ProseMirror JSON (a whole page) against the rules: node and mark names, placement,
 * attributes and nesting. Like the update validator, it checks placement rather than ProseMirror's
 * content expressions (order and counts), which the editor normalises.
 */
export function checkDocumentJSON(
  json: JSONContent,
  model: ContentModel = documentContentModel(),
): ContentProblem[] {
  const problems: ContentProblem[] = [];
  if (json.type !== 'doc') return [{ kind: 'unknown-node', type: '?' }];
  const walk = (
    children: JSONContent[] | undefined,
    allowed: ReadonlySet<string>,
    parent: NodeModel | null,
    depth: number,
  ) => {
    for (const child of children ?? []) {
      if (child.type === 'text') {
        if (!parent?.text) problems.push({ kind: 'misplaced-text', type: parent?.name ?? 'doc' });
        if (typeof child.text !== 'string') problems.push({ kind: 'misplaced-text', type: 'text' });
        for (const mark of child.marks ?? []) {
          const rules = model.marks.get(mark.type);
          if (!rules) problems.push({ kind: 'unknown-mark', type: '?' });
          else if (!parent?.marks.has(mark.type) || !isValidMarkValue(rules, mark.attrs ?? {}))
            problems.push({ kind: 'invalid-mark', type: mark.type });
        }
        continue;
      }
      const node = typeof child.type === 'string' ? model.nodes.get(child.type) : undefined;
      if (!node) {
        problems.push({ kind: 'unknown-node', type: '?' });
        continue;
      }
      if (!allowed.has(node.name)) problems.push({ kind: 'misplaced-node', type: node.name });
      if (depth > MAX_NESTING_DEPTH) {
        problems.push({ kind: 'too-deep', type: node.name });
        continue;
      }
      for (const [k, v] of Object.entries(child.attrs ?? {}))
        if (!isValidAttribute(node.attributes, k, v))
          problems.push({ kind: 'invalid-attribute', type: node.name });
      if (child.marks?.length) problems.push({ kind: 'invalid-mark', type: node.name });
      walk(child.content, node.children, node, depth + 1);
    }
  };
  if (json.attrs && Object.keys(json.attrs).length)
    problems.push({ kind: 'invalid-attribute', type: 'doc' });
  walk(json.content, model.root, null, 1);
  return problems;
}

/**
 * A copy of the page that fits the rules: unknown or misplaced nodes are left out (with what they
 * contain), unknown or misplaced marks dropped, invalid attributes reset to their default (left
 * out). Used when the server copies content (templates, duplicates), so content a non-conforming
 * client once stored is never carried into a new page.
 */
export function sanitizeDocumentJSON(
  json: JSONContent,
  model: ContentModel = documentContentModel(),
): JSONContent {
  const clean = (
    children: JSONContent[] | undefined,
    allowed: ReadonlySet<string>,
    parent: NodeModel | null,
    depth: number,
  ): JSONContent[] => {
    const out: JSONContent[] = [];
    for (const child of children ?? []) {
      if (child.type === 'text') {
        if (!parent?.text || typeof child.text !== 'string' || child.text === '') continue;
        const marks = (child.marks ?? []).filter((m) => {
          const rules = model.marks.get(m.type);
          return rules && parent.marks.has(m.type) && isValidMarkValue(rules, m.attrs ?? {});
        });
        out.push({ type: 'text', text: child.text, ...(marks.length ? { marks } : {}) });
        continue;
      }
      const node = typeof child.type === 'string' ? model.nodes.get(child.type) : undefined;
      if (!node || !allowed.has(node.name) || depth > MAX_NESTING_DEPTH) continue;
      const attrs = Object.fromEntries(
        Object.entries(child.attrs ?? {}).filter(
          ([k, v]) => v !== null && isValidAttribute(node.attributes, k, v),
        ),
      );
      const content = clean(child.content, node.children, node, depth + 1);
      out.push({
        type: node.name,
        ...(Object.keys(attrs).length ? { attrs } : {}),
        ...(content.length ? { content } : {}),
      });
    }
    return out;
  };
  return { type: 'doc', content: clean(json.content, model.root, null, 1) };
}

/** Node types whose `attachmentId` names a stored file (M7). */
export const ATTACHMENT_NODE_TYPES = ['image', 'fileAttachment'] as const;

/**
 * The page with every attachment id replaced through `map` (old id → new id), for a copy whose
 * files were copied to new attachments. An id with no copy is cleared, so the node shows as
 * unavailable instead of pointing at the original page's file.
 */
export function remapAttachmentIds(
  json: JSONContent,
  map: ReadonlyMap<string, string>,
): JSONContent {
  const walk = (node: JSONContent): JSONContent => {
    const next: JSONContent = { ...node };
    if ((ATTACHMENT_NODE_TYPES as readonly string[]).includes(node.type ?? '') && node.attrs) {
      const id = attachmentIdOf(node.attrs.attachmentId);
      const rest = { ...node.attrs };
      delete rest.attachmentId;
      const mapped = id ? map.get(id) : undefined;
      next.attrs = mapped ? { ...rest, attachmentId: mapped } : rest;
    }
    if (node.content) next.content = node.content.map(walk);
    return next;
  };
  return walk(json);
}
