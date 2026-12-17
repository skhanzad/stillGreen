// Minimal app for the pw-audit gate fixtures: a menu button whose handler is missing.
import { createServer } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';

// Like Vite or webpack, write a cache into node_modules on start. Under pw-audit this must land in
// the disposable copy, never in the original project's node_modules.
if (process.env.PW_AUDIT) {
  mkdirSync('node_modules/.cache/pw-audit-gate', { recursive: true });
  writeFileSync('node_modules/.cache/pw-audit-gate/started', String(process.pid));
}

const port = Number(process.env.PORT ?? 4280);
const page = (handler) => `<!doctype html><html><head><title>Gates</title></head><body>
<button id="toggle" type="button">Open menu</button>
<ul id="menu" role="menu" aria-label="Main menu" hidden><li role="menuitem">Profile</li></ul>
<script>${handler ? "document.querySelector('#toggle').addEventListener('click', () => { document.querySelector('#menu').hidden = false; });" : '/* handler missing */'}</script>
</body></html>`;

createServer((req, res) => {
  if (req.url === '/health') return res.end('ok');
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(page(req.url === '/fixed'));
}).listen(port, '127.0.0.1');
