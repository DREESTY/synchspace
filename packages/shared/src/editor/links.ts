/// <reference lib="dom" />
/**
 * The one link policy for documents: `http`, `https` and `mailto` only (PHASE_4_PLAN M6).
 *
 * Used when a link is typed, pasted or autolinked, and again when a link is rendered: a link can
 * reach the shared document without passing through this editor (another client writes Yjs
 * directly), so rendering never trusts a stored `href`.
 */
export const LINK_PROTOCOLS = ['http', 'https', 'mailto'] as const;

const SCHEME = /^([a-z][a-z0-9+.-]*):/i;
// Whitespace and control characters have no place in a link and are how scheme filters are fooled
// ("java\tscript:"), so their presence alone rejects it.
// eslint-disable-next-line no-control-regex
const FORBIDDEN = /[\s\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
// Something that looks like a host: "example.com", "www.example.com/path", "sub.example.co.uk:8080".
const BARE_HOST = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}(?::\d{1,5})?(?:[/?#].*)?$/i;

/**
 * The normalised link to store and render, or `null` if it is not allowed.
 *
 * - `https://example.com/a`, `HTTP://x.org` → their normalised form;
 * - `example.com/a`, `www.x.org` → `https://…`;
 * - `mailto:ada@example.com` → kept;
 * - anything else (`javascript:`, `data:`, `vbscript:`, `file:`, relative and protocol-relative
 *   paths, credentials in the URL, whitespace or control characters) → `null`.
 */
export function safeHref(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value || value.length > 2048 || FORBIDDEN.test(value)) return null;

  // A bare host first: "www.example.com:8080" would otherwise read as the scheme "www.example.com".
  // It always gets https:// in front, so it can never become another scheme.
  if (BARE_HOST.test(value)) return safeWeb(`https://${value}`);
  const scheme = SCHEME.exec(value)?.[1]?.toLowerCase();
  if (scheme === 'mailto') return safeMailto(value);
  if (scheme === 'http' || scheme === 'https') return safeWeb(value);
  return null;
}

function safeWeb(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  // "https://user:pass@bank.example@evil.example" style links hide where they lead.
  if (url.username || url.password) return null;
  if (!url.hostname) return null;
  return url.href;
}

function safeMailto(value: string): string | null {
  const address = value.slice('mailto:'.length);
  const at = address.indexOf('@');
  // A recipient before any "?subject=…": something@something, nothing that can break out.
  const recipient = address.split('?')[0] ?? '';
  if (at <= 0 || !/^[^<>"'`@]+@[^<>"'`@]+$/.test(recipient)) return null;
  return `mailto:${address}`;
}

/** Attributes every rendered link gets, whatever the stored mark says. */
export const LINK_RENDER_ATTRIBUTES = {
  target: '_blank',
  rel: 'noopener noreferrer nofollow',
} as const;
