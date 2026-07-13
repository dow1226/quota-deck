'use strict';

// Keep the codex app-server probe off for this suite: these tests exercise
// the file-based paths and must not spawn a real `codex` binary.
process.env.CODEX_APPSERVER_DISABLED = '1';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value), 'utf8');
}

function writeLine(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value) + '\n', 'utf8');
}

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

async function withListeningServer(server, fn) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    await fn('http://127.0.0.1:' + address.port);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('Claude usage refreshes an expired OAuth token before falling back to cache', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-claude-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const credentialsPath = path.join(tmp, '.credentials.json');
  const cachePath = path.join(tmp, 'usage-cache.json');
  const tokenUrl = 'https://example.test/v1/oauth/token';
  const usageUrl = 'https://example.test/api/oauth/usage';

  writeJson(credentialsPath, {
    claudeAiOauth: {
      accessToken: 'expired-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.parse('2026-07-02T20:32:11.458Z'),
    },
  });
  writeJson(cachePath, {
    fetchedAt: Date.parse('2026-07-02T20:32:58.447Z'),
    rate_limits: {
      five_hour: { used_percentage: 23, resets_at: 1783004400 },
      seven_day: { used_percentage: 20, resets_at: 1783260000 },
    },
  });

  const calls = [];
  const originalFetch = global.fetch;
  global.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    if (String(url) === tokenUrl) {
      return new Response(JSON.stringify({
        access_token: 'fresh-token',
        refresh_token: 'new-refresh-token',
        expires_in: 3600,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (String(url) === usageUrl) {
      assert.equal(options.headers.Authorization, 'Bearer fresh-token');
      return new Response(JSON.stringify({
        five_hour: { utilization: 12, resets_at: '2026-07-03T10:00:00.000Z' },
        seven_day: { utilization: 18, resets_at: '2026-07-06T10:00:00.000Z' },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error('unexpected fetch ' + url);
  };
  t.after(() => { global.fetch = originalFetch; });

  const { mod, restore } = loadServer({
    CLAUDE_CREDENTIALS: credentialsPath,
    CLAUDE_USAGE_CACHE: cachePath,
    CLAUDE_TOKEN_API: tokenUrl,
    CLAUDE_USAGE_API: usageUrl,
    CLAUDE_API_CACHE_MS: '0',
  });
  t.after(restore);

  const usage = await mod.__test.getClaudeUsage();

  assert.equal(usage.source, 'oauth-api');
  assert.equal(usage.stale, false);
  assert.equal(usage.five.used, 12);
  assert.equal(usage.seven.used, 18);
  assert.deepEqual(calls.map((call) => call.url), [tokenUrl, usageUrl]);

  const savedCredentials = JSON.parse(fs.readFileSync(credentialsPath, 'utf8'));
  assert.equal(savedCredentials.claudeAiOauth.accessToken, 'fresh-token');
  assert.equal(savedCredentials.claudeAiOauth.refreshToken, 'new-refresh-token');
  assert.equal(typeof savedCredentials.claudeAiOauth.expiresAt, 'number');
  assert.equal((fs.statSync(credentialsPath).mode & 0o777), 0o600);
});

test('Claude OAuth refresh persistence preserves unrelated credential fields and writes by rename', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-claude-persist-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const credentialsPath = path.join(tmp, '.credentials.json');
  const cachePath = path.join(tmp, 'usage-cache.json');
  const tokenUrl = 'https://example.test/v1/oauth/token';
  const usageUrl = 'https://example.test/api/oauth/usage';
  const originalCredentials = {
    preservedTopLevel: {
      nested: true,
      list: [1, 'two'],
    },
    claudeAiOauth: {
      accessToken: 'expired-token',
      refreshToken: 'old-refresh-token',
      expiresAt: Date.parse('2026-07-02T20:32:11.458Z'),
      unchangedOauthField: 'keep-me',
    },
    anotherProvider: {
      token: 'untouched',
    },
  };
  writeJson(credentialsPath, originalCredentials);
  fs.chmodSync(credentialsPath, 0o600);
  writeJson(cachePath, {
    fetchedAt: Date.now(),
    rate_limits: {
      five_hour: { used_percentage: 23, resets_at: 1783004400 },
      seven_day: { used_percentage: 20, resets_at: 1783260000 },
    },
  });

  const renameCalls = [];
  const originalRenameSync = fs.renameSync;
  fs.renameSync = (from, to) => {
    renameCalls.push({ from, to, fromExistsBeforeRename: fs.existsSync(from) });
    return originalRenameSync(from, to);
  };
  t.after(() => { fs.renameSync = originalRenameSync; });

  const originalFetch = global.fetch;
  global.fetch = async (url, options = {}) => {
    if (String(url) === tokenUrl) {
      return new Response(JSON.stringify({
        access_token: 'fresh-token',
        refresh_token: 'rotated-refresh-token',
        expires_in: 7200,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (String(url) === usageUrl) {
      assert.equal(options.headers.Authorization, 'Bearer fresh-token');
      return new Response(JSON.stringify({
        five_hour: { utilization: 12, resets_at: '2026-07-03T10:00:00.000Z' },
        seven_day: { utilization: 18, resets_at: '2026-07-06T10:00:00.000Z' },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error('unexpected fetch ' + url);
  };
  t.after(() => { global.fetch = originalFetch; });

  const { mod, restore } = loadServer({
    CLAUDE_CREDENTIALS: credentialsPath,
    CLAUDE_USAGE_CACHE: cachePath,
    CLAUDE_TOKEN_API: tokenUrl,
    CLAUDE_USAGE_API: usageUrl,
    CLAUDE_API_CACHE_MS: '0',
  });
  t.after(restore);

  await mod.__test.getClaudeUsage();

  const savedCredentials = JSON.parse(fs.readFileSync(credentialsPath, 'utf8'));
  assert.deepEqual(savedCredentials.preservedTopLevel, originalCredentials.preservedTopLevel);
  assert.deepEqual(savedCredentials.anotherProvider, originalCredentials.anotherProvider);
  assert.equal(savedCredentials.claudeAiOauth.unchangedOauthField, 'keep-me');
  assert.equal(savedCredentials.claudeAiOauth.accessToken, 'fresh-token');
  assert.equal(savedCredentials.claudeAiOauth.refreshToken, 'rotated-refresh-token');
  assert.equal(typeof savedCredentials.claudeAiOauth.expiresAt, 'number');
  // The last-good cache writes by rename too; only the credentials write is
  // under test here.
  const credentialRenames = renameCalls.filter((call) => call.to === credentialsPath);
  assert.equal(credentialRenames.length, 1);
  assert.equal(path.dirname(credentialRenames[0].from), tmp);
  assert.equal(credentialRenames[0].fromExistsBeforeRename, true);
});

test('Codex usage scans all session files and marks old snapshots stale', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-codex-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // Two hours old: stale by the 60s threshold below, but still young enough
  // to show numbers (the hide-entirely cutoff is CODEX_FALLBACK_MAX_MS).
  const oldSession = path.join(tmp, '2026', '06', '01', 'rollout-2026-06-01T01-00-00-old.jsonl');
  writeLine(oldSession, {
    timestamp: new Date(Date.now() - 2 * 3600000).toISOString(),
    payload: {
      type: 'token_count',
      rate_limits: {
        primary: { used_percent: 77, resets_at: 1780320000 },
        secondary: { used_percent: 44, resets_at: 1780920000 },
      },
    },
  });

  const { mod, restore } = loadServer({
    CODEX_SESSIONS_DIR: tmp,
    CODEX_USAGE_STALE_MS: String(60 * 1000),
  });
  t.after(restore);

  const usage = mod.__test.readCodexUsage();

  assert.equal(usage.source, 'codex-session-rate-limits');
  assert.equal(usage.stale, true);
  assert.match(usage.staleReason, /older than/);
  assert.equal(usage.five.used, 77);
  assert.equal(usage.seven.used, 44);
  assert.equal(usage.snapshotFile, oldSession);
});

test('Codex usage classifies weekly-only session snapshots by window duration', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-codex-weekly-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // The 2026-07 upstream shape: primary IS the weekly window, secondary gone.
  const session = path.join(tmp, '2026', '07', '13', 'rollout-2026-07-13T01-00-00-new.jsonl');
  writeLine(session, {
    timestamp: new Date().toISOString(),
    payload: {
      type: 'token_count',
      rate_limits: {
        primary: { used_percent: 3, window_minutes: 10080, resets_at: 1784498805 },
        secondary: null,
        credits: null,
        plan_type: 'plus',
      },
    },
  });

  const { mod, restore } = loadServer({ CODEX_SESSIONS_DIR: tmp });
  t.after(restore);

  const usage = mod.__test.readCodexUsage();

  assert.equal(usage.five, null);
  assert.equal(usage.seven.used, 3);
  assert.equal(usage.seven.windowMinutes, 10080);
  assert.equal(usage.credits, null);
  assert.equal(usage.planType, 'plus');
});

test('Claude usage marks fallback cache stale when OAuth refresh cannot reach token endpoint', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-claude-refresh-fail-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const credentialsPath = path.join(tmp, '.credentials.json');
  const cachePath = path.join(tmp, 'usage-cache.json');

  writeJson(credentialsPath, {
    claudeAiOauth: {
      accessToken: 'expired-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.parse('2026-07-02T20:32:11.458Z'),
    },
  });
  writeJson(cachePath, {
    // Recent enough for the numbers to stay visible (hide cutoff is
    // CLAUDE_FALLBACK_MAX_MS), old enough to be stale by age.
    fetchedAt: Date.now() - 10 * 60000,
    rate_limits: {
      five_hour: { used_percentage: 23, resets_at: 1783004400 },
      seven_day: { used_percentage: 20, resets_at: 1783260000 },
    },
  });

  const originalFetch = global.fetch;
  global.fetch = async () => {
    throw new Error('dns unavailable');
  };
  t.after(() => { global.fetch = originalFetch; });

  const { mod, restore } = loadServer({
    CLAUDE_CREDENTIALS: credentialsPath,
    CLAUDE_USAGE_CACHE: cachePath,
    CLAUDE_API_CACHE_MS: '0',
  });
  t.after(restore);

  const usage = await mod.__test.getClaudeUsage();

  assert.equal(usage.source, 'claude-statusline-cache');
  assert.equal(usage.stale, true);
  assert.match(usage.staleReason, /OAuth refresh unavailable|dns unavailable|usage API unavailable/);
  assert.equal(usage.five.used, 23);
  assert.equal(usage.seven.used, 20);

  assert.deepEqual(JSON.parse(fs.readFileSync(credentialsPath, 'utf8')).claudeAiOauth, {
    accessToken: 'expired-token',
    refreshToken: 'refresh-token',
    expiresAt: Date.parse('2026-07-02T20:32:11.458Z'),
  });
});

test('settings API saves provider arrays and masks provider secrets on read', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-settings-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const configPath = path.join(tmp, 'config.json');
  const credentialsPath = path.join(tmp, '.credentials.json');
  const sessionsDir = path.join(tmp, 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  writeJson(credentialsPath, {
    claudeAiOauth: {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600000,
    },
  });

  const { mod, restore } = loadServer({
    DASHBOARD_CONFIG: configPath,
    CLAUDE_CREDENTIALS: credentialsPath,
    CODEX_SESSIONS_DIR: sessionsDir,
  });
  t.after(restore);

  await withListeningServer(mod.server, async (baseUrl) => {
    const saveResponse = await fetch(baseUrl + '/api/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sources: {
          claudeCredentialsPath: credentialsPath,
          codexSessionsDir: sessionsDir,
        },
        providers: [
          {
            id: 'custom',
            label: 'Custom Credits',
            api_key: 'custom-secret-1234',
            url: 'https://provider.test/balance',
            auth_style: 'header:x-api-key',
            extract: 'credits[0].remaining',
            unit: 'credits',
            enabled: true,
          },
        ],
      }),
    });
    assert.equal(saveResponse.status, 200);

    const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(saved.sources.claudeCredentialsPath, credentialsPath);
    assert.equal(saved.sources.codexSessionsDir, sessionsDir);
    assert.equal(Array.isArray(saved.providers), true);
    assert.equal(saved.providers[0].id, 'custom');
    assert.equal(saved.providers[0].api_key, 'custom-secret-1234');
    assert.equal(saved.providers[0].auth_style, 'header:x-api-key');
    assert.equal((fs.statSync(configPath).mode & 0o777), 0o600);

    const readResponse = await fetch(baseUrl + '/api/settings');
    assert.equal(readResponse.status, 200);
    const settings = await readResponse.json();
    assert.equal(settings.values.sources.claudeCredentialsPath, credentialsPath);
    assert.equal(settings.values.sources.codexSessionsDir, sessionsDir);
    assert.equal(settings.values.providers[0].id, 'custom');
    assert.equal(settings.values.providers[0].api_key, '****1234');
    assert.equal(settings.values.providers[0].url, 'https://provider.test/balance');
  });
});

test('settings API preserves existing provider secrets when submitted blank or masked', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-settings-preserve-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const configPath = path.join(tmp, 'config.json');
  writeJson(configPath, {
    sources: {
      claudeCredentialsPath: path.join(tmp, 'old-credentials.json'),
      codexSessionsDir: path.join(tmp, 'old-sessions'),
    },
    providers: [
      {
        id: 'deepseek',
        label: 'DeepSeek',
        api_key: 'keep-deepseek-1234',
        url: 'https://api.deepseek.com/user/balance',
        auth_style: 'bearer',
        extract: 'balance_infos[0].total_balance',
        unit: 'USD',
        enabled: true,
      },
    ],
  });

  const { mod, restore } = loadServer({ DASHBOARD_CONFIG: configPath });
  t.after(restore);

  await withListeningServer(mod.server, async (baseUrl) => {
    const saveResponse = await fetch(baseUrl + '/api/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sources: {
          claudeCredentialsPath: path.join(tmp, 'new-credentials.json'),
          codexSessionsDir: path.join(tmp, 'new-sessions'),
        },
        providers: [
          {
            id: 'deepseek',
            label: 'DeepSeek AI',
            api_key: '',
            url: 'https://api.deepseek.com/user/balance',
            auth_style: 'bearer',
            extract: 'balance_infos[0].total_balance',
            unit: 'USD',
            enabled: true,
          },
        ],
      }),
    });
    assert.equal(saveResponse.status, 200);

    const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(saved.sources.claudeCredentialsPath, path.join(tmp, 'new-credentials.json'));
    assert.equal(saved.sources.codexSessionsDir, path.join(tmp, 'new-sessions'));
    assert.equal(saved.providers[0].label, 'DeepSeek AI');
    assert.equal(saved.providers[0].api_key, 'keep-deepseek-1234');
  });
});

test('legacy provider config migrates to provider array and writes back once loaded', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-settings-migrate-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const configPath = path.join(tmp, 'config.json');
  writeJson(configPath, {
    sources: {
      claudeCredentialsPath: path.join(tmp, '.credentials.json'),
      codexSessionsDir: path.join(tmp, 'sessions'),
    },
    providers: {
      deepseekApiKey: 'ds-legacy',
      openrouterApiKey: 'or-legacy',
      minimaxApiKey: 'mini-legacy',
    },
  });

  const { mod, restore } = loadServer({ DASHBOARD_CONFIG: configPath });
  t.after(restore);

  await withListeningServer(mod.server, async (baseUrl) => {
    const response = await fetch(baseUrl + '/api/settings');
    assert.equal(response.status, 200);
    const settings = await response.json();
    const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));

    assert.equal(Array.isArray(saved.providers), true);
    assert.deepEqual(saved.providers.map((provider) => provider.id), ['deepseek', 'openrouter', 'minimax']);
    assert.equal(saved.providers[0].api_key, 'ds-legacy');
    assert.equal(saved.providers[1].api_key, 'or-legacy');
    assert.equal(saved.providers[2].api_key, 'mini-legacy');
    assert.equal(settings.values.providers[0].api_key, '****gacy');
  });
});

test('settings test endpoints validate local sources and provider tokens', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-settings-test-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const configPath = path.join(tmp, 'config.json');
  const credentialsPath = path.join(tmp, '.credentials.json');
  const sessionsDir = path.join(tmp, 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  writeJson(credentialsPath, {
    claudeAiOauth: {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600000,
    },
  });
  writeJson(configPath, {
    sources: {
      claudeCredentialsPath: credentialsPath,
      codexSessionsDir: sessionsDir,
    },
    providers: [
      {
        id: 'deepseek',
        label: 'DeepSeek',
        api_key: 'deepseek-secret-1234',
        url: 'https://api.deepseek.com/user/balance',
        auth_style: 'bearer',
        extract: 'balance_infos[0].total_balance',
        unit: 'USD',
        enabled: true,
      },
    ],
  });

  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    if (String(url) === 'https://api.deepseek.com/user/balance') {
      return new Response(JSON.stringify({
        is_available: true,
        balance_infos: [{ currency: 'USD', total_balance: '3.50' }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return originalFetch(url);
  };
  t.after(() => { global.fetch = originalFetch; });

  const { mod, restore } = loadServer({ DASHBOARD_CONFIG: configPath });
  t.after(restore);

  await withListeningServer(mod.server, async (baseUrl) => {
    const claude = await (await fetch(baseUrl + '/api/settings/test?source=claude')).json();
    const codex = await (await fetch(baseUrl + '/api/settings/test?source=codex')).json();
    const deepseek = await (await fetch(baseUrl + '/api/settings/test?source=deepseek')).json();

    assert.equal(claude.ok, true);
    assert.equal(codex.ok, true);
    assert.equal(deepseek.ok, true);
    assert.match(deepseek.message, /\$3\.50/);
  });
});

test('main page links to styled details instead of raw JSON endpoints', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-details-links-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const { mod, restore } = loadServer({
    DASHBOARD_CONFIG: path.join(tmp, 'config.json'),
    CLAUDE_CREDENTIALS: path.join(tmp, '.credentials.json'),
    CODEX_SESSIONS_DIR: path.join(tmp, 'sessions'),
  });
  t.after(restore);

  await withListeningServer(mod.server, async (baseUrl) => {
    const mainHtml = await (await fetch(baseUrl + '/')).text();
    const detailsHtml = await (await fetch(baseUrl + '/details')).text();
    const settingsHtml = await (await fetch(baseUrl + '/settings')).text();

    assert.match(mainHtml, />&#9881; SETTINGS<\/a>/);
    assert.match(mainHtml, />DETAILS<\/a>/);
    assert.doesNotMatch(mainHtml, /href="\/api\//);
    assert.match(detailsHtml, /href="\/settings"/);
    assert.match(settingsHtml, /href="\/details"/);
    assert.match(detailsHtml, /Provider Balances/);
    assert.match(detailsHtml, /Recent Codex Sessions/);
  });
});

test('settings page exposes local browser theme presets and color pickers', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-theme-page-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const { mod, restore } = loadServer({ DASHBOARD_CONFIG: path.join(tmp, 'config.json') });
  t.after(restore);

  await withListeningServer(mod.server, async (baseUrl) => {
    const settingsHtml = await (await fetch(baseUrl + '/settings')).text();
    const mainHtml = await (await fetch(baseUrl + '/')).text();
    const koboHtml = await (await fetch(baseUrl + '/k')).text();
    const themeBootJs = await (await fetch(baseUrl + '/assets/theme-boot.js')).text();
    const settingsJs = await (await fetch(baseUrl + '/assets/settings.js')).text();

    assert.match(settingsHtml, /<select id="theme_preset" name="themePreset">/);
    assert.match(settingsHtml, /<option value="cyberpunk">Cyberpunk<\/option>/);
    assert.match(settingsHtml, /value="aurora"/);
    assert.match(settingsHtml, /name="accentPrimary"/);
    assert.match(settingsHtml, /name="accentSecondary"/);
    assert.match(settingsHtml, /name="bgBase"/);
    assert.match(settingsHtml, /name="panelBase"/);
    assert.match(settingsHtml, /id="provider_list"/);
    assert.match(settingsHtml, />ADD PROVIDER<\/button>/);
    assert.match(settingsJs, /ProviderTemplates/);
    assert.match(settingsJs, /settings\.templates/);
    assert.match(themeBootJs, /usage-dashboard-theme/);
    assert.match(settingsHtml, /<script src="\/assets\/theme-boot\.js"><\/script>/);
    assert.match(mainHtml, /<script src="\/assets\/theme-boot\.js"><\/script>/);
    assert.doesNotMatch(koboHtml, /theme-boot/);
  });
});

test('maskUrlCredentials masks sensitive query params and userinfo, leaves the rest', () => {
  const { maskUrlCredentials } = require('../server').__test;
  const masked = maskUrlCredentials('https://user:pass1234@api.example.com/v1/balance?api_key=secretvalue99&group=abc');
  assert.ok(!masked.includes('pass1234'), 'password must be masked');
  assert.ok(!masked.includes('secretvalue99'), 'api_key value must be masked');
  assert.ok(masked.includes('group=abc'), 'non-sensitive params stay');
  assert.equal(maskUrlCredentials('not a url %%'), 'not a url %%');
});

test('mergeMaskedUrl keeps the stored URL when a masked round-trip comes back', () => {
  const { maskUrlCredentials, mergeMaskedUrl } = require('../server').__test;
  const original = 'https://api.example.com/v1/balance?token=realtoken1234';
  const roundTrip = maskUrlCredentials(original);
  assert.equal(mergeMaskedUrl(roundTrip, original), original);
  assert.equal(mergeMaskedUrl('https://api.example.com/v2/other', original), 'https://api.example.com/v2/other');
});

test('Claude usage serves last-good API snapshot during a 429 window, not the old cache', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-lastgood-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const credentialsPath = path.join(tmp, '.credentials.json');
  const cachePath = path.join(tmp, 'usage-cache.json');
  writeJson(credentialsPath, {
    claudeAiOauth: {
      accessToken: 'live-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600000,
    },
  });
  writeJson(cachePath, {
    fetchedAt: Date.now() - 22 * 3600000,
    rate_limits: {
      five_hour: { used_percentage: 23, resets_at: Math.floor(Date.now() / 1000) + 3600 },
      seven_day: { used_percentage: 20, resets_at: Math.floor(Date.now() / 1000) + 86400 },
    },
  });

  let usageCalls = 0;
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    if (String(url).includes('/api/oauth/usage')) {
      usageCalls += 1;
      if (usageCalls === 1) {
        return new Response(JSON.stringify({
          five_hour: { utilization: 42, resets_at: new Date(Date.now() + 3600000).toISOString() },
          seven_day: { utilization: 33, resets_at: new Date(Date.now() + 86400000).toISOString() },
        }), { status: 200 });
      }
      return new Response('rate limited', { status: 429 });
    }
    throw new Error('unexpected fetch ' + url);
  };
  t.after(() => { global.fetch = originalFetch; });

  const { mod, restore } = loadServer({
    CLAUDE_CREDENTIALS: credentialsPath,
    CLAUDE_USAGE_CACHE: cachePath,
    CLAUDE_API_CACHE_MS: '0',
    CLAUDE_USAGE_API: 'https://example.test/api/oauth/usage',
  });
  t.after(restore);

  const first = await mod.__test.getClaudeUsage();
  assert.equal(first.source, 'oauth-api');

  const second = await mod.__test.getClaudeUsage();
  assert.equal(second.source, 'oauth-api-last-good', 'must serve last good API data, not statusline cache');
  assert.ok(usageCalls >= 2, 'second call attempted the API');
  assert.equal(second.stale, false, 'a seconds-old last-good snapshot is not stale just because upstream 429s');
  assert.equal(second.staleReason, '');
});

test('an aged last-good snapshot goes stale with the upstream error attached', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-lastgood-aged-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const credentialsPath = path.join(tmp, '.credentials.json');
  writeJson(credentialsPath, {
    claudeAiOauth: {
      accessToken: 'live-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600000,
    },
  });

  let usageCalls = 0;
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    if (String(url).includes('/api/oauth/usage')) {
      usageCalls += 1;
      if (usageCalls === 1) {
        return new Response(JSON.stringify({
          five_hour: { utilization: 42, resets_at: new Date(Date.now() + 3600000).toISOString() },
          seven_day: { utilization: 33, resets_at: new Date(Date.now() + 86400000).toISOString() },
        }), { status: 200 });
      }
      return new Response('rate limited', { status: 429 });
    }
    throw new Error('unexpected fetch ' + url);
  };
  t.after(() => { global.fetch = originalFetch; });

  const { mod, restore } = loadServer({
    CLAUDE_CREDENTIALS: credentialsPath,
    CLAUDE_USAGE_CACHE: path.join(tmp, 'usage-cache.json'),
    CLAUDE_API_CACHE_MS: '0',
    CLAUDE_USAGE_STALE_MS: '0',
    CLAUDE_USAGE_API: 'https://example.test/api/oauth/usage',
  });
  t.after(restore);

  const first = await mod.__test.getClaudeUsage();
  assert.equal(first.source, 'oauth-api');
  await new Promise((resolve) => setTimeout(resolve, 15));

  const second = await mod.__test.getClaudeUsage();
  assert.equal(second.source, 'oauth-api-last-good');
  assert.equal(second.stale, true, 'with a zero stale window any age is stale');
  assert.match(second.staleReason, /snapshot older than \d+m · usage API failed HTTP 429/);
});

test('a 429 with Retry-After defers the next API attempt', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-retry-after-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const credentialsPath = path.join(tmp, '.credentials.json');
  writeJson(credentialsPath, {
    claudeAiOauth: {
      accessToken: 'live-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600000,
    },
  });

  let usageCalls = 0;
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    if (String(url).includes('/api/oauth/usage')) {
      usageCalls += 1;
      return new Response('rate limited', {
        status: 429,
        headers: { 'retry-after': '60' },
      });
    }
    throw new Error('unexpected fetch ' + url);
  };
  t.after(() => { global.fetch = originalFetch; });

  const { mod, restore } = loadServer({
    CLAUDE_CREDENTIALS: credentialsPath,
    CLAUDE_USAGE_CACHE: path.join(tmp, 'usage-cache.json'),
    CLAUDE_API_CACHE_MS: '0',
    CLAUDE_USAGE_API: 'https://example.test/api/oauth/usage',
  });
  t.after(restore);

  await mod.__test.getClaudeUsage();
  assert.equal(usageCalls, 1);

  // Backoff with CLAUDE_API_CACHE_MS=0 would allow an immediate retry;
  // the Retry-After: 60 must hold it back.
  await mod.__test.getClaudeUsage();
  assert.equal(usageCalls, 1, 'Retry-After must defer the next attempt');
});

test('settings save does not silently stop Claude API polling (failures reset regression)', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-settings-reset-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const credentialsPath = path.join(tmp, '.credentials.json');
  writeJson(credentialsPath, {
    claudeAiOauth: {
      accessToken: 'valid-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600000,
    },
  });

  const { mod, restore } = loadServer({
    DASHBOARD_CONFIG: path.join(tmp, 'config.json'),
    CLAUDE_CREDENTIALS: credentialsPath,
    CLAUDE_USAGE_CACHE: path.join(tmp, 'usage-cache.json'),
    CLAUDE_USAGE_API: 'https://usage.example.test/api/oauth/usage',
    CLAUDE_API_CACHE_MS: '0',
    CODEX_SESSIONS_DIR: path.join(tmp, 'sessions'),
  });
  t.after(restore);

  const originalFetch = global.fetch;
  let usageCalls = 0;
  global.fetch = async (url, options) => {
    if (String(url).startsWith('https://usage.example.test/')) {
      usageCalls += 1;
      return {
        ok: true,
        json: async () => ({
          five_hour: { utilization: 11, resets_at: 1783200000 },
          seven_day: { utilization: 22, resets_at: 1783300000 },
        }),
      };
    }
    return originalFetch(url, options);
  };
  t.after(() => { global.fetch = originalFetch; });

  const first = await mod.__test.getClaudeUsage();
  assert.equal(first.source, 'oauth-api');
  assert.equal(usageCalls, 1);

  await withListeningServer(mod.server, async (baseUrl) => {
    const saveResponse = await originalFetch(baseUrl + '/api/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sources: {} }),
    });
    assert.equal(saveResponse.status, 200);
  });

  // The reset cache must keep a numeric failures counter; a missing field
  // turns the backoff window into NaN and polling never resumes.
  const second = await mod.__test.getClaudeUsage();
  assert.equal(usageCalls, 2, 'Claude API polling must resume after a settings save');
  assert.equal(second.source, 'oauth-api');
});

test('last-good snapshot survives a server restart via the on-disk cache', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-lastgood-persist-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const credentialsPath = path.join(tmp, '.credentials.json');
  const lastGoodPath = path.join(tmp, 'last-good.json');
  writeJson(credentialsPath, {
    claudeAiOauth: {
      accessToken: 'live-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600000,
    },
  });

  let mode = 'ok';
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    if (String(url).includes('/api/oauth/usage')) {
      if (mode === 'ok') {
        return new Response(JSON.stringify({
          five_hour: { utilization: 42, resets_at: new Date(Date.now() + 3600000).toISOString() },
          seven_day: { utilization: 33, resets_at: new Date(Date.now() + 86400000).toISOString() },
        }), { status: 200 });
      }
      return new Response('rate limited', { status: 429 });
    }
    throw new Error('unexpected fetch ' + url);
  };
  t.after(() => { global.fetch = originalFetch; });

  const env = {
    CLAUDE_CREDENTIALS: credentialsPath,
    CLAUDE_USAGE_CACHE: path.join(tmp, 'usage-cache.json'),
    CLAUDE_LAST_GOOD_CACHE: lastGoodPath,
    CLAUDE_API_CACHE_MS: '0',
    CLAUDE_USAGE_API: 'https://example.test/api/oauth/usage',
  };

  const first = loadServer(env);
  const good = await first.mod.__test.getClaudeUsage();
  assert.equal(good.source, 'oauth-api');
  first.restore();
  assert.ok(fs.existsSync(lastGoodPath), 'last-good cache must be written on success');

  // "Restart": fresh module instance, upstream now hard-429s from the start.
  mode = 'rate-limited';
  const second = loadServer(env);
  t.after(second.restore);
  const usage = await second.mod.__test.getClaudeUsage();
  assert.equal(usage.source, 'oauth-api-last-good', 'restored from disk, not the statusline cache');
  assert.equal(usage.stale, false);
  assert.equal(usage.five.used, 42);
});

test('ancient statusline cache hides its numbers instead of showing them', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-ancient-cache-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const credentialsPath = path.join(tmp, '.credentials.json');
  const cachePath = path.join(tmp, 'usage-cache.json');
  writeJson(credentialsPath, {
    claudeAiOauth: {
      accessToken: 'expired-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() - 1000,
    },
  });
  writeJson(cachePath, {
    fetchedAt: Date.now() - 47 * 3600000,
    rate_limits: {
      five_hour: { used_percentage: 23, resets_at: 1783004400 },
      seven_day: { used_percentage: 20, resets_at: 1783260000 },
    },
  });

  const originalFetch = global.fetch;
  global.fetch = async () => { throw new Error('dns unavailable'); };
  t.after(() => { global.fetch = originalFetch; });

  const { mod, restore } = loadServer({
    CLAUDE_CREDENTIALS: credentialsPath,
    CLAUDE_USAGE_CACHE: cachePath,
    CLAUDE_API_CACHE_MS: '0',
  });
  t.after(restore);

  const usage = await mod.__test.getClaudeUsage();
  assert.equal(usage.source, 'claude-statusline-cache');
  assert.equal(usage.stale, true);
  assert.equal(usage.five, null, 'two-day-old numbers must be hidden');
  assert.equal(usage.seven, null);
  assert.match(usage.staleReason, /statusline cache 47h old, numbers hidden/);
});

test('ancient codex session snapshot hides its numbers instead of showing them', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-codex-ancient-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  writeLine(path.join(tmp, '2026', '06', '01', 'rollout-ancient.jsonl'), {
    timestamp: new Date(Date.now() - 25 * 3600000).toISOString(),
    payload: {
      type: 'token_count',
      rate_limits: {
        primary: { used_percent: 41, resets_at: 1780320000 },
        secondary: { used_percent: 47, resets_at: 1780920000 },
      },
    },
  });

  const { mod, restore } = loadServer({ CODEX_SESSIONS_DIR: tmp });
  t.after(restore);

  const usage = mod.__test.readCodexUsage();
  assert.equal(usage.source, 'codex-session-rate-limits');
  assert.equal(usage.stale, true);
  assert.equal(usage.five, null, 'day-old snapshot numbers must be hidden');
  assert.equal(usage.seven, null);
  assert.match(usage.staleReason, /session snapshot 25h old, numbers hidden/);
});
