import { defineConfig } from 'vite';
import { relayMiddleware } from './relay/relay-core.mjs';

const relay = () => ({
  name: 'stratosphere-relay',
  configureServer(s) { s.middlewares.use(relayMiddleware()); },
  configurePreviewServer(s) { s.middlewares.use(relayMiddleware()); },
});

export default defineConfig({
  base: './',
  plugins: [relay()],
  build: { target: 'es2022', chunkSizeWarningLimit: 2000, assetsInlineLimit: 0 },
  worker: { format: 'es' },
  server: { host: true },
});
