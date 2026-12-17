// Checkout app for the pw-audit compare demo. No state survives a restart.
import { createServer } from 'node:http';
import { ITEMS, totalCents } from './pricing.mjs';
import { charge } from './payment.mjs';

const port = Number(process.env.PORT ?? 4174);
const money = (cents) => `$${(cents / 100).toFixed(2)}`;
const esc = (text) => String(text).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

const page = () => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Checkout</title>
<style>
  body { font: 18px/1.5 Georgia, serif; background: #f6f1e7; color: #1d1b16; margin: 0; padding: 48px; }
  main { max-width: 520px; margin: auto; background: #fffdf8; border: 2px solid #1d1b16; padding: 28px 32px; box-shadow: 8px 8px 0 #1d1b16; }
  h1 { font-size: 26px; margin: 0 0 16px; letter-spacing: .02em; }
  table { width: 100%; border-collapse: collapse; }
  td { padding: 8px 0; border-bottom: 1px dashed #b9ae98; }
  td:last-child { text-align: right; font-variant-numeric: tabular-nums; }
  #total { font-size: 22px; font-weight: bold; text-align: right; margin: 18px 0; }
  button { font: inherit; background: #1d1b16; color: #fffdf8; border: 0; padding: 10px 22px; cursor: pointer; }
  [role=status] { min-height: 1.5em; margin-top: 14px; font-style: italic; }
</style></head><body><main>
<h1>Your order</h1>
<table aria-label="Cart">${ITEMS.map((item) => `<tr><td>${esc(item.name)}</td><td>${money(item.price)}</td></tr>`).join('')}</table>
<p id="total" data-testid="total">Total: ${money(totalCents(ITEMS))}</p>
<button id="pay" type="button">Pay</button>
<p role="status"></p>
<script>
document.querySelector('#pay').addEventListener('click', async () => {
  const response = await fetch('/api/payment', { method: 'POST' });
  const body = await response.json();
  document.querySelector('[role=status]').textContent = body.ok ? 'Payment accepted' : 'Payment failed: ' + body.error;
});
</script>
</main></body></html>`;

createServer(async (req, res) => {
  if (req.url === '/health') return res.end('ok');
  if (req.url === '/api/payment' && req.method === 'POST') {
    const result = await charge(totalCents(ITEMS));
    res.writeHead(result.status, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(result.body));
  }
  if (req.url === '/checkout') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(page());
  }
  res.writeHead(404);
  res.end('not found');
}).listen(port, '127.0.0.1');
