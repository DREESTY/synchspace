import type { JSONContent } from '@tiptap/core';

/**
 * Built-in templates (Phase 4 M8): page structure as ProseMirror JSON in the shared schema.
 *
 * A new page created from one records the template's `key` (`content_source_key`); the collab
 * server writes this content into the page, server-side, the first time it is opened. The
 * backend knows the same keys (BuiltInTemplate.java; a backend test checks they match), and a test
 * here checks every template against the schema and the content rules.
 */
export interface BuiltInTemplate {
  /** Stable identifier, stored with pages created from it: never rename. */
  readonly key: string;
  readonly title: string;
  readonly description: string;
  readonly icon: string;
  readonly content: JSONContent;
}

const text = (t: string): JSONContent => ({ type: 'text', text: t });
const bold = (t: string): JSONContent => ({ type: 'text', text: t, marks: [{ type: 'bold' }] });
const p = (...content: JSONContent[]): JSONContent =>
  content.length ? { type: 'paragraph', content } : { type: 'paragraph' };
const h = (level: 1 | 2 | 3, t: string): JSONContent => ({
  type: 'heading',
  attrs: { level },
  content: [text(t)],
});
const bullets = (...items: string[]): JSONContent => ({
  type: 'bulletList',
  content: items.map((i) => ({ type: 'listItem', content: [p(...(i ? [text(i)] : []))] })),
});
const tasks = (...items: string[]): JSONContent => ({
  type: 'taskList',
  content: items.map((i) => ({
    type: 'taskItem',
    attrs: { checked: false },
    content: [p(...(i ? [text(i)] : []))],
  })),
});
const doc = (...content: JSONContent[]): JSONContent => ({ type: 'doc', content });

export const BUILT_IN_TEMPLATES: readonly BuiltInTemplate[] = [
  {
    key: 'meeting-notes',
    title: 'Meeting notes',
    description: 'Attendees, agenda, notes, decisions and action items.',
    icon: '📝',
    content: doc(
      p(bold('Date: ')),
      p(bold('Attendees: ')),
      h(2, 'Agenda'),
      bullets(''),
      h(2, 'Notes'),
      p(),
      h(2, 'Decisions'),
      bullets(''),
      h(2, 'Action items'),
      tasks(''),
    ),
  },
  {
    key: 'project-brief',
    title: 'Project brief',
    description: 'Problem, goals, scope, milestones and risks on one page.',
    icon: '🎯',
    content: doc(
      h(2, 'Problem'),
      p(text('What problem are we solving, and for whom?')),
      h(2, 'Goals'),
      bullets(''),
      h(2, 'Non-goals'),
      bullets(''),
      h(2, 'Scope'),
      p(),
      h(2, 'Milestones'),
      tasks(''),
      h(2, 'Risks and open questions'),
      bullets(''),
    ),
  },
  {
    key: 'decision-record',
    title: 'Decision record',
    description: 'Context, options considered, the decision and its consequences.',
    icon: '⚖️',
    content: doc(
      p(bold('Status: '), text('Proposed')),
      p(bold('Deciders: ')),
      h(2, 'Context'),
      p(),
      h(2, 'Options considered'),
      {
        type: 'orderedList',
        attrs: { start: 1 },
        content: [{ type: 'listItem', content: [p()] }],
      },
      h(2, 'Decision'),
      p(),
      h(2, 'Consequences'),
      bullets(''),
    ),
  },
  {
    key: 'weekly-plan',
    title: 'Weekly plan',
    description: 'Priorities, a day-by-day plan and a short review.',
    icon: '🗓️',
    content: doc(
      h(2, 'Top priorities'),
      tasks('', ''),
      h(2, 'Plan'),
      h(3, 'Monday'),
      tasks(''),
      h(3, 'Tuesday'),
      tasks(''),
      h(3, 'Wednesday'),
      tasks(''),
      h(3, 'Thursday'),
      tasks(''),
      h(3, 'Friday'),
      tasks(''),
      h(2, 'Review'),
      p(text('What went well, and what will change next week?')),
    ),
  },
];

/** The built-in template with this key, if there is one. */
export function builtInTemplate(key: string): BuiltInTemplate | undefined {
  return BUILT_IN_TEMPLATES.find((t) => t.key === key);
}
