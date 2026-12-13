import { createHash, createHmac } from 'node:crypto';

/**
 * Read-only checks against the local object storage (MinIO), so a spec can prove that the files
 * the database knows about exist and nothing else is left behind. Signs ListObjectsV2 requests
 * with AWS Signature V4 using the development credentials (`.env.example`); never used to change
 * anything.
 */
const ENDPOINT = process.env.STORAGE_ENDPOINT ?? 'http://localhost:9000';
const BUCKET = process.env.STORAGE_BUCKET ?? 'syncspace-dev';
const REGION = process.env.STORAGE_REGION ?? 'us-east-1';
const ACCESS = process.env.STORAGE_ACCESS_KEY ?? 'syncspace';
const SECRET = process.env.STORAGE_SECRET_KEY ?? 'dev-only-storage-secret';

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const hmac = (key: Buffer | string, s: string) => createHmac('sha256', key).update(s).digest();
/** RFC 3986 encoding, as SigV4 wants it. */
const enc = (s: string) =>
  encodeURIComponent(s).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );

/** Every object key under `prefix` (all pages of the listing). */
export async function listObjects(prefix: string): Promise<string[]> {
  const keys: string[] = [];
  let token: string | undefined;
  do {
    const params: Record<string, string> = { 'list-type': '2', prefix };
    if (token) params['continuation-token'] = token;
    const xml = await signedGet(`/${BUCKET}`, params);
    for (const m of xml.matchAll(/<Key>([^<]*)<\/Key>/g)) keys.push(decodeXml(m[1]!));
    token = /<IsTruncated>true<\/IsTruncated>/.test(xml)
      ? decodeXml(/<NextContinuationToken>([^<]*)</.exec(xml)?.[1] ?? '')
      : undefined;
  } while (token);
  return keys.sort();
}

/** The object keys of a workspace's attachments (`ws/{id}/att/…`). */
export const attachmentObjects = (workspaceId: string) => listObjects(`ws/${workspaceId}/att/`);

function decodeXml(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

async function signedGet(path: string, params: Record<string, string>): Promise<string> {
  const url = new URL(ENDPOINT);
  const now = new Date();
  const amzDate = now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
  const day = amzDate.slice(0, 8);
  const query = Object.keys(params)
    .sort()
    .map((k) => `${enc(k)}=${enc(params[k]!)}`)
    .join('&');
  const payload = sha256('');
  const headers = `host:${url.host}\nx-amz-content-sha256:${payload}\nx-amz-date:${amzDate}\n`;
  const signed = 'host;x-amz-content-sha256;x-amz-date';
  const canonical = ['GET', path, query, headers, signed, payload].join('\n');
  const scope = `${day}/${REGION}/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
  let key = hmac(`AWS4${SECRET}`, day);
  key = hmac(key, REGION);
  key = hmac(key, 's3');
  key = hmac(key, 'aws4_request');
  const signature = createHmac('sha256', key).update(toSign).digest('hex');
  const res = await fetch(`${url.origin}${path}?${query}`, {
    headers: {
      'x-amz-date': amzDate,
      'x-amz-content-sha256': payload,
      Authorization: `AWS4-HMAC-SHA256 Credential=${ACCESS}/${scope}, SignedHeaders=${signed}, Signature=${signature}`,
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`storage listing failed: ${res.status} ${text.slice(0, 200)}`);
  return text;
}
