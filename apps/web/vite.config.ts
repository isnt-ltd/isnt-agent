import { readFileSync } from 'node:fs';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, '.', 'VITE_');
  return {
    plugins: [
      react(),
      {
        name: 'framework-notices',
        generateBundle() {
          const text = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
          this.emitFile({ type: 'asset', fileName: 'LICENSE', source: text('../../LICENSE') });
          const fonts = [
            '../../docs/landing/assets/Archivo-OFL.txt',
            '../../docs/landing/assets/Inter-Tight-OFL.txt',
            './src/shared-run/brand/InstrumentSans-OFL.txt',
            './src/shared-run/brand/SpaceGrotesk-OFL.txt',
          ];
          this.emitFile({
            type: 'asset',
            fileName: 'FONT-LICENSES.txt',
            source: fonts.map(text).join('\n'),
          });
        },
      },
    ],
    server: {
      port: 5173,
      strictPort: true,
      proxy: { '/api': env.VITE_API_PROXY_TARGET || 'http://127.0.0.1:3001' },
    },
    build: {
      license: { fileName: 'DEPENDENCIES.md' },
      outDir: 'dist',
      emptyOutDir: true,
      rollupOptions: {
        input: ['index.html', 'operator.html', 'public-summary.html', 'shared-run.html'],
      },
    },
  };
});
