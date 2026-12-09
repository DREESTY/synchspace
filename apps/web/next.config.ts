import type { NextConfig } from 'next';

const backendUrl = process.env.BACKEND_URL ?? 'http://localhost:8080';

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // Standalone output (for container images) needs symlink rights on Windows, so it is opt-in.
  ...(process.env.NEXT_OUTPUT_STANDALONE === 'true' ? { output: 'standalone' as const } : {}),
  transpilePackages: ['@syncspace/shared'],
  // Same-origin API proxy: the browser only talks to this origin, which keeps the
  // refresh-token cookie first-party (ARCHITECTURE.md §2, ADR 3).
  async rewrites() {
    return [{ source: '/api/:path*', destination: `${backendUrl}/api/:path*` }];
  },
};

export default nextConfig;
