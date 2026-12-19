// Local server for the desktop app: serves the web build and the data relay on 127.0.0.1.
import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { join, normalize, extname } from 'node:path';
import { relayMiddleware } from './relay-core.mjs';

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.bin': 'application/octet-stream', '.wasm': 'application/wasm', '.ico': 'image/x-icon' };

export function startServer(root, port = 0) {
  const relay = relayMiddleware();
  const server = http.createServer((req, res) => {
    relay(req, res, async () => {
      try {
        const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
        let file = normalize(join(root, path));
        if (!file.startsWith(normalize(root))) { res.writeHead(403); return res.end(); }
        if ((await stat(file).catch(() => null))?.isDirectory()) file = join(file, 'index.html');
        const body = await readFile(file);
        res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
        res.end(body);
      } catch { res.writeHead(404); res.end('not found'); }
    });
  });
  return new Promise(resolve => server.listen(port, '127.0.0.1', () => resolve({ server, port: server.address().port })));
}

// node server.mjs [port]: run the desktop server without Electron (any browser can open it)
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split(/[\\/]/).pop())) {
  const { port } = await startServer(join(import.meta.dirname, 'app'), +(process.argv[2] || 5180));
  console.log(`Stratosphere Radar on http://127.0.0.1:${port}`);
}
