import { defineConfig } from '@playwright/test';

const port = Number(process.env.PW_AUDIT_PORT ?? 4280);

export default defineConfig({
  testDir: './tests',
  timeout: 30_000,
  expect: { timeout: 1_500 },
  retries: 0,
  use: { baseURL: `http://127.0.0.1:${port}` },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
  webServer: {
    command: 'node server.mjs',
    url: `http://127.0.0.1:${port}/health`,
    env: { PORT: String(port) },
    reuseExistingServer: false,
  },
});
