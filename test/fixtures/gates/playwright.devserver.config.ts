import base from './playwright.config';

// A config that ignores PW_AUDIT_PORT and asks to reuse a running dev server (Playwright's default
// template does this outside CI). pw-audit must never audit against that live server.
const port = Number(process.env.DEV_PORT ?? 4399);

export default {
  ...base,
  use: { ...base.use, baseURL: `http://127.0.0.1:${port}` },
  webServer: { ...(base.webServer as object), url: `http://127.0.0.1:${port}/health`, env: { PORT: String(port) }, reuseExistingServer: true },
};
