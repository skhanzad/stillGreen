// Minimal checkout app for the pw-audit compare fixtures. No state survives a restart.
import { createServer } from 'node:http';
import { ITEMS, totalCents } from './pricing.mjs';
import { PAYMENT } from './payment.mjs';

const port = Number(process.env.PORT ?? 4310);
const money = (cents) => `$${(cents / 100).toFixed(2)}`;

const checkout = () => `<!doctype html><html><head><meta charset="utf-8"><title>Checkout</title></head><body>
<table aria-label="Cart">${ITEMS.map((item) => `<tr><td>${item.name}</td><td>${money(item.price)}</td></tr>`).join('')}</table>
<p id="total">Total: ${money(totalCents(ITEMS))}</p>
<button id="pay" type="button">Pay</button>
<p id="status" role="status"></p>
<script>
document.querySelector('#pay').addEventListener('click', async () => {
  const response = await fetch('/api/payment', { method: 'POST' });
  const body = await response.json();
  document.querySelector('#status').textContent = body.ok ? 'Payment accepted' : 'Payment failed: ' + body.error;
});
</script>
</body></html>`;

createServer((req, res) => {
  if (req.url === '/health') return res.end('ok');
  if (req.url === '/api/payment' && req.method === 'POST') {
    res.writeHead(PAYMENT.status, { 'content-type': 'application/json', ...(PAYMENT.headers ?? {}) });
    return res.end(JSON.stringify(PAYMENT.body));
  }
  if (req.url === '/checkout') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(checkout());
  }
  res.writeHead(404);
  res.end('not found');
}).listen(port, '127.0.0.1');
