import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv } from 'vite';
import { geocodeMiddleware } from './server/geocode.ts';

const appRoot = fileURLToPath(new URL('.', import.meta.url));
const webRoot = fileURLToPath(new URL('./web', import.meta.url));

export default defineConfig(({ mode }) => {
  const isPublic = process.env.POOL_SHARK_PUBLIC === '1';
  const env = loadEnv(mode, appRoot, 'VITE_POOL_SHARK_');
  for (const layer of ['STREET', 'AERIAL']) {
    if (
      env[`VITE_POOL_SHARK_${layer}_TILES`] &&
      !env[`VITE_POOL_SHARK_${layer}_ATTRIBUTION`]?.trim()
    ) {
      throw new Error(`Custom ${layer.toLowerCase()} tiles require provider attribution.`);
    }
  }
  if (env.VITE_POOL_SHARK_STREET_STYLE && !env.VITE_POOL_SHARK_STREET_ATTRIBUTION?.trim())
    throw new Error('Custom street styles require provider attribution.');
  const unavailable = (
    req: import('node:http').IncomingMessage,
    res: import('node:http').ServerResponse,
    next: () => void,
  ) => {
    if (!req.url?.startsWith('/api/discovery')) return next();
    res.writeHead(503, { 'Content-Type': 'application/json' }).end(
      JSON.stringify({
        error: 'The discovery agent is not running. Start Pool Shark with npm run discovery.',
      }),
    );
  };
  return {
    root: webRoot,
    base: isPublic ? '/poolshark/' : '/',
    define: { __POOL_SHARK_PUBLIC__: JSON.stringify(isPublic) },
    envDir: appRoot,
    plugins: [
      react(),
      {
        name: 'pool-shark-address-search',
        configureServer(server) {
          if (isPublic) return;
          server.middlewares.use(geocodeMiddleware());
          if (mode !== 'discovery') server.middlewares.use(unavailable);
        },
        configurePreviewServer(server) {
          if (isPublic) return;
          server.middlewares.use(geocodeMiddleware());
          if (mode !== 'discovery') server.middlewares.use(unavailable);
        },
      },
    ],
    server: { host: '127.0.0.1', port: 5194, strictPort: true, fs: { allow: [appRoot] } },
    preview: { host: '127.0.0.1', port: 5194, strictPort: true },
    build: {
      license: { fileName: 'licenses/DEPENDENCIES.md' },
      outDir: '../dist',
      emptyOutDir: true,
    },
  };
});
