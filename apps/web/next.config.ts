import type { NextConfig } from 'next';

const backendUrl = process.env.BACKEND_URL ?? 'http://localhost:8080';

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // Standalone output (for container images) needs symlink rights on Windows, so it is opt-in.
  ...(process.env.NEXT_OUTPUT_STANDALONE === 'true' ? { output: 'standalone' as const } : {}),
  // Keep the payload of visited routes in the open tab, so pages opened before can be opened again
  // offline (Phase 6 M3). Routes hold no user data: every page loads its own, with access checks.
  experimental: { staleTimes: { dynamic: 24 * 60 * 60 } },
  transpilePackages: ['@syncspace/shared'],
  // Same-origin API proxy: the browser only talks to this origin, which keeps the
  // refresh-token cookie first-party (ARCHITECTURE.md §2, ADR 3).
  async rewrites() {
    return [{ source: '/api/:path*', destination: `${backendUrl}/api/:path*` }];
  },
};

export default nextConfig;
