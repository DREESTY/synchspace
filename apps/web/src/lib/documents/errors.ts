import { ApiError } from '../api/errors';
import { workspaceErrorMessage } from '../workspaces/errors';

/** Friendly text for document-API error codes; anything else falls back to the workspace messages. */
const MESSAGES: Record<string, string> = {
  // Deliberately the same text for "missing" and "not yours to see": private pages stay invisible.
  DOCUMENT_NOT_FOUND: "This page doesn't exist or you don't have access to it.",
  PARENT_NOT_FOUND: "The page you chose doesn't exist or you don't have access to it.",
  DOCUMENT_FORBIDDEN: "You don't have permission to do that on this page.",
  DOCUMENT_IN_TRASH: 'This page is in the trash. Restore it first.',
  DOCUMENT_NOT_IN_TRASH: 'Move the page to the trash before deleting it for good.',
  DOCUMENT_ID_CONFLICT: "This page couldn't be created. Try again.",
  DOCUMENT_CYCLE: "A page can't be moved inside itself or one of its sub-pages.",
  DOCUMENT_DEPTH_LIMIT: 'Pages can be nested at most 10 levels deep.',
  SIBLING_NOT_FOUND: 'The pages around this spot changed. Refresh and try again.',
  TEMPLATE_NOT_IN_TREE: "Templates can't be placed in the page tree.",
  VERSION_CONFLICT:
    'Someone else changed this page just now. We loaded the latest version; try again.',
};

export function documentErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    const m = MESSAGES[err.code];
    if (m) return m;
  }
  return workspaceErrorMessage(err);
}
