// Tiny dependency-free server for the checkout demo.
// Each Playwright run starts its own instance (see playwright.config.ts → webServer),
// so every audit trial gets a dedicated, disposable local app.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const publicDir = fileURLToPath(new URL('./public/', import.meta.url));
const host = '127.0.0.1';
const port = Number(process.env.PORT ?? 4173);

const contentTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};

const shippingRates = [
  { id: 'standard', label: 'Standard', eta: '5–7 business days', price: 0 },
  { id: 'express', label: 'Express', eta: '2 business days', price: 9.99 },
  { id: 'overnight', label: 'Overnight', eta: 'Next business day', price: 24.99 },
];

// Two builds of the same checkout page: the shipped (broken) one and the fixed one.
const checkoutVariants = {
  '/checkout/broken': 'dropdown-broken.js',
  '/checkout/fixed': 'dropdown-fixed.js',
};

function send(res, status, type, body) {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(body);
}

async function serveStatic(res, pathname) {
  const file = normalize(join(publicDir, pathname === '/' ? 'index.html' : pathname));
  if (!file.startsWith(publicDir.endsWith(sep) ? publicDir : publicDir + sep)) {
    return send(res, 403, 'text/plain', 'forbidden');
  }
  try {
    const body = await readFile(file);
    return send(res, 200, contentTypes[extname(file)] ?? 'application/octet-stream', body);
  } catch {
    return send(res, 404, 'text/plain', 'not found');
  }
}

const server = createServer(async (req, res) => {
  const { pathname } = new URL(req.url ?? '/', `http://${host}`);
  if (pathname === '/health') return send(res, 200, 'text/plain', 'ok');
  if (pathname === '/api/shipping-rates') {
    return send(res, 200, 'application/json', JSON.stringify(shippingRates));
  }
  const dropdownScript = checkoutVariants[pathname];
  if (dropdownScript) {
    const template = await readFile(join(publicDir, 'checkout.html'), 'utf8');
    const variant = pathname.split('/').pop();
    const html = template
      .replaceAll('__DROPDOWN_SCRIPT__', dropdownScript)
      .replaceAll('__BUILD__', variant);
    return send(res, 200, contentTypes['.html'], html);
  }
  return serveStatic(res, pathname);
});

server.listen(port, host, () => {
  console.log(`checkout demo listening on http://${host}:${port}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
