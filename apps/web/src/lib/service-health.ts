import { ServiceHealth } from '@syncspace/shared';

export interface ServiceStatus {
  name: string;
  url: string;
  status: 'UP' | 'DOWN' | 'UNREACHABLE';
  checks?: Record<string, string>;
}

/** Fetches a service health endpoint; never throws, so one dead service can't break the page. */
export async function fetchServiceStatus(
  name: string,
  url: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 3_000,
): Promise<ServiceStatus> {
  try {
    const res = await fetchImpl(url, {
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const parsed = ServiceHealth.safeParse(await res.json());
    if (!parsed.success) return { name, url, status: 'DOWN' };
    return {
      name,
      url,
      status: res.ok ? parsed.data.status : 'DOWN',
      ...(parsed.data.checks ? { checks: parsed.data.checks } : {}),
    };
  } catch {
    return { name, url, status: 'UNREACHABLE' };
  }
}
