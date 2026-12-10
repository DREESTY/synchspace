import { expect } from '@playwright/test';

const MAILPIT = process.env.MAILPIT_URL ?? 'http://localhost:8025';

interface Summary {
  ID: string;
  Subject: string;
  Created: string;
}

/** Waits for an email to `to` whose subject contains `subject`, newer than `since`. */
export async function waitForEmail(
  to: string,
  subject: string,
  since = new Date(0),
): Promise<{ subject: string; text: string }> {
  let found: Summary | undefined;
  await expect
    .poll(
      async () => {
        const res = await fetch(
          `${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:"${to}"`)}`,
        );
        const body = (await res.json()) as { messages: Summary[] };
        found = body.messages.find(
          (m) => m.Subject.includes(subject) && new Date(m.Created) >= since,
        );
        return !!found;
      },
      { message: `email "${subject}" to ${to}`, timeout: 20_000, intervals: [250, 500, 1000] },
    )
    .toBe(true);
  const msg = (await (await fetch(`${MAILPIT}/api/v1/message/${found!.ID}`)).json()) as {
    Subject: string;
    Text: string;
  };
  return { subject: msg.Subject, text: msg.Text };
}

/** The link in an auth or invitation email (token in the #fragment). */
export function linkFrom(
  text: string,
  path: '/verify-email' | '/reset-password' | '/invite',
): string {
  const m = text.match(new RegExp(String.raw`https?://\S+${path}#token=[A-Za-z0-9_-]+`));
  if (!m) throw new Error(`No ${path} link in email:\n${text}`);
  return m[0];
}
