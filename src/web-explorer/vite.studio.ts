import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  base: './',
  publicDir: false,
  plugins: [react()],
  build: {
    outDir: '../desktop/build/ui',
    emptyOutDir: true,
    rollupOptions: { input: 'studio.html' },
  },
});
