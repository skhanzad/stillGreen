import { defineConfig } from '@playwright/test';

// pw-audit gives every run its own port (PW_AUDIT_PORT), so every run gets its own app.
const port = Number(process.env.PW_AUDIT_PORT ?? process.env.PORT ?? 4174);

export default defineConfig({
  testDir: './tests',
  timeout: 15_000,
  expect: { timeout: 1_500 },
  retries: 0,
  reporter: 'line',
  use: { baseURL: `http://127.0.0.1:${port}` },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
  webServer: {
    command: 'node app/server.mjs',
    url: `http://127.0.0.1:${port}/health`,
    env: { PORT: String(port) },
    reuseExistingServer: false,
  },
});
