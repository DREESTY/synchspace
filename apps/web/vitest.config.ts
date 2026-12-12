import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [react()],
  resolve: {
    // Order matters: the editor subpath before the package root.
    alias: [
      {
        find: /^@syncspace\/shared\/editor$/,
        replacement: fileURLToPath(
          new URL('../../packages/shared/src/editor/index.ts', import.meta.url),
        ),
      },
      {
        find: /^@syncspace\/shared$/,
        replacement: fileURLToPath(new URL('../../packages/shared/src/index.ts', import.meta.url)),
      },
      { find: /^@\//, replacement: `${fileURLToPath(new URL('./src', import.meta.url))}/` },
    ],
  },
  test: {
    include: ['src/**/*.test.{ts,tsx}'],
    environment: 'jsdom',
    environmentOptions: { jsdom: { url: 'http://localhost:3000/' } },
    setupFiles: ['./src/test/setup.ts'],
    restoreMocks: true,
    // Interaction tests drive several dialogs with user-event; leave headroom under parallel load.
    testTimeout: 15_000,
  },
});
