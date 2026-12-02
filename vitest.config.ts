import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
export default defineConfig({
  plugins: [react()],
  test: {
    globals: true,
    setupFiles: ['tests/setup.ts'],
    environmentMatchGlobs: [['tests/server/**', 'node'], ['tests/chain/**', 'node'], ['tests/scan/**', 'node']],
    environment: 'jsdom',
  },
});
