import { describe, expect, it } from 'vitest';
import type { AuditEvent } from '../api/types';
import {
  AUDIT_ACTIONS,
  AUDIT_CATEGORIES,
  auditChanges,
  describeAudit,
  displayValue,
  isDenied,
  targetText,
} from './audit-format';

const ev = (action: string, metadata?: Record<string, unknown>, label?: string): AuditEvent => ({
  id: 'e',
  action,
  createdAt: '2026-12-10T10:00:00Z',
  ...(metadata ? { metadata } : {}),
  ...(label ? { target: { type: 'USER', id: 't', label } } : {}),
});

describe('describeAudit', () => {
  it('describes every action the backend records', () => {
    for (const action of Object.keys(AUDIT_ACTIONS)) {
      const text = describeAudit(ev(action, {}, 'Vera'));
      expect(text, action).not.toBe(action);
      expect(text.length).toBeGreaterThan(3);
    }
  });
  it('includes roles and changed fields', () => {
    expect(describeAudit(ev('member.role_changed', { from: 'VIEWER', to: 'ADMIN' }, 'Vera'))).toBe(
      "changed Vera's role from viewer to admin",
    );
    expect(
      describeAudit(
        ev('workspace.updated', {
          changes: { name: { from: 'A', to: 'B' }, slug: { from: 'a', to: 'b' } },
        }),
      ),
    ).toBe('updated the name, address');
    expect(describeAudit(ev('workspace.ownership_transfer_denied', {}, 'Adam'))).toContain(
      'wrong password',
    );
  });
  it('describes page events without titles', () => {
    expect(describeAudit(ev('document.trashed', { count: 3 }))).toBe('moved 3 pages to the trash');
    expect(describeAudit(ev('document.created', { visibility: 'PRIVATE' }))).toBe(
      'created a private page',
    );
    expect(describeAudit(ev('document.updated', { fields: ['title', 'iconEmoji'] }))).toBe(
      "changed a page's title, icon",
    );
    expect(describeAudit(ev('document.purged', { count: 1, reason: 'retention' }))).toBe(
      'deleted a page after 30 days in the trash',
    );
  });
  it('describes sharing events', () => {
    expect(describeAudit(ev('document.access_changed', { from: 'VIEW', access: 'EDIT' }))).toBe(
      "changed someone's access to a page from view to edit",
    );
    expect(describeAudit(ev('document.visibility_changed', { to: 'PRIVATE' }))).toBe(
      'made a page private',
    );
  });
  it('falls back to the raw action for unknown events', () => {
    expect(describeAudit(ev('something.new'))).toBe('something.new');
  });
});

describe('pages, copies and files (Phase 4)', () => {
  it('says where a new page came from, without its title', () => {
    expect(describeAudit(ev('document.created', { visibility: 'WORKSPACE' }))).toBe(
      'created a page',
    );
    expect(
      describeAudit(ev('document.created', { visibility: 'PRIVATE', source: 'BUILT_IN_TEMPLATE' })),
    ).toBe('created a private page from a built-in template');
    expect(describeAudit(ev('document.created', { source: 'TEMPLATE', filesCopied: 2 }))).toBe(
      'created a page from a workspace template',
    );
    expect(describeAudit(ev('document.created', { source: 'DUPLICATE' }))).toBe(
      'duplicated a page',
    );
    expect(describeAudit(ev('document.created', { source: 'DUPLICATE', template: true }))).toBe(
      'saved a page as a template',
    );
  });

  it('labels and describes file events, without file names', () => {
    expect(AUDIT_ACTIONS['attachment.uploaded']).toBe('File uploaded');
    expect(AUDIT_ACTIONS['attachment.deleted']).toBe('File deleted');
    expect(AUDIT_CATEGORIES.map((c) => c.value)).toContain('attachment');
    expect(describeAudit(ev('attachment.uploaded', { type: 'image/png', bytes: 2048 }))).toBe(
      'uploaded an image to a page (2.0 KB)',
    );
    expect(
      describeAudit(ev('attachment.uploaded', { type: 'application/pdf', bytes: 3 * 1048576 })),
    ).toBe('uploaded a PDF to a page (3.0 MB)');
    expect(describeAudit(ev('attachment.deleted', { type: 'application/pdf' }))).toBe(
      'deleted a PDF from a page',
    );
  });

  it('names targets that have no label by what they are', () => {
    expect(targetText({ type: 'DOCUMENT' })).toBe('page');
    expect(targetText({ type: 'ATTACHMENT' })).toBe('file');
    expect(targetText({ type: 'USER', label: 'Vera' })).toBe('Vera');
    expect(targetText(undefined)).toBe('—');
  });
});

describe('auditChanges and displayValue', () => {
  it('extracts before/after pairs', () => {
    expect(
      auditChanges(
        ev('workspace.settings_changed', {
          changes: {
            adminsCanInvite: { from: true, to: false },
            allowedEmailDomains: { from: [], to: ['acme.com'] },
          },
        }),
      ),
    ).toEqual([
      { field: 'admins can invite', from: 'Yes', to: 'No' },
      { field: 'allowed email domains', from: 'None', to: 'acme.com' },
    ]);
    expect(auditChanges(ev('member.role_changed', { from: 'EDITOR', to: 'VIEWER' }))).toEqual([
      { field: 'role', from: 'Editor', to: 'Viewer' },
    ]);
    expect(auditChanges(ev('member.joined', { role: 'VIEWER' }))).toEqual([]);
  });
  it('renders empty and icon values readably', () => {
    expect(displayValue(null)).toBe('—');
    expect(displayValue({ emoji: '🎨', color: 'INDIGO' })).toBe('🎨 indigo');
  });
  it('flags refused attempts', () => {
    expect(isDenied('member.remove_denied')).toBe(true);
    expect(isDenied('member.removed')).toBe(false);
  });
});
