import { QueryClient, type InfiniteData } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { summary } from '@/test/documents';
import type { DocumentPage } from '../api/types';
import { docKeys } from './hooks';
import { applyMove, canCreateTopLevel, canDelete, canEdit, daysLeft } from './tree';

const WS = 'ws-1';
const data = (ids: string[], parentId?: string): InfiniteData<DocumentPage, string> => ({
  pages: [
    { items: ids.map((id) => summary({ id, title: id, ...(parentId ? { parentId } : {}) })) },
  ],
  pageParams: [''],
});
const ids = (qc: QueryClient, parent: string | null) =>
  qc
    .getQueryData<InfiniteData<DocumentPage, string>>(docKeys.children(WS, parent))!
    .pages.flatMap((p) => p.items.map((d) => d.id));

describe('document tree rules', () => {
  it('mirror the API: who may create, edit and delete', () => {
    expect(['OWNER', 'ADMIN', 'EDITOR'].every((r) => canCreateTopLevel(r as never))).toBe(true);
    expect(canCreateTopLevel('VIEWER')).toBe(false);
    expect(canEdit('EDIT') && canEdit('MANAGE')).toBe(true);
    expect(canEdit('COMMENT') || canEdit('VIEW')).toBe(false);
    expect(canDelete('ADMIN', 'someone', 'me')).toBe(true);
    expect(canDelete('EDITOR', 'me', 'me')).toBe(true);
    expect(canDelete('EDITOR', 'someone', 'me')).toBe(false);
    expect(canDelete('VIEWER', 'me', 'me')).toBe(false);
  });

  it('counts the days left in the trash', () => {
    const now = Date.parse('2026-12-10T00:00:00Z');
    expect(daysLeft('2026-12-20T00:00:00Z', now)).toBe(10);
    expect(daysLeft('2026-12-10T12:00:00Z', now)).toBe(1);
    expect(daysLeft('2026-12-09T00:00:00Z', now)).toBe(0);
  });

  it('applies a move to the cached lists and undoes it exactly', () => {
    const qc = new QueryClient();
    qc.setQueryData(docKeys.children(WS, null), data(['a', 'b', 'c']));
    qc.setQueryData(docKeys.children(WS, 'b'), data(['b1'], 'b'));
    const a = summary({ id: 'a', title: 'a' });

    const undo = applyMove(qc, WS, a, { parentId: 'b', afterId: 'b1' });
    expect(ids(qc, null)).toEqual(['b', 'c']);
    expect(ids(qc, 'b')).toEqual(['b1', 'a']);
    undo();
    expect(ids(qc, null)).toEqual(['a', 'b', 'c']);
    expect(ids(qc, 'b')).toEqual(['b1']);

    applyMove(qc, WS, summary({ id: 'c', title: 'c' }), { parentId: null, beforeId: 'a' });
    expect(ids(qc, null)).toEqual(['c', 'a', 'b']);
  });

  it('marks a page that receives its first child as expandable', () => {
    const qc = new QueryClient();
    qc.setQueryData(docKeys.children(WS, null), data(['a', 'b']));
    applyMove(qc, WS, summary({ id: 'a', title: 'a' }), { parentId: 'b' });
    const b = qc
      .getQueryData<InfiniteData<DocumentPage, string>>(docKeys.children(WS, null))!
      .pages[0]!.items.find((d) => d.id === 'b');
    expect(b?.hasChildren).toBe(true);
  });
});
