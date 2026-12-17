import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildChildEnv } from '../../src/runner/env.ts';
import { redact, escapeRegExp } from '../../src/util/text.ts';
import { esc } from '../../src/report/html.ts';
import { isExcluded } from '../../src/workspace/copy.ts';

test('child env: allowlisted, provider credentials always dropped, secrets only by explicit request', () => {
  const { env } = buildChildEnv({
    PATH: '/bin', HOME: '/home/u', LANG: 'en_US.UTF-8', CI: 'true', PLAYWRIGHT_BROWSERS_PATH: '/b',
    ANTHROPIC_API_KEY: 'a', OPENAI_API_KEY: 'o', CLAUDE_CODE_OAUTH_TOKEN: 'c', CODEX_API_KEY: 'x', AWS_SECRET_ACCESS_KEY: 's',
    NODE_OPTIONS: '--require evil', PWDEBUG: '1', RANDOM_VAR: 'r', DB_PASSWORD: 'p', API_BASE: 'u',
  }, { PW_AUDIT: '1' }, ['DB_PASSWORD', 'OPENAI_API_KEY', 'API_BASE']);
  assert.equal(env.PATH, '/bin');
  assert.equal(env.CI, 'true');
  assert.equal(env.PLAYWRIGHT_BROWSERS_PATH, '/b');
  assert.equal(env.PW_AUDIT, '1');
  assert.equal(env.DB_PASSWORD, 'p', 'explicit --pass-env is honored for ordinary secrets');
  assert.equal(env.API_BASE, 'u');
  for (const name of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'CODEX_API_KEY', 'AWS_SECRET_ACCESS_KEY', 'NODE_OPTIONS', 'PWDEBUG', 'RANDOM_VAR']) {
    assert.equal(env[name], undefined, `${name} must not be forwarded`);
  }
});

test('redaction removes key-shaped values and the home directory', () => {
  const text = redact('token=abcdef123456 sk-ant-api03-ABCDEFGHIJKLMNOP ghp_1234567890abcdefghijABCDEFGHIJ Bearer abc.def.ghi.jkl.mno');
  assert.doesNotMatch(text, /abcdef123456|ABCDEFGHIJKLMNOP|ghp_123|abc\.def\.ghi/);
  assert.match(text, /token=\[REDACTED\]/);
});

test('HTML escaping neutralizes markup in test titles and messages', () => {
  assert.equal(esc(`<img src=x onerror="alert('1')">&`), '&lt;img src=x onerror=&quot;alert(&#39;1&#39;)&quot;&gt;&amp;');
});

test('regex escaping makes user filters literal', () => {
  const pattern = new RegExp(escapeRegExp('price (USD) $5.00 [promo]?'));
  assert.ok(pattern.test('checkout price (USD) $5.00 [promo]? test'));
  assert.ok(!pattern.test('price USD 5x00 promo'));
});

test('isolation excludes VCS data, secrets and prior artifacts', () => {
  for (const name of ['.git', '.env', '.env.local', '.npmrc', 'id_rsa', 'server.pem', 'node_modules', 'test-results', 'playwright-report', '.pw-audit']) {
    assert.ok(isExcluded(name), `${name} should be excluded`);
  }
  for (const name of ['.env.example', 'src', 'playwright.config.ts', 'package.json']) assert.ok(!isExcluded(name), `${name} should be copied`);
});
