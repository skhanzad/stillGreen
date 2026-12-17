import { defineConfig, devices } from '@playwright/test';

// pw-audit hands every trial a free port through PW_AUDIT_PORT so each run gets
// its own disposable app. Outside an audit we fall back to PORT or 4173.
const port = Number(process.env.PW_AUDIT_PORT ?? process.env.PORT ?? 4173);
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: './tests',
  timeout: 20_000,
  expect: { timeout: 3_000 },
  fullyParallel: false,
  retries: 0,
  reporter: 'list',
  use: {
    baseURL,
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'node app/server.mjs',
    url: `${baseURL}/health`,
    env: { PORT: String(port) },
    reuseExistingServer: false,
    timeout: 15_000,
  },
});
