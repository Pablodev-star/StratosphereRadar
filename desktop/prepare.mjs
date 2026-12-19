// Copies the web build (../dist) and the shared relay into the desktop package.
import { cpSync, rmSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, '..', 'dist');
if (!existsSync(join(dist, 'index.html'))) { console.error('Build the web app first: npm run build (in the repository root)'); process.exit(1); }
rmSync(join(here, 'app'), { recursive: true, force: true });
cpSync(dist, join(here, 'app'), { recursive: true });
cpSync(join(here, '..', 'relay', 'relay-core.mjs'), join(here, 'relay-core.mjs'));
cpSync(join(here, '..', 'public', 'icons', 'icon-512.png'), join(here, 'icon.png'));
console.log('desktop app prepared');
