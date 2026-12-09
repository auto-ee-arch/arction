import { defineConfig, type UserConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

const viteBasePath =
  (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
    ?.VITE_BASE_PATH ?? '/arction/';

export default defineConfig({
  base: viteBasePath,
  plugins: [react()] as UserConfig['plugins'],
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: './src/testSetup.ts',
  },
});
