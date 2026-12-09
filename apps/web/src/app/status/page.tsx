import { fetchServiceStatus, type ServiceStatus } from '@/lib/service-health';

export const dynamic = 'force-dynamic';

const BADGE: Record<ServiceStatus['status'], string> = {
  UP: 'bg-emerald-100 text-emerald-800',
  DOWN: 'bg-amber-100 text-amber-800',
  UNREACHABLE: 'bg-rose-100 text-rose-800',
};

export default async function StatusPage() {
  const backendUrl = process.env.BACKEND_URL ?? 'http://localhost:8080';
  const collabUrl = process.env.COLLAB_HEALTH_URL ?? 'http://localhost:1234/health';

  const services = await Promise.all([
    fetchServiceStatus('Backend API', `${backendUrl}/api/v1/health`),
    fetchServiceStatus('Collaboration server', collabUrl),
  ]);
  const web: ServiceStatus = { name: 'Web app', url: '/', status: 'UP' };

  return (
    <main className="mx-auto max-w-2xl px-6 py-16">
      <h1 className="text-3xl font-semibold tracking-tight">SyncSpace</h1>
      <p className="mt-2 text-slate-600">Foundation status — Phase 1</p>
      <ul className="mt-8 divide-y divide-slate-200 rounded-lg border border-slate-200 bg-white">
        {[web, ...services].map((s) => (
          <li key={s.name} className="flex items-center justify-between px-5 py-4">
            <div>
              <p className="font-medium">{s.name}</p>
              {s.checks && (
                <p className="text-sm text-slate-500">
                  {Object.entries(s.checks)
                    .map(([k, v]) => `${k}: ${v}`)
                    .join(' · ')}
                </p>
              )}
            </div>
            <span className={`rounded-full px-3 py-1 text-sm font-medium ${BADGE[s.status]}`}>
              {s.status}
            </span>
          </li>
        ))}
      </ul>
    </main>
  );
}
