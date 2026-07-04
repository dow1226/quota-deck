'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function loadServer(env) {
  // Every load gets an isolated last-good cache unless the test overrides it:
  // the default path is the repo root, which tests must never touch.
  if (!('CLAUDE_LAST_GOOD_CACHE' in env)) {
    env = {
      ...env,
      CLAUDE_LAST_GOOD_CACHE: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lastgood-')), 'last-good.json'),
    };
  }
  const keys = Object.keys(env);
  const previous = {};
  for (const key of keys) {
    previous[key] = process.env[key];
    process.env[key] = env[key];
  }
  delete require.cache[require.resolve('../server')];
  const mod = require('../server');
  return {
    mod,
    restore() {
      for (const key of keys) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
      delete require.cache[require.resolve('../server')];
    },
  };
}

const FAKE_RATE_LIMITS = {
  rateLimits: {
    limitId: 'codex',
    primary: { usedPercent: 41, windowDurationMins: 300, resetsAt: 1783183885 },
    secondary: { usedPercent: 47, windowDurationMins: 10080, resetsAt: 1783393208 },
  },
};

function writeFakeCodexBin(dir, { respond = true } = {}) {
  const binPath = path.join(dir, 'fake-codex');
  const script = [
    '#!/usr/bin/env node',
    "'use strict';",
    'let buffer = \'\';',
    'process.stdin.setEncoding(\'utf8\');',
    'process.stdin.on(\'data\', (chunk) => {',
    '  buffer += chunk;',
    '  let index = buffer.indexOf(\'\\n\');',
    '  while (index !== -1) {',
    '    const line = buffer.slice(0, index);',
    '    buffer = buffer.slice(index + 1);',
    '    index = buffer.indexOf(\'\\n\');',
    '    if (!line.trim()) continue;',
    '    let message = null;',
    '    try { message = JSON.parse(line); } catch (error) { continue; }',
    '    if (message.method === \'initialize\') {',
    '      process.stdout.write(JSON.stringify({ id: message.id, result: {} }) + \'\\n\');',
    '    } else if (message.method === \'account/rateLimits/read\') {',
    respond
      ? '      process.stdout.write(JSON.stringify({ id: message.id, result: ' + JSON.stringify(FAKE_RATE_LIMITS) + ' }) + \'\\n\');'
      : '      /* stay silent so the caller times out */',
    '    }',
    '  }',
    '});',
    '',
  ].join('\n');
  fs.writeFileSync(binPath, script, { mode: 0o755 });
  return binPath;
}

test('parseAppServerRateLimits maps windows and converts reset seconds to ms', () => {
  const { mod, restore } = loadServer({ CODEX_APPSERVER_DISABLED: '1' });
  try {
    const snapshot = mod.__test.parseAppServerRateLimits(FAKE_RATE_LIMITS, 123456);
    assert.deepEqual(snapshot, {
      fetchedAt: 123456,
      five: { used: 41, resetAt: 1783183885000 },
      seven: { used: 47, resetAt: 1783393208000 },
    });
    assert.equal(mod.__test.parseAppServerRateLimits({ rateLimits: {} }), null);
    assert.equal(mod.__test.parseAppServerRateLimits(null), null);
  } finally {
    restore();
  }
});

test('getCodexUsage prefers the app-server probe and labels the source', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-appserver-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const binPath = writeFakeCodexBin(tmp);

  const { mod, restore } = loadServer({
    CODEX_APPSERVER_DISABLED: '0',
    CODEX_BIN: binPath,
    CODEX_SESSIONS_DIR: path.join(tmp, 'sessions'),
    DASHBOARD_CONFIG: path.join(tmp, 'config.json'),
  });
  try {
    const usage = await mod.__test.getCodexUsage();
    assert.equal(usage.source, 'codex-app-server');
    assert.equal(usage.stale, false);
    assert.equal(usage.five.used, 41);
    assert.equal(usage.seven.used, 47);
    assert.equal(usage.five.resetAt, 1783183885000);
  } finally {
    restore();
  }
});

test('getCodexUsage falls back to session files when the probe cannot run', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-appserver-fallback-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const { mod, restore } = loadServer({
    CODEX_APPSERVER_DISABLED: '0',
    CODEX_BIN: path.join(tmp, 'does-not-exist'),
    CODEX_SESSIONS_DIR: path.join(tmp, 'sessions'),
    DASHBOARD_CONFIG: path.join(tmp, 'config.json'),
  });
  try {
    const usage = await mod.__test.getCodexUsage();
    assert.equal(usage.source, 'codex-session-rate-limits');
    assert.equal(usage.stale, true);
    assert.match(usage.staleReason, /no Codex sessions directory/);
  } finally {
    restore();
  }
});

test('getCodexUsage times out a silent app-server and degrades gracefully', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-appserver-timeout-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const binPath = writeFakeCodexBin(tmp, { respond: false });

  const { mod, restore } = loadServer({
    CODEX_APPSERVER_DISABLED: '0',
    CODEX_BIN: binPath,
    CODEX_APPSERVER_TIMEOUT_MS: '250',
    CODEX_SESSIONS_DIR: path.join(tmp, 'sessions'),
    DASHBOARD_CONFIG: path.join(tmp, 'config.json'),
  });
  try {
    const result = await mod.__test.fetchCodexRateLimitsFromAppServer();
    assert.equal(result.data, null);
    assert.match(result.error, /timed out|exited early/);
    const usage = await mod.__test.getCodexUsage();
    assert.equal(usage.source, 'codex-session-rate-limits');
  } finally {
    restore();
  }
});

test('refreshClaudeOAuthWithReread picks up a token refreshed by another process', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-reread-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const credentialsPath = path.join(tmp, 'credentials.json');
  const expired = {
    claudeAiOauth: {
      accessToken: 'expired-token',
      refreshToken: 'dead-refresh-token',
      expiresAt: Date.now() - 1000,
    },
  };
  fs.writeFileSync(credentialsPath, JSON.stringify(expired));

  const { mod, restore } = loadServer({ CODEX_APPSERVER_DISABLED: '1' });
  try {
    const fetchImpl = async () => {
      // Simulate Claude Code rotating the chain while our refresh is in flight.
      fs.writeFileSync(credentialsPath, JSON.stringify({
        claudeAiOauth: {
          accessToken: 'rescued-token',
          refreshToken: 'rotated-refresh-token',
          expiresAt: Date.now() + 3600000,
        },
      }));
      return { ok: false, status: 400 };
    };
    const outcome = await mod.__test.refreshClaudeOAuthWithReread(credentialsPath, fetchImpl);
    assert.equal(outcome.token, 'rescued-token');
    assert.equal(outcome.tokenSource, 'stored-token');
  } finally {
    restore();
  }
});

test('refreshClaudeOAuthWithReread retries once with a rotated refresh token', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-reread-retry-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const credentialsPath = path.join(tmp, 'credentials.json');
  fs.writeFileSync(credentialsPath, JSON.stringify({
    claudeAiOauth: {
      accessToken: 'expired-token',
      refreshToken: 'dead-refresh-token',
      expiresAt: Date.now() - 1000,
    },
  }));

  const { mod, restore } = loadServer({ CODEX_APPSERVER_DISABLED: '1' });
  try {
    const calls = [];
    const fetchImpl = async (url, options) => {
      const body = JSON.parse(options.body);
      calls.push(body.refresh_token);
      if (body.refresh_token === 'dead-refresh-token') {
        // The other process rotated the chain but its access token is expired
        // too, so only the new refresh token helps.
        fs.writeFileSync(credentialsPath, JSON.stringify({
          claudeAiOauth: {
            accessToken: 'also-expired',
            refreshToken: 'rotated-refresh-token',
            expiresAt: Date.now() - 500,
          },
        }));
        return { ok: false, status: 400 };
      }
      return {
        ok: true,
        json: async () => ({
          access_token: 'fresh-token',
          refresh_token: 'next-refresh-token',
          expires_in: 3600,
        }),
      };
    };
    const outcome = await mod.__test.refreshClaudeOAuthWithReread(credentialsPath, fetchImpl);
    assert.deepEqual(calls, ['dead-refresh-token', 'rotated-refresh-token']);
    assert.equal(outcome.token, 'fresh-token');
    assert.equal(outcome.tokenSource, 'refreshed-token');
    const saved = JSON.parse(fs.readFileSync(credentialsPath, 'utf8'));
    assert.equal(saved.claudeAiOauth.refreshToken, 'next-refresh-token');
    assert.equal(saved.claudeAiOauth.accessToken, 'fresh-token');
  } finally {
    restore();
  }
});

test('refreshClaudeOAuthWithReread surfaces a hard refresh failure', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-reread-fail-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const credentialsPath = path.join(tmp, 'credentials.json');
  fs.writeFileSync(credentialsPath, JSON.stringify({
    claudeAiOauth: {
      accessToken: 'expired-token',
      refreshToken: 'dead-refresh-token',
      expiresAt: Date.now() - 1000,
    },
  }));

  const { mod, restore } = loadServer({ CODEX_APPSERVER_DISABLED: '1' });
  try {
    const fetchImpl = async () => ({ ok: false, status: 400 });
    const outcome = await mod.__test.refreshClaudeOAuthWithReread(credentialsPath, fetchImpl);
    assert.equal(outcome.token, '');
    assert.equal(outcome.error, 'OAuth refresh failed HTTP 400');
  } finally {
    restore();
  }
});
