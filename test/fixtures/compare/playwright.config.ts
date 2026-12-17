import { defineConfig } from '@playwright/test';

// Fixture for `pw-audit compare`: each run gets its own port, so its own disposable app.
const port = Number(process.env.PW_AUDIT_PORT ?? 4310);

export default defineConfig({
  testDir: './tests',
  timeout: 15_000,
  expect: { timeout: 1_500 },
  retries: 0,
  snapshotPathTemplate: '{testDir}/__snapshots__/{arg}{ext}',
  use: { baseURL: `http://127.0.0.1:${port}` },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
  webServer: {
    command: 'node app/server.mjs',
    url: `http://127.0.0.1:${port}/health`,
    env: { PORT: String(port) },
    reuseExistingServer: false,
  },
});
