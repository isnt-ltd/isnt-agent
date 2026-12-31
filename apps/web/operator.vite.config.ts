import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
// Separate entry/build keeps the established chat application and running services untouched.
export default defineConfig({
  plugins: [react()],
  base: './',
  server: { host: '127.0.0.1', port: 5184, strictPort: true, proxy: { '/api': 'http://127.0.0.1:3001' } },
  build: { outDir: '.artifacts/operator-preview', emptyOutDir: true, rollupOptions: { input: 'operator.html' } },
});
