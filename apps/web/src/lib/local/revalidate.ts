import { ApiError } from '../api/errors';
import { announcePage, unlessOpen } from './tab-sync';
import { pageOf, type LocalUserStore } from './user-store';

/**
 * Asks the server about every page this device holds a copy of, and lets go of the ones it says
 * are gone for this user (Phase 6 M4). Pages that are open learn it from the collaboration server
 * instead.
 *
 * Only one answer counts as lost access: a 404 from the API itself, with one of its two codes.
 * No answer, an error, an ended session or anything unexpected says nothing about the page:
 * nothing is deleted and it is asked again later.
 */
export type RevalidateDeps = {
  store: LocalUserStore;
  /** GET of the page, as the signed-in user; rejects with an ApiError. */
  fetchPage: (workspaceId: string, docId: string) => Promise<unknown>;
  /** Open in this tab, or still saving (other tabs: `unlessOpen`). */
  isOpen: (docId: string) => boolean;
  /** Still the same user's session, and still wanted. */
  isCurrent: () => boolean;
};

export type RevalidateResult = {
  /** False: some pages could not be asked about; try again later. */
  complete: boolean;
  lostPages: { workspaceId: string; docId: string }[];
  lostWorkspaces: string[];
  /** Unsaved edits were set aside. */
  setAside: boolean;
};

export type Verdict = 'readable' | 'page-lost' | 'workspace-lost' | 'unknown';

export function verdictOf(error: unknown): Verdict {
  if (!(error instanceof ApiError) || error.status !== 404) return 'unknown';
  if (error.code === 'DOCUMENT_NOT_FOUND') return 'page-lost';
  if (error.code === 'WORKSPACE_NOT_FOUND') return 'workspace-lost';
  return 'unknown'; // a proxy's 404, a missing route
}

export async function revalidateLocalCopies(deps: RevalidateDeps): Promise<RevalidateResult> {
  const { store, isCurrent, isOpen } = deps;
  const result: RevalidateResult = {
    complete: true,
    lostPages: [],
    lostWorkspaces: [],
    setAside: false,
  };
  // A page's own copy, and whole copies of it set aside earlier. What `refuse` kept isn't a copy.
  const copies = (await store.listCopies()).filter((c) => !c.record.reduced);
  const answers = new Map<string, Verdict>();
  for (const { record: copy, revision } of copies) {
    const { workspaceId } = copy;
    const docId = pageOf(copy);
    if (isOpen(docId)) continue;
    let verdict: Verdict | undefined = result.lostWorkspaces.includes(workspaceId)
      ? 'workspace-lost'
      : answers.get(docId);
    if (!verdict) {
      if (!isCurrent()) return { ...result, complete: false };
      try {
        await deps.fetchPage(workspaceId, docId);
        verdict = 'readable';
      } catch (e) {
        verdict = verdictOf(e);
        // The server can't be asked right now: neither can it about the others.
        const answered =
          e instanceof ApiError && e.status >= 400 && e.status < 500 && e.status !== 429;
        if (verdict === 'unknown' && !answered) return { ...result, complete: false };
      }
      // The answer was for whoever was signed in when it was asked.
      if (!isCurrent()) return { ...result, complete: false };
      answers.set(docId, verdict);
      if (verdict === 'workspace-lost') result.lostWorkspaces.push(workspaceId);
    }
    if (verdict === 'unknown') result.complete = false;
    if (verdict === 'readable' || verdict === 'unknown') continue;
    if (isOpen(docId)) continue; // opened meanwhile: its session decides
    const outcome = await unlessOpen(store.userId, docId, () =>
      store.refuse(docId, {
        reason: 'not-found',
        workspaceId,
        // Stored again since we listed it: not on this answer.
        unchangedSince: revision,
        ...(copy.docId === docId ? {} : { from: copy.docId }),
      }),
    );
    // Null: another tab has it open, and its session decides. Asked again until it is closed.
    if (outcome === null || outcome === 'changed') {
      result.complete = false;
      continue;
    }
    announcePage(store.userId, docId);
    result.lostPages.push({ workspaceId, docId });
    if (outcome === 'set-aside') result.setAside = true;
  }
  return result;
}
