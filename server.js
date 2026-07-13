'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const { clearProviderCache, configuredProviders, fetchProviderBalances, getProviderBalances, providerTemplates } = require('./provider-balances');

const HOST = process.env.HOST || '0.0.0.0';

function envNumber(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) ? value : fallback;
}

const PORT = envNumber('PORT', 8794);
const ALERT_PERCENT = envNumber('ALERT_PERCENT', 85);
const CODEX_LOOKBACK_DAYS = envNumber('CODEX_LOOKBACK_DAYS', 14);
const KOBO_REFRESH_SECONDS = envNumber('KOBO_REFRESH_SECONDS', 60);
const DISPLAY_MODE = ['used', 'remaining'].includes(String(process.env.DISPLAY_MODE || '').toLowerCase())
  ? String(process.env.DISPLAY_MODE).toLowerCase()
  : 'remaining';

const CLAUDE_CACHE = process.env.CLAUDE_USAGE_CACHE
  || path.join(os.homedir(), '.claude', 'usage-cache.json');
const CLAUDE_CREDENTIALS = process.env.CLAUDE_CREDENTIALS
  || path.join(os.homedir(), '.claude', '.credentials.json');
const CLAUDE_USAGE_API = process.env.CLAUDE_USAGE_API
  || 'https://api.anthropic.com/api/oauth/usage';
const CLAUDE_TOKEN_API = process.env.CLAUDE_TOKEN_API
  || 'https://platform.claude.com/v1/oauth/token';
// Claude Code's own public OAuth client id. The token endpoint rejects
// unknown client ids with 400 "Client not found", so this must match the
// client that issued the refresh token in the credentials file.
const CLAUDE_OAUTH_CLIENT_ID = process.env.CLAUDE_OAUTH_CLIENT_ID
  || '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const CLAUDE_API_CACHE_MS = envNumber('CLAUDE_API_CACHE_MS', 60000);
const CLAUDE_USAGE_STALE_MS = envNumber('CLAUDE_USAGE_STALE_MS', 5 * 60000);
// Fallback data older than this is hidden entirely: a 5h window from two days
// ago reads as a confident wrong number, which is worse than "no data".
const CLAUDE_FALLBACK_MAX_MS = envNumber('CLAUDE_FALLBACK_MAX_MS', 6 * 3600000);
const CODEX_SESSIONS = process.env.CODEX_SESSIONS_DIR
  || path.join(os.homedir(), '.codex', 'sessions');
const CODEX_USAGE_STALE_MS = envNumber('CODEX_USAGE_STALE_MS', 5 * 60000);
const CODEX_FALLBACK_MAX_MS = envNumber('CODEX_FALLBACK_MAX_MS', 6 * 3600000);
// `codex app-server` probe: an active account-level rate-limit source that
// works even when Codex never runs on this host. CODEX_BIN should be an
// absolute path under systemd/cron (non-interactive PATH lacks ~/.local/bin).
const CODEX_BIN = process.env.CODEX_BIN || 'codex';
const CODEX_APPSERVER_DISABLED = process.env.CODEX_APPSERVER_DISABLED === '1';
const CODEX_APPSERVER_POLL_MS = envNumber('CODEX_APPSERVER_POLL_MS', 3 * 60000);
const CODEX_APPSERVER_TIMEOUT_MS = envNumber('CODEX_APPSERVER_TIMEOUT_MS', 10000);
const CODEX_LAST_GOOD_MAX_MS = envNumber('CODEX_LAST_GOOD_MAX_MS', 60 * 60000);
const PKG_VERSION = (() => {
  try { return require('./package.json').version || '0.0.0'; } catch (error) { return '0.0.0'; }
})();
const CLAUDE_PROJECTS = process.env.CLAUDE_PROJECTS_DIR
  || path.join(os.homedir(), '.claude', 'projects');
const CODEX_SESSION_INDEX = process.env.CODEX_SESSION_INDEX
  || path.join(os.homedir(), '.codex', 'session_index.jsonl');
const DETAIL_LOOKBACK_HOURS = envNumber('DETAIL_LOOKBACK_HOURS', 24);
const CONFIG_PATH = process.env.DASHBOARD_CONFIG || path.join(__dirname, 'config.json');

const CLAUDE_PRICES = {
  'claude-fable-5': { input: 10, cacheWrite5m: 12.5, cacheWrite1h: 20, cacheRead: 1, output: 50 },
  'claude-opus-4-8': { input: 5, cacheWrite5m: 6.25, cacheWrite1h: 10, cacheRead: 0.5, output: 25 },
  'claude-opus-4-7': { input: 5, cacheWrite5m: 6.25, cacheWrite1h: 10, cacheRead: 0.5, output: 25 },
  'claude-sonnet-5': { input: 2, cacheWrite5m: 2.5, cacheWrite1h: 4, cacheRead: 0.2, output: 10 },
  'claude-haiku-4-5-20251001': { input: 1, cacheWrite5m: 1.25, cacheWrite1h: 2, cacheRead: 0.1, output: 5 },
};

const CODEX_PRICES = {
  'gpt-5.5': {
    short: { input: 5, cached: 0.5, output: 30 },
    long: { input: 10, cached: 1, output: 45 },
    longThreshold: 272000,
  },
  'gpt-5.4': {
    short: { input: 2.5, cached: 0.25, output: 15 },
    long: { input: 5, cached: 0.5, output: 22.5 },
    longThreshold: 272000,
  },
  'gpt-5.4-mini': {
    short: { input: 0.75, cached: 0.075, output: 4.5 },
    long: { input: 0.75, cached: 0.075, output: 4.5 },
    longThreshold: Infinity,
  },
  'gpt-5.3-codex': {
    short: { input: 1.75, cached: 0.175, output: 14 },
    long: { input: 1.75, cached: 0.175, output: 14 },
    longThreshold: Infinity,
  },
};

function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    return null;
  }
}

function writeJsonAtomic0600(filePath, value) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tempPath = path.join(
    dir,
    '.' + base + '.tmp-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(16).slice(2)
  );
  let fd = null;
  try {
    fd = fs.openSync(tempPath, 'wx', 0o600);
    fs.writeFileSync(fd, JSON.stringify(value, null, 2) + '\n', 'utf8');
    fs.fchmodSync(fd, 0o600);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tempPath, filePath);
    fs.chmodSync(filePath, 0o600);
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch (error) {}
    }
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch (error) {}
  }
}

function persistClaudeOAuthRefresh(credentialsPath, refreshed) {
  const text = fs.readFileSync(credentialsPath, 'utf8');
  const credentials = JSON.parse(text);
  if (!credentials || typeof credentials !== 'object' || Array.isArray(credentials)) {
    throw new Error('credentials file is not a JSON object');
  }
  const oauth = credentials.claudeAiOauth;
  if (!oauth || typeof oauth !== 'object' || Array.isArray(oauth)) {
    throw new Error('credentials file missing claudeAiOauth object');
  }
  oauth.accessToken = refreshed.token;
  oauth.expiresAt = refreshed.expiresAt;
  oauth.refreshToken = refreshed.refreshToken;
  writeJsonAtomic0600(credentialsPath, credentials);
}

function defaultConfig() {
  return {
    extraStatuslineCommand: '',
    sources: {
      claudeCredentialsPath: CLAUDE_CREDENTIALS,
      codexSessionsDir: CODEX_SESSIONS,
    },
    providers: providerTemplates().filter((provider) => provider.id !== 'custom'),
  };
}

function legacyProvidersToArray(providers) {
  const legacy = providers && typeof providers === 'object' && !Array.isArray(providers) ? providers : {};
  return defaultConfig().providers.map((template) => {
    const keyName = template.id + 'ApiKey';
    return {
      ...template,
      api_key: typeof legacy[keyName] === 'string' ? legacy[keyName] : '',
    };
  });
}

function normalizeProviderEntry(provider) {
  const source = provider && typeof provider === 'object' ? provider : {};
  const id = String(source.id || source.label || 'provider')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    || 'provider';
  return {
    id,
    label: typeof source.label === 'string' && source.label.trim() ? source.label.trim() : id,
    api_key: typeof source.api_key === 'string' ? source.api_key : '',
    url: typeof source.url === 'string' ? source.url.trim() : '',
    auth_style: typeof source.auth_style === 'string' && source.auth_style.trim() ? source.auth_style.trim() : 'bearer',
    extract: typeof source.extract === 'string' ? source.extract.trim() : '',
    unit: typeof source.unit === 'string' ? source.unit.trim() : '',
    enabled: source.enabled !== false,
  };
}

function normalizeConfig(config) {
  const defaults = defaultConfig();
  const sourceConfig = config && typeof config === 'object' ? config : {};
  const sources = sourceConfig.sources && typeof sourceConfig.sources === 'object' ? sourceConfig.sources : {};
  const providers = Array.isArray(sourceConfig.providers)
    ? sourceConfig.providers.map(normalizeProviderEntry)
    : legacyProvidersToArray(sourceConfig.providers);
  return {
    extraStatuslineCommand: typeof sourceConfig.extraStatuslineCommand === 'string'
      ? sourceConfig.extraStatuslineCommand
      : defaults.extraStatuslineCommand,
    sources: {
      claudeCredentialsPath: typeof sources.claudeCredentialsPath === 'string' && sources.claudeCredentialsPath.trim()
        ? sources.claudeCredentialsPath.trim()
        : defaults.sources.claudeCredentialsPath,
      codexSessionsDir: typeof sources.codexSessionsDir === 'string' && sources.codexSessionsDir.trim()
        ? sources.codexSessionsDir.trim()
        : defaults.sources.codexSessionsDir,
    },
    providers,
  };
}

function readDashboardConfig() {
  const raw = readJson(CONFIG_PATH);
  const normalized = normalizeConfig(raw);
  if (
    raw
    && typeof raw === 'object'
    && raw.providers
    && typeof raw.providers === 'object'
    && !Array.isArray(raw.providers)
  ) {
    writeJsonAtomic0600(CONFIG_PATH, normalized);
  }
  return normalized;
}

function resolveUserPath(filePath) {
  const text = String(filePath || '');
  if (text === '~') return os.homedir();
  if (text.startsWith('~' + path.sep)) return path.join(os.homedir(), text.slice(2));
  return text;
}

function getRuntimeConfig() {
  const config = readDashboardConfig();
  return {
    ...config,
    sources: {
      claudeCredentialsPath: resolveUserPath(config.sources.claudeCredentialsPath),
      codexSessionsDir: resolveUserPath(config.sources.codexSessionsDir),
    },
  };
}

function maskSecret(value) {
  // Fixed-length mask: never leak the original secret's length.
  const text = String(value || '');
  if (!text) return '';
  if (text.length <= 4) return '****';
  return '****' + text.slice(-4);
}


const SENSITIVE_PARAM = /key|token|secret|auth|sig|password|credential/i;

function maskUrlCredentials(rawUrl) {
  const text = String(rawUrl || '');
  if (!text) return '';
  let parsed;
  try {
    parsed = new URL(text);
  } catch (error) {
    return text;
  }
  if (parsed.username) parsed.username = '***';
  if (parsed.password) parsed.password = '***';
  for (const [name, value] of parsed.searchParams.entries()) {
    if (SENSITIVE_PARAM.test(name) && value) parsed.searchParams.set(name, maskSecret(value));
  }
  return parsed.toString();
}

function mergeMaskedUrl(incomingUrl, previousUrl) {
  const incoming = String(incomingUrl || '');
  if (previousUrl && incoming === maskUrlCredentials(previousUrl)) return previousUrl;
  return incoming;
}

function settingsPayload() {
  const config = getRuntimeConfig();
  return {
    configPath: CONFIG_PATH,
    defaults: defaultConfig(),
    templates: {
      providers: providerTemplates(),
    },
    values: {
      sources: config.sources,
      providers: config.providers.map((provider) => ({
        ...provider,
        api_key: maskSecret(provider.api_key),
        url: maskUrlCredentials(provider.url),
      })),
    },
  };
}

function mergeSettingsConfig(body) {
  const existing = readDashboardConfig();
  const incoming = body && typeof body === 'object' ? body : {};
  const sources = incoming.sources && typeof incoming.sources === 'object' ? incoming.sources : {};
  const incomingProviders = Array.isArray(incoming.providers) ? incoming.providers : [];
  const existingById = new Map(existing.providers.map((provider) => [provider.id, provider]));
  const providers = incomingProviders.map((provider) => {
    const normalized = normalizeProviderEntry(provider);
    const previous = existingById.get(normalized.id) || {};
    return {
      ...normalized,
      api_key: mergeSecretValue(normalized.api_key, previous.api_key),
      url: mergeMaskedUrl(normalized.url, previous.url),
    };
  });

  const next = normalizeConfig({
    ...existing,
    sources: {
      ...existing.sources,
      claudeCredentialsPath: typeof sources.claudeCredentialsPath === 'string' && sources.claudeCredentialsPath.trim()
        ? sources.claudeCredentialsPath.trim()
        : defaultConfig().sources.claudeCredentialsPath,
      codexSessionsDir: typeof sources.codexSessionsDir === 'string' && sources.codexSessionsDir.trim()
        ? sources.codexSessionsDir.trim()
        : defaultConfig().sources.codexSessionsDir,
    },
    providers,
  });
  writeJsonAtomic0600(CONFIG_PATH, next);
  return next;
}

function mergeSecretValue(incoming, existing) {
  if (typeof incoming !== 'string') return existing || '';
  const text = incoming.trim();
  if (!text || /^\*+$/.test(text)) return existing || '';
  return text;
}

function readRequestJson(request, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => {
      body += chunk;
      if (body.length > limit) {
        reject(new Error('request body too large'));
        request.destroy();
      }
    });
    request.on('end', () => {
      if (!body) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(body));
      } catch (error) {
        reject(new Error('invalid JSON body'));
      }
    });
    request.on('error', reject);
  });
}

function parseJsonLine(line) {
  if (!line) return null;
  try {
    const value = JSON.parse(line);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch (error) {
    return null;
  }
}

function number(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function addUsage(target, usage) {
  target.inputTokens += number(usage.inputTokens);
  target.cachedInputTokens += number(usage.cachedInputTokens);
  target.cacheCreationInputTokens += number(usage.cacheCreationInputTokens);
  target.cacheReadInputTokens += number(usage.cacheReadInputTokens);
  target.outputTokens += number(usage.outputTokens);
  target.reasoningOutputTokens += number(usage.reasoningOutputTokens);
  target.totalTokens += number(usage.totalTokens);
  target.estimatedCostUsd += number(usage.estimatedCostUsd);
}

function blankUsage() {
  return {
    requests: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: 0,
    firstAt: null,
    lastAt: null,
  };
}

function updateFirstLast(target, timestamp) {
  if (!timestamp) return;
  if (!target.firstAt || timestamp < target.firstAt) target.firstAt = timestamp;
  if (!target.lastAt || timestamp > target.lastAt) target.lastAt = timestamp;
}

function listFiles(root, predicate, cutoffMs) {
  const results = [];
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    let stat = null;
    try {
      stat = fs.statSync(current);
    } catch (error) {
      continue;
    }

    if (cutoffMs && stat.mtimeMs < cutoffMs && stat.isFile()) continue;

    if (stat.isDirectory()) {
      let names = [];
      try {
        names = fs.readdirSync(current);
      } catch (error) {
        continue;
      }
      for (const name of names) {
        stack.push(path.join(current, name));
      }
      continue;
    }

    if (stat.isFile() && predicate(current)) {
      results.push(current);
    }
  }
  return results;
}

function normalizeClaudeWindow(windowData) {
  if (!windowData || typeof windowData.used_percentage !== 'number') return null;
  return {
    used: windowData.used_percentage,
    resetAt: windowData.resets_at ? windowData.resets_at * 1000 : null,
  };
}

function normalizeCodexWindow(windowData) {
  if (!windowData || typeof windowData.used_percent !== 'number') return null;
  return {
    used: windowData.used_percent,
    resetAt: windowData.resets_at ? windowData.resets_at * 1000 : null,
    windowMinutes: typeof windowData.window_minutes === 'number' ? windowData.window_minutes : null,
  };
}

// Codex dropped the fixed 5h/weekly pairing in 2026-07: `primary` became the
// weekly window and `secondary` disappeared. Slots are therefore assigned by
// advertised window duration; payloads without durations (older Codex
// versions) keep the historical positional mapping.
const CODEX_LONG_WINDOW_MINUTES = 24 * 60;

function classifyCodexWindows(primary, secondary) {
  // Per-window: duration decides the slot when advertised, position otherwise;
  // if the preferred slot is taken the window spills into the free one instead
  // of being dropped (labels derive from windowMinutes, so a spilled window
  // still reads correctly).
  const slots = { five: null, seven: null };
  const entries = [
    { win: primary, positional: 'five' },
    { win: secondary, positional: 'seven' },
  ];
  for (const entry of entries) {
    if (!entry.win) continue;
    const preferred = typeof entry.win.windowMinutes === 'number'
      ? (entry.win.windowMinutes >= CODEX_LONG_WINDOW_MINUTES ? 'seven' : 'five')
      : entry.positional;
    const slot = slots[preferred] ? (preferred === 'five' ? 'seven' : 'five') : preferred;
    if (!slots[slot]) slots[slot] = entry.win;
  }
  return slots;
}

function normalizeCodexCredits(credits) {
  if (!credits || typeof credits !== 'object') return null;
  if (credits.hasCredits === false || credits.has_credits === false) return null;
  const balance = credits.balance == null ? NaN : Number(credits.balance);
  const unlimited = Boolean(credits.unlimited);
  if (!Number.isFinite(balance) && !unlimited) return null;
  return {
    balance: Number.isFinite(balance) ? balance : null,
    unlimited,
  };
}

function staleReasonForAge(timestamp, staleMs, now) {
  if (!timestamp) return 'no data';
  if (now - timestamp <= staleMs) return '';
  const minutes = Math.max(1, Math.floor((now - timestamp) / 60000));
  return 'snapshot older than ' + minutes + 'm';
}

function annotateUsageSnapshot(snapshot, source, staleMs, now, forcedReason) {
  const fetchedAt = snapshot && snapshot.fetchedAt ? snapshot.fetchedAt : null;
  const ageReason = staleReasonForAge(fetchedAt, staleMs, now);
  const staleReason = forcedReason || ageReason;
  return {
    // Extra account fields (codex credits/planType/resetCredits) ride along.
    ...(snapshot || {}),
    fetchedAt,
    updatedAt: fetchedAt,
    source,
    stale: Boolean(staleReason),
    staleReason,
    five: snapshot && snapshot.five ? snapshot.five : null,
    seven: snapshot && snapshot.seven ? snapshot.seven : null,
  };
}

function readClaudeUsage(now = Date.now(), forcedReason = '') {
  const data = readJson(CLAUDE_CACHE);
  if (!data || !data.rate_limits) {
    return annotateUsageSnapshot(
      { fetchedAt: null, five: null, seven: null },
      'claude-statusline-cache',
      CLAUDE_USAGE_STALE_MS,
      now,
      forcedReason || 'no statusline cache data'
    );
  }

  const fetchedAt = data.fetchedAt || null;
  if (!fetchedAt || now - fetchedAt > CLAUDE_FALLBACK_MAX_MS) {
    const ageNote = fetchedAt
      ? 'statusline cache ' + Math.round((now - fetchedAt) / 3600000) + 'h old, numbers hidden'
      : 'statusline cache has no timestamp';
    return annotateUsageSnapshot(
      { fetchedAt, five: null, seven: null },
      'claude-statusline-cache',
      CLAUDE_USAGE_STALE_MS,
      now,
      (forcedReason ? forcedReason + ' · ' : '') + ageNote,
    );
  }

  return annotateUsageSnapshot({
    fetchedAt,
    five: normalizeClaudeWindow(data.rate_limits.five_hour),
    seven: normalizeClaudeWindow(data.rate_limits.seven_day),
  }, 'claude-statusline-cache', CLAUDE_USAGE_STALE_MS, now, forcedReason);
}

function parseResetAt(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value * 1000;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function normalizeClaudeApiWindow(windowData) {
  if (!windowData || typeof windowData.utilization !== 'number') return null;
  return {
    used: windowData.utilization,
    resetAt: parseResetAt(windowData.resets_at),
  };
}

async function refreshClaudeAccessToken(refreshToken, fetchImpl) {
  if (!refreshToken || typeof fetchImpl !== 'function') {
    return { token: '', error: 'missing refresh token' };
  }

  const response = await fetchImpl(CLAUDE_TOKEN_API, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'anthropic-beta': 'oauth-2025-04-20',
    },
    body: JSON.stringify({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: CLAUDE_OAUTH_CLIENT_ID,
    }),
  });

  if (!response.ok) {
    return { token: '', error: 'OAuth refresh failed HTTP ' + response.status };
  }

  let body = null;
  try {
    body = await response.json();
  } catch (error) {
    return { token: '', error: 'OAuth refresh returned invalid JSON' };
  }

  const accessToken = typeof body.access_token === 'string' ? body.access_token
    : typeof body.accessToken === 'string' ? body.accessToken
      : '';
  const nextRefreshToken = typeof body.refresh_token === 'string' ? body.refresh_token
    : typeof body.refreshToken === 'string' ? body.refreshToken
      : refreshToken;
  let expiresAt = null;
  if (typeof body.expires_in === 'number' && Number.isFinite(body.expires_in)) {
    expiresAt = Date.now() + body.expires_in * 1000;
  } else if (typeof body.expiresAt === 'number') {
    expiresAt = body.expiresAt;
  } else if (typeof body.expires_at === 'string') {
    const parsed = Date.parse(body.expires_at);
    if (Number.isFinite(parsed)) expiresAt = parsed;
  }

  if (!accessToken || !expiresAt) {
    return { token: '', error: 'OAuth refresh response missing access token or expiry' };
  }

  return {
    token: accessToken,
    refreshToken: nextRefreshToken,
    expiresAt,
    error: '',
  };
}

function readClaudeOAuth(credentialsPath) {
  const credentials = readJson(credentialsPath);
  const oauth = credentials && credentials.claudeAiOauth;
  return oauth && typeof oauth === 'object' && !Array.isArray(oauth) ? oauth : null;
}

// The credentials file is shared with Claude Code, which rotates the refresh
// token on its own schedule. Always refresh from the freshest on-disk state,
// and after a failure re-read once more: a rotation that landed while we were
// refreshing looks identical to a dead token until we look at the file again.
async function refreshClaudeOAuthWithReread(credentialsPath, fetchImpl, now = Date.now()) {
  const oauth = readClaudeOAuth(credentialsPath) || {};
  if (typeof oauth.accessToken === 'string' && oauth.accessToken
      && typeof oauth.expiresAt === 'number' && oauth.expiresAt > now) {
    return { token: oauth.accessToken, expiresAt: oauth.expiresAt, tokenSource: 'stored-token', error: '' };
  }

  let refreshed = null;
  try {
    refreshed = await refreshClaudeAccessToken(oauth.refreshToken, fetchImpl);
  } catch (error) {
    return { token: '', error: 'OAuth refresh unavailable' };
  }
  if (!refreshed.token) {
    const reread = readClaudeOAuth(credentialsPath) || {};
    if (typeof reread.accessToken === 'string' && reread.accessToken
        && typeof reread.expiresAt === 'number' && reread.expiresAt > now) {
      return { token: reread.accessToken, expiresAt: reread.expiresAt, tokenSource: 'stored-token', error: '' };
    }
    if (typeof reread.refreshToken === 'string' && reread.refreshToken
        && reread.refreshToken !== oauth.refreshToken) {
      try {
        refreshed = await refreshClaudeAccessToken(reread.refreshToken, fetchImpl);
      } catch (error) {
        return { token: '', error: 'OAuth refresh unavailable' };
      }
    }
  }
  if (!refreshed.token) {
    return { token: '', error: refreshed.error || 'OAuth token expired' };
  }
  try {
    persistClaudeOAuthRefresh(credentialsPath, refreshed);
  } catch (error) {
    return { token: '', error: 'OAuth refresh persistence failed' };
  }
  return { token: refreshed.token, expiresAt: refreshed.expiresAt, tokenSource: 'refreshed-token', error: '' };
}

// The statusLine cache only updates during interactive Claude Code sessions,
// so headless/SDK usage never refreshes it. Prefer the live OAuth usage API
// (same account-wide numbers Claude Code shows in /usage) and fall back to
// the statusLine cache when the API or credentials are unavailable.
async function fetchClaudeUsageFromApi() {
  const fetchImpl = global.fetch;
  if (typeof fetchImpl !== 'function') {
    return { data: null, error: 'fetch unavailable' };
  }
  const config = getRuntimeConfig();
  const credentialsPath = config.sources.claudeCredentialsPath;
  const credentials = readJson(credentialsPath);
  const oauth = credentials && credentials.claudeAiOauth;
  let token = oauth && typeof oauth.accessToken === 'string' ? oauth.accessToken : '';
  let tokenExpiresAt = oauth && typeof oauth.expiresAt === 'number' ? oauth.expiresAt : null;
  let tokenSource = 'stored-token';
  if (!token && !(oauth && typeof oauth.refreshToken === 'string')) {
    return { data: null, error: 'missing OAuth token' };
  }
  if (tokenExpiresAt && tokenExpiresAt <= Date.now()) {
    const refreshedAuth = await refreshClaudeOAuthWithReread(credentialsPath, fetchImpl);
    if (!refreshedAuth.token) {
      return { data: null, error: refreshedAuth.error };
    }
    token = refreshedAuth.token;
    tokenExpiresAt = refreshedAuth.expiresAt;
    tokenSource = refreshedAuth.tokenSource;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetchImpl(CLAUDE_USAGE_API, {
      headers: {
        Authorization: 'Bearer ' + token,
        'anthropic-beta': 'oauth-2025-04-20',
        'Content-Type': 'application/json',
      },
      signal: controller.signal,
    });
    if (!response.ok) {
      const retryAfterSeconds = Number(response.headers && typeof response.headers.get === 'function'
        ? response.headers.get('retry-after')
        : 0);
      return {
        data: null,
        error: 'usage API failed HTTP ' + response.status,
        retryAfterMs: Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0 ? retryAfterSeconds * 1000 : 0,
      };
    }
    const body = await response.json();
    const five = normalizeClaudeApiWindow(body && body.five_hour);
    const seven = normalizeClaudeApiWindow(body && body.seven_day);
    if (!five && !seven) {
      return { data: null, error: 'usage API response missing windows' };
    }
    const fetchedAt = Date.now();
    return {
      data: {
        fetchedAt,
        updatedAt: fetchedAt,
        source: 'oauth-api',
        tokenSource,
        tokenExpiresAt,
        stale: false,
        staleReason: '',
        five,
        seven,
      },
      error: '',
    };
  } catch (error) {
    return { data: null, error: error && error.name === 'AbortError' ? 'usage API timed out' : 'usage API unavailable' };
  } finally {
    clearTimeout(timer);
  }
}

let claudeApiCache = { attemptedAt: 0, data: null, error: '', failures: 0 };
// Last SUCCESSFUL API payload. The usage endpoint is rate-limited per account
// and shared with Claude Code's own polling, so transient 429s are normal —
// a recent last-good snapshot is far closer to the truth than the statusline
// cache file (often hours/days old).
// The last good API snapshot also lives on disk so a restart during a 429
// window resumes from recent numbers instead of the ancient statusline cache.
const CLAUDE_LAST_GOOD_CACHE = process.env.CLAUDE_LAST_GOOD_CACHE
  || path.join(__dirname, 'last-good.json');
// 429 windows on the shared usage endpoint can outlast an hour; a last-good
// snapshot with an honest age label beats regressing to ancient fallbacks.
const CLAUDE_LAST_GOOD_MAX_MS = envNumber('CLAUDE_LAST_GOOD_MAX_MS', 6 * 3600000);

let claudeLastGoodApi = { data: null, fetchedAt: 0 };
(function restoreClaudeLastGood() {
  const saved = readJson(CLAUDE_LAST_GOOD_CACHE);
  const entry = saved && saved.claude;
  if (entry && entry.data && typeof entry.fetchedAt === 'number'
      && Date.now() - entry.fetchedAt <= CLAUDE_LAST_GOOD_MAX_MS) {
    claudeLastGoodApi = { data: entry.data, fetchedAt: entry.fetchedAt };
  }
}());

function persistClaudeLastGood() {
  try {
    writeJsonAtomic0600(CLAUDE_LAST_GOOD_CACHE, { claude: claudeLastGoodApi });
  } catch (error) { /* cache only — never let persistence break serving */ }
}

function claudeBackoffMs(failures) {
  if (failures <= 0) return CLAUDE_API_CACHE_MS;
  return Math.min(CLAUDE_API_CACHE_MS * (3 ** failures), 15 * 60000);
}

async function getClaudeUsage() {
  const now = Date.now();
  // Honour an explicit Retry-After from the rate-limited usage endpoint;
  // otherwise fall back to the exponential backoff.
  const waitMs = Math.max(claudeBackoffMs(claudeApiCache.failures), claudeApiCache.retryAfterMs || 0);
  if (now - claudeApiCache.attemptedAt >= waitMs) {
    const result = await fetchClaudeUsageFromApi();
    const failures = result.data ? 0 : claudeApiCache.failures + 1;
    claudeApiCache = {
      attemptedAt: now,
      data: result.data,
      error: result.error || '',
      failures,
      retryAfterMs: result.retryAfterMs || 0,
    };
    if (result.data) {
      claudeLastGoodApi = { data: result.data, fetchedAt: now };
      persistClaudeLastGood();
    }
  }
  if (claudeApiCache.data) return claudeApiCache.data;

  // API currently unavailable: prefer the last good API snapshot while it is
  // recent enough. Age is the only thing that makes it stale — transient
  // upstream errors (429 bursts are routine on this shared, rate-limited
  // endpoint) must not red-flag numbers that are seconds old. Once the
  // snapshot really is old, surface the upstream error next to the age.
  if (claudeLastGoodApi.data && now - claudeLastGoodApi.fetchedAt <= CLAUDE_LAST_GOOD_MAX_MS) {
    const snapshot = annotateUsageSnapshot(
      { ...claudeLastGoodApi.data, source: 'oauth-api-last-good' },
      'oauth-api-last-good',
      CLAUDE_USAGE_STALE_MS,
      now,
    );
    if (snapshot.stale && claudeApiCache.error) {
      snapshot.staleReason = snapshot.staleReason + ' · ' + claudeApiCache.error;
    }
    return snapshot;
  }

  // Fall back to the statusLine cache file when the API is unavailable.
  // Read it fresh each time: it is cheap and an interactive session may
  // refresh it at any moment.
  return readClaudeUsage(now, claudeApiCache.error || 'live OAuth unavailable');
}

function getCodexDayDirectory(date) {
  return path.join(
    getRuntimeConfig().sources.codexSessionsDir,
    String(date.getFullYear()),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  );
}

function readCodexUsage(nowMs = Date.now()) {
  const codexSessionsDir = getRuntimeConfig().sources.codexSessionsDir;
  if (!fs.existsSync(codexSessionsDir)) {
    return annotateUsageSnapshot(
      { fetchedAt: null, five: null, seven: null },
      'codex-session-rate-limits',
      CODEX_USAGE_STALE_MS,
      nowMs,
      'no Codex sessions directory'
    );
  }

  let newest = null;
  const files = listFiles(
    codexSessionsDir,
    (filePath) => path.basename(filePath).startsWith('rollout-') && filePath.endsWith('.jsonl')
  );

  for (const filePath of files) {
    let lines = [];
    try {
      lines = fs.readFileSync(filePath, 'utf8').split('\n');
    } catch (error) {
      continue;
    }

    for (const line of lines) {
      if (!line || !line.includes('token_count')) continue;

      const event = parseJsonLine(line);
      const payload = event && event.payload;
      if (!payload || payload.type !== 'token_count' || !payload.rate_limits) continue;

      const timestamp = Date.parse(event.timestamp || 0);
      if (!timestamp) continue;

      if (!newest || timestamp > newest.timestamp) {
        newest = { timestamp, rateLimits: payload.rate_limits, filePath };
      }
    }
  }

  if (!newest) {
    return annotateUsageSnapshot(
      { fetchedAt: null, five: null, seven: null },
      'codex-session-rate-limits',
      CODEX_USAGE_STALE_MS,
      nowMs,
      'no Codex rate limit snapshots'
    );
  }

  if (nowMs - newest.timestamp > CODEX_FALLBACK_MAX_MS) {
    const hours = Math.round((nowMs - newest.timestamp) / 3600000);
    return annotateUsageSnapshot(
      { fetchedAt: newest.timestamp, five: null, seven: null },
      'codex-session-rate-limits',
      CODEX_USAGE_STALE_MS,
      nowMs,
      'session snapshot ' + hours + 'h old, numbers hidden',
    );
  }

  const windows = classifyCodexWindows(
    normalizeCodexWindow(newest.rateLimits.primary),
    normalizeCodexWindow(newest.rateLimits.secondary),
  );
  const snapshot = annotateUsageSnapshot({
    fetchedAt: newest.timestamp,
    five: windows.five,
    seven: windows.seven,
    credits: normalizeCodexCredits(newest.rateLimits.credits),
    planType: typeof newest.rateLimits.plan_type === 'string' ? newest.rateLimits.plan_type : null,
    resetCredits: null,
  }, 'codex-session-rate-limits', CODEX_USAGE_STALE_MS, nowMs);
  return {
    ...snapshot,
    snapshotFile: newest.filePath,
  };
}

function normalizeAppServerWindow(windowData) {
  if (!windowData || typeof windowData.usedPercent !== 'number') return null;
  return {
    used: windowData.usedPercent,
    resetAt: typeof windowData.resetsAt === 'number' ? windowData.resetsAt * 1000 : null,
    windowMinutes: typeof windowData.windowDurationMins === 'number' ? windowData.windowDurationMins : null,
  };
}

function parseAppServerRateLimits(result, nowMs = Date.now()) {
  const rateLimits = result && result.rateLimits;
  const { five, seven } = classifyCodexWindows(
    normalizeAppServerWindow(rateLimits && rateLimits.primary),
    normalizeAppServerWindow(rateLimits && rateLimits.secondary),
  );
  if (!five && !seven) return null;
  const resetCredits = result && result.rateLimitResetCredits
    && typeof result.rateLimitResetCredits.availableCount === 'number'
    ? result.rateLimitResetCredits.availableCount
    : null;
  return {
    fetchedAt: nowMs,
    five,
    seven,
    credits: normalizeCodexCredits(rateLimits && rateLimits.credits),
    planType: rateLimits && typeof rateLimits.planType === 'string' ? rateLimits.planType : null,
    resetCredits,
  };
}

// Ask `codex app-server` for the account-level rate limits: a pure metadata
// read (no model call, no quota) answered fresh by the backend, so it stays
// accurate even when Codex only runs on other machines. Protocol: JSONL over
// stdio with an initialize/initialized handshake (jsonrpc field omitted).
function fetchCodexRateLimitsFromAppServer() {
  return new Promise((resolve) => {
    let child = null;
    try {
      child = spawn(CODEX_BIN, ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'] });
    } catch (error) {
      resolve({ data: null, error: 'app-server spawn failed' });
      return;
    }
    let buffer = '';
    let settled = false;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill('SIGKILL'); } catch (error) {}
      resolve(outcome);
    };
    const timer = setTimeout(
      () => finish({ data: null, error: 'app-server timed out' }),
      CODEX_APPSERVER_TIMEOUT_MS,
    );
    child.on('error', () => finish({ data: null, error: 'app-server unavailable' }));
    child.on('exit', () => finish({ data: null, error: 'app-server exited early' }));
    child.stdin.on('error', () => {});
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let newlineIndex = buffer.indexOf('\n');
      while (newlineIndex !== -1) {
        const line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        const message = parseJsonLine(line);
        if (message && message.id === 1) {
          const data = message.result ? parseAppServerRateLimits(message.result) : null;
          finish(data ? { data, error: '' } : { data: null, error: 'app-server response missing rate limits' });
          return;
        }
        newlineIndex = buffer.indexOf('\n');
      }
    });
    try {
      child.stdin.write(
        JSON.stringify({ method: 'initialize', id: 0, params: { clientInfo: { name: 'claude_codex_usage_dashboard', title: 'Usage Dashboard', version: PKG_VERSION } } }) + '\n'
        + JSON.stringify({ method: 'initialized', params: {} }) + '\n'
        + JSON.stringify({ method: 'account/rateLimits/read', id: 1 }) + '\n',
      );
    } catch (error) {
      finish({ data: null, error: 'app-server write failed' });
    }
  });
}

let codexCache = { fetchedAt: 0, data: null };
let codexAppServerCache = { attemptedAt: 0, data: null, error: '', failures: 0 };
let codexAppServerLastGood = { data: null, fetchedAt: 0 };

function codexAppServerBackoffMs(failures) {
  if (failures <= 0) return CODEX_APPSERVER_POLL_MS;
  return Math.min(CODEX_APPSERVER_POLL_MS * (3 ** failures), 15 * 60000);
}

async function getCodexUsage() {
  const now = Date.now();
  if (!CODEX_APPSERVER_DISABLED) {
    if (now - codexAppServerCache.attemptedAt >= codexAppServerBackoffMs(codexAppServerCache.failures)) {
      // Claim the slot synchronously so concurrent requests never stack probes.
      codexAppServerCache = { ...codexAppServerCache, attemptedAt: now };
      const result = await fetchCodexRateLimitsFromAppServer();
      const failures = result.data ? 0 : codexAppServerCache.failures + 1;
      codexAppServerCache = { attemptedAt: now, data: result.data, error: result.error || '', failures };
      if (result.data) codexAppServerLastGood = { data: result.data, fetchedAt: now };
    }
    if (codexAppServerCache.data) {
      // A snapshot younger than one poll interval is by definition current.
      const staleMs = Math.max(CODEX_USAGE_STALE_MS, CODEX_APPSERVER_POLL_MS + 60000);
      return annotateUsageSnapshot(codexAppServerCache.data, 'codex-app-server', staleMs, now);
    }
    if (codexAppServerLastGood.data && now - codexAppServerLastGood.fetchedAt <= CODEX_LAST_GOOD_MAX_MS) {
      // Same calibration as the Claude side: age decides staleness, the
      // probe error only annotates an already-old snapshot.
      const snapshot = annotateUsageSnapshot(
        { ...codexAppServerLastGood.data },
        'codex-app-server-last-good',
        CODEX_USAGE_STALE_MS,
        now,
      );
      if (snapshot.stale && codexAppServerCache.error) {
        snapshot.staleReason = snapshot.staleReason + ' · ' + codexAppServerCache.error;
      }
      return snapshot;
    }
  }

  // Fall back to the passive session-file scan (only sees Codex runs on this
  // host, but better than nothing when the app-server probe is unavailable).
  if (codexCache.data && now - codexCache.fetchedAt < 8000) {
    return codexCache.data;
  }

  let data = null;
  try {
    data = readCodexUsage();
  } catch (error) {
    data = { fetchedAt: null, five: null, seven: null };
  }

  codexCache = { fetchedAt: now, data };
  return data;
}

function readSessionIndex() {
  const byId = new Map();
  let text = '';
  try {
    text = fs.readFileSync(CODEX_SESSION_INDEX, 'utf8');
  } catch (error) {
    return byId;
  }

  for (const line of text.split('\n')) {
    const event = parseJsonLine(line);
    if (!event || !event.id) continue;
    byId.set(event.id, {
      id: event.id,
      name: event.thread_name || event.name || '',
      updatedAt: event.updated_at || null,
    });
  }
  return byId;
}

function extractSessionId(filePath) {
  const match = path.basename(filePath).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i);
  return match ? match[1] : path.basename(filePath, '.jsonl');
}

function codexRatesFor(model, inputTokens) {
  const price = CODEX_PRICES[model] || CODEX_PRICES[model && model.split('-').slice(0, 2).join('-')] || null;
  if (!price) return null;
  return inputTokens > price.longThreshold ? price.long : price.short;
}

function estimateCodexCost(model, usage) {
  const input = number(usage.input_tokens);
  const cached = Math.min(input, number(usage.cached_input_tokens));
  const uncached = Math.max(0, input - cached);
  const output = number(usage.output_tokens);
  const rates = codexRatesFor(model, input);
  if (!rates) return 0;
  return (uncached * rates.input + cached * rates.cached + output * rates.output) / 1000000;
}

function codexUsageFromTokenCount(model, tokenUsage) {
  const inputTokens = number(tokenUsage && tokenUsage.input_tokens);
  const cachedInputTokens = Math.min(inputTokens, number(tokenUsage && tokenUsage.cached_input_tokens));
  const outputTokens = number(tokenUsage && tokenUsage.output_tokens);
  const reasoningOutputTokens = number(tokenUsage && tokenUsage.reasoning_output_tokens);
  return {
    inputTokens,
    cachedInputTokens,
    outputTokens,
    reasoningOutputTokens,
    totalTokens: number(tokenUsage && tokenUsage.total_tokens) || inputTokens + outputTokens,
    estimatedCostUsd: estimateCodexCost(model, tokenUsage || {}),
  };
}

function modelLabelFromContext(event, payload) {
  return (payload && payload.model) || event.model || '';
}

function readCodexDetails(cutoffMs) {
  const sessionIndex = readSessionIndex();
  const codexSessionsDir = getRuntimeConfig().sources.codexSessionsDir;
  const files = fs.existsSync(codexSessionsDir)
    ? listFiles(codexSessionsDir, (filePath) => path.basename(filePath).startsWith('rollout-') && filePath.endsWith('.jsonl'), cutoffMs)
    : [];

  const sessions = [];
  const totals = blankUsage();
  const hermesTotals = blankUsage();
  const byModel = new Map();
  const byCwd = new Map();
  let newestRateLimits = null;

  for (const filePath of files) {
    const id = extractSessionId(filePath);
    const indexInfo = sessionIndex.get(id) || {};
    const session = {
      id,
      file: filePath,
      name: indexInfo.name || id,
      cwd: '',
      model: '',
      startedAt: null,
      lastAt: null,
      tokenEvents: 0,
      contextWindow: null,
      rateLimits: null,
      usage: blankUsage(),
      hermesLikely: /hermes/i.test(indexInfo.name || ''),
    };

    let text = '';
    try {
      text = fs.readFileSync(filePath, 'utf8');
    } catch (error) {
      continue;
    }

    for (const line of text.split('\n')) {
      const event = parseJsonLine(line);
      if (!event) continue;
      const timestampMs = Date.parse(event.timestamp || 0);
      if (timestampMs && timestampMs < cutoffMs) continue;
      const timestamp = timestampMs || null;
      const payload = event.payload && typeof event.payload === 'object' ? event.payload : {};
      const type = payload.type || event.type || '';

      if (timestamp) {
        if (!session.startedAt || timestamp < session.startedAt) session.startedAt = timestamp;
        if (!session.lastAt || timestamp > session.lastAt) session.lastAt = timestamp;
      }

      if (type === 'session_meta') {
        session.cwd = payload.cwd || event.cwd || session.cwd;
      } else if (type === 'turn_context') {
        session.cwd = payload.cwd || event.cwd || session.cwd;
        session.model = modelLabelFromContext(event, payload) || session.model;
      } else if (type === 'token_count') {
        const info = payload.info || {};
        const lastUsage = info.last_token_usage || null;
        const totalUsage = info.total_token_usage || null;
        if (payload.model && !session.model) session.model = payload.model;
        if (payload.model_context_window) session.contextWindow = payload.model_context_window;
        if (payload.rate_limits) session.rateLimits = payload.rate_limits;
        if (payload.rate_limits && (!newestRateLimits || timestamp > newestRateLimits.timestamp)) {
          newestRateLimits = { timestamp, rateLimits: payload.rate_limits };
        }

        if (lastUsage) {
          const usage = codexUsageFromTokenCount(session.model || 'gpt-5.5', lastUsage);
          addUsage(session.usage, usage);
          session.usage.requests += 1;
          updateFirstLast(session.usage, timestamp);
          session.tokenEvents += 1;
        } else if (totalUsage && session.tokenEvents === 0) {
          const usage = codexUsageFromTokenCount(session.model || 'gpt-5.5', totalUsage);
          addUsage(session.usage, usage);
          session.usage.requests += 1;
          updateFirstLast(session.usage, timestamp);
          session.tokenEvents += 1;
        }
      }

    }

    if (session.cwd.includes('/fun_think') || session.cwd.includes('/hermes')) {
      session.hermesLikely = true;
    }
    if (!session.model) session.model = 'unknown';
    if (!session.cwd) session.cwd = '(unknown)';

    if (session.usage.requests === 0) continue;

    addUsage(totals, session.usage);
    totals.requests += session.usage.requests;
    updateFirstLast(totals, session.startedAt);
    updateFirstLast(totals, session.lastAt);

    if (session.hermesLikely) {
      addUsage(hermesTotals, session.usage);
      hermesTotals.requests += session.usage.requests;
      updateFirstLast(hermesTotals, session.startedAt);
      updateFirstLast(hermesTotals, session.lastAt);
    }

    const modelTotals = byModel.get(session.model) || blankUsage();
    addUsage(modelTotals, session.usage);
    modelTotals.requests += session.usage.requests;
    updateFirstLast(modelTotals, session.startedAt);
    updateFirstLast(modelTotals, session.lastAt);
    byModel.set(session.model, modelTotals);

    const cwdTotals = byCwd.get(session.cwd) || blankUsage();
    addUsage(cwdTotals, session.usage);
    cwdTotals.requests += session.usage.requests;
    updateFirstLast(cwdTotals, session.startedAt);
    updateFirstLast(cwdTotals, session.lastAt);
    byCwd.set(session.cwd, cwdTotals);

    sessions.push(session);
  }

  sessions.sort((a, b) => number(b.lastAt) - number(a.lastAt));

  return {
    sessions,
    totals,
    hermesTotals,
    byModel: Array.from(byModel.entries())
      .map(([model, usage]) => ({ model, usage }))
      .sort((a, b) => b.usage.estimatedCostUsd - a.usage.estimatedCostUsd),
    byCwd: Array.from(byCwd.entries())
      .map(([cwd, usage]) => ({ cwd, usage }))
      .sort((a, b) => b.usage.estimatedCostUsd - a.usage.estimatedCostUsd),
    latestRateLimits: newestRateLimits,
  };
}

function claudeRatesFor(model) {
  if (CLAUDE_PRICES[model]) return CLAUDE_PRICES[model];
  if (model && model.startsWith('claude-opus-4')) return CLAUDE_PRICES['claude-opus-4-8'];
  if (model && model.startsWith('claude-sonnet-5')) return CLAUDE_PRICES['claude-sonnet-5'];
  return null;
}

function estimateClaudeCost(model, usage) {
  const rates = claudeRatesFor(model);
  if (!rates) return 0;
  const cache = usage.cache_creation || {};
  const cacheWrite5m = number(cache.ephemeral_5m_input_tokens);
  const cacheWrite1h = number(cache.ephemeral_1h_input_tokens);
  const totalCacheWrite = number(usage.cache_creation_input_tokens);
  const uncategorizedCacheWrite = Math.max(0, totalCacheWrite - cacheWrite5m - cacheWrite1h);
  return (
    number(usage.input_tokens) * rates.input
    + cacheWrite5m * rates.cacheWrite5m
    + (cacheWrite1h + uncategorizedCacheWrite) * rates.cacheWrite1h
    + number(usage.cache_read_input_tokens) * rates.cacheRead
    + number(usage.output_tokens) * rates.output
  ) / 1000000;
}

function claudeUsageFromMessage(model, usage) {
  return {
    inputTokens: number(usage.input_tokens),
    cacheCreationInputTokens: number(usage.cache_creation_input_tokens),
    cacheReadInputTokens: number(usage.cache_read_input_tokens),
    outputTokens: number(usage.output_tokens),
    totalTokens: number(usage.input_tokens) + number(usage.cache_creation_input_tokens)
      + number(usage.cache_read_input_tokens) + number(usage.output_tokens),
    estimatedCostUsd: estimateClaudeCost(model, usage),
  };
}

function readClaudeDetails(cutoffMs) {
  const files = fs.existsSync(CLAUDE_PROJECTS)
    ? listFiles(CLAUDE_PROJECTS, (filePath) => filePath.endsWith('.jsonl'), cutoffMs)
    : [];

  const seenRequests = new Set();
  const totals = blankUsage();
  const byModel = new Map();
  const byCwd = new Map();

  for (const filePath of files) {
    let text = '';
    try {
      text = fs.readFileSync(filePath, 'utf8');
    } catch (error) {
      continue;
    }

    for (const line of text.split('\n')) {
      const event = parseJsonLine(line);
      if (!event || !event.message || !event.message.usage || !event.requestId) continue;
      const timestamp = Date.parse(event.timestamp || 0);
      if (!timestamp || timestamp < cutoffMs) continue;
      if (seenRequests.has(event.requestId)) continue;
      seenRequests.add(event.requestId);

      const model = event.message.model || event.model || 'unknown';
      const cwd = event.cwd || '(unknown)';
      const usage = claudeUsageFromMessage(model, event.message.usage);

      addUsage(totals, usage);
      totals.requests += 1;
      updateFirstLast(totals, timestamp);

      const modelTotals = byModel.get(model) || blankUsage();
      addUsage(modelTotals, usage);
      modelTotals.requests += 1;
      updateFirstLast(modelTotals, timestamp);
      byModel.set(model, modelTotals);

      const cwdTotals = byCwd.get(cwd) || blankUsage();
      addUsage(cwdTotals, usage);
      cwdTotals.requests += 1;
      updateFirstLast(cwdTotals, timestamp);
      byCwd.set(cwd, cwdTotals);
    }
  }

  return {
    totals,
    byModel: Array.from(byModel.entries())
      .map(([model, usage]) => ({ model, usage }))
      .sort((a, b) => b.usage.estimatedCostUsd - a.usage.estimatedCostUsd),
    byCwd: Array.from(byCwd.entries())
      .map(([cwd, usage]) => ({ cwd, usage }))
      .sort((a, b) => b.usage.estimatedCostUsd - a.usage.estimatedCostUsd),
  };
}

let detailsCache = { fetchedAt: 0, data: null };

function getUsageDetails() {
  const now = Date.now();
  if (detailsCache.data && now - detailsCache.fetchedAt < 8000) {
    return detailsCache.data;
  }

  const cutoffMs = now - Math.max(1, DETAIL_LOOKBACK_HOURS) * 3600000;
  const data = {
    generatedAt: now,
    lookbackHours: DETAIL_LOOKBACK_HOURS,
    alertPercent: ALERT_PERCENT,
    claude: readClaudeDetails(cutoffMs),
    codex: readCodexDetails(cutoffMs),
  };
  detailsCache = { fetchedAt: now, data };
  return data;
}

async function getUsageDetailsWithProviders() {
  const details = getUsageDetails();
  return {
    ...details,
    providers: await getConfiguredProviderBalances(),
  };
}

function providerBalanceOptions(extra = {}) {
  const config = getRuntimeConfig();
  return {
    providers: config.providers,
    configPath: CONFIG_PATH,
    ...extra,
  };
}

async function getConfiguredProviderBalances(extra = {}) {
  return getProviderBalances(providerBalanceOptions(extra));
}

async function testSettingsSource(source) {
  const config = getRuntimeConfig();
  if (source === 'claude') {
    const credentials = readJson(config.sources.claudeCredentialsPath);
    const oauth = credentials && credentials.claudeAiOauth;
    if (!oauth || typeof oauth !== 'object') {
      return { ok: false, source, message: 'Claude credentials file is missing claudeAiOauth' };
    }
    if (typeof oauth.accessToken !== 'string' && typeof oauth.refreshToken !== 'string') {
      return { ok: false, source, message: 'Claude credentials are missing OAuth tokens' };
    }
    return { ok: true, source, message: 'Claude credentials file is readable' };
  }

  if (source === 'codex') {
    let stat = null;
    try {
      stat = fs.statSync(config.sources.codexSessionsDir);
    } catch (error) {
      return { ok: false, source, message: 'Codex sessions directory is not readable' };
    }
    return stat.isDirectory()
      ? { ok: true, source, message: 'Codex sessions directory is readable' }
      : { ok: false, source, message: 'Codex sessions path is not a directory' };
  }

  // Resolve through the same path as the live fetcher so built-in providers
  // pick up hermes/env fallback keys — TEST must reflect what the cards do.
  const provider = configuredProviders(providerBalanceOptions())
    .find((entry) => entry.id === source);
  if (provider) {
    if (!provider.api_key) {
      return { ok: false, source, message: provider.label + ' API key is not configured' };
    }
    const data = await fetchProviderBalances({
      ...providerBalanceOptions({ forceRefresh: true, cacheMs: 0 }),
      providers: [provider],
    });
    const row = (data.providers || []).find((provider) => provider.id === source);
    if (!row) return { ok: false, source, message: provider.label + ' test returned no row' };
    const ok = row.status !== 'missing' && row.status !== 'error';
    return {
      ok,
      source,
      message: ok
        ? provider.label + ' credential accepted: ' + row.primary
        : provider.label + ' test failed: ' + row.secondary,
      provider: row,
    };
  }

  return { ok: false, source, message: 'Unknown settings source' };
}

function getLanAddress() {
  const networks = os.networkInterfaces();
  for (const name of Object.keys(networks)) {
    for (const network of networks[name] || []) {
      if (network.family === 'IPv4' && !network.internal) {
        return network.address;
      }
    }
  }
  return 'localhost';
}

function clampPercent(value) {
  return Math.max(0, Math.min(100, value));
}

function getDisplayMode(requestUrl) {
  try {
    const url = new URL(requestUrl, 'http://localhost');
    const mode = String(url.searchParams.get('mode') || '').toLowerCase();
    if (mode === 'used' || mode === 'remaining') return mode;

    const route = url.pathname.replace(/\/+$/, '').toLowerCase();
    if (route === '/u' || route === '/ku') return 'used';
    if (route === '/k' || route === '/e' || route === '/r' || route === '/kr') return 'remaining';
  } catch (error) {}
  return DISPLAY_MODE;
}

function isKoboPath(requestPath) {
  return [
    '/kobo', '/kobo/',
    '/eink', '/eink/',
    '/k', '/k/',
    '/e', '/e/',
    '/r', '/r/',
    '/u', '/u/',
    '/kr', '/kr/',
    '/ku', '/ku/',
  ].includes(requestPath);
}

function getDisplayedPercent(windowData, mode) {
  if (!windowData || typeof windowData.used !== 'number') return null;
  return mode === 'remaining'
    ? clampPercent(100 - windowData.used)
    : clampPercent(windowData.used);
}

function formatPercent(windowData, mode) {
  const value = getDisplayedPercent(windowData, mode);
  return value === null ? '--' : String(Math.round(value)) + '%';
}

function formatModeLabel(mode) {
  return mode === 'remaining' ? 'remaining' : 'used';
}

function formatAge(timestamp) {
  if (!timestamp) return 'no data';
  const seconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (seconds < 60) return 'updated now';
  if (seconds < 3600) return 'updated ' + Math.floor(seconds / 60) + 'm ago';
  if (seconds < 86400) return 'updated ' + Math.floor(seconds / 3600) + 'h ago';
  return 'updated ' + Math.floor(seconds / 86400) + 'd ago';
}

function formatReset(timestamp) {
  if (!timestamp) return '';
  const seconds = Math.floor((timestamp - Date.now()) / 1000);
  if (seconds <= 0) return 'reset';
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return 'reset ' + days + 'd ' + hours + 'h';
  if (hours > 0) return 'reset ' + hours + 'h ' + minutes + 'm';
  return 'reset ' + Math.max(0, minutes) + 'm';
}

function koboBar(windowData, mode) {
  const value = getDisplayedPercent(windowData, mode);
  const width = value === null ? 0 : Math.max(2, Math.round(value));
  return '<div class="bar"><div class="fill" style="width:' + width + '%"></div></div>';
}

function koboMetric(label, windowData, mode) {
  const alert = windowData && typeof windowData.used === 'number' && windowData.used >= ALERT_PERCENT;
  return '<tr class="' + (alert ? 'alert' : '') + '">'
    + '<th>' + label + '</th>'
    + '<td class="num">' + formatPercent(windowData, mode) + '</td>'
    + '<td class="reset">' + formatReset(windowData && windowData.resetAt) + '</td>'
    + '<td class="mark">' + (alert ? '!' : '') + '</td>'
    + '</tr><tr class="barrow"><td colspan="4">' + koboBar(windowData, mode) + '</td></tr>';
}

function formatCreditsBalance(balance) {
  if (!Number.isFinite(balance)) return '--';
  return balance >= 100 ? String(Math.round(balance)) : String(Math.round(balance * 10) / 10);
}

function codexWindowLabel(windowData, fallback) {
  const minutes = windowData && windowData.windowMinutes;
  if (typeof minutes !== 'number') return fallback;
  if (minutes === 300) return '5 hours';
  if (minutes === 10080) return 'weekly';
  if (minutes < 60) return minutes + ' min';
  if (minutes < 1440) return Math.round(minutes / 60) + ' hours';
  return Math.round(minutes / 1440) + ' days';
}

function koboCreditsMetric(usage) {
  const credits = usage.credits;
  const value = credits && credits.unlimited
    ? 'unlimited'
    : credits && typeof credits.balance === 'number'
      ? formatCreditsBalance(credits.balance)
      : '--';
  const note = typeof usage.resetCredits === 'number' && usage.resetCredits > 0
    ? 'resets ×' + usage.resetCredits
    : '';
  return '<tr>'
    + '<th>credits</th>'
    + '<td class="num">' + value + '</td>'
    + '<td class="reset">' + note + '</td>'
    + '<td class="mark"></td>'
    + '</tr><tr class="barrow"><td colspan="4"><div class="bar"><div class="fill" style="width:0%"></div></div></td></tr>';
}

function koboCard(name, usage, mode, isCodex = false) {
  // Codex quota is weekly-only since 2026-07; the second row shows the short
  // window when upstream still reports one, otherwise the credits balance.
  const rows = isCodex
    ? koboMetric(codexWindowLabel(usage.seven, 'weekly'), usage.seven, mode)
      + (usage.five ? koboMetric(codexWindowLabel(usage.five, '5 hours'), usage.five, mode) : koboCreditsMetric(usage))
    : koboMetric('5 hours', usage.five, mode)
      + koboMetric('weekly', usage.seven, mode);
  return '<section class="card">'
    + '<div class="head">'
    + '<h2>' + name + '</h2>'
    + '<p>' + formatAge(usage.fetchedAt) + '</p>'
    + '</div>'
    + '<table>'
    + '<tbody>'
    + rows
    + '</tbody>'
    + '</table>'
    + '</section>';
}

async function koboPageHtml(requestUrl) {
  const mode = getDisplayMode(requestUrl);
  const claude = await getClaudeUsage();
  const codex = await getCodexUsage();
  const generatedAt = new Date().toLocaleString('en-US', { hour12: false });

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="refresh" content="${Math.max(15, Math.round(KOBO_REFRESH_SECONDS))}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AI Usage - KOBO</title>
<style>
html, body {
  margin: 0;
  padding: 0;
  background: #fff;
  color: #000;
  font-family: Georgia, "Times New Roman", serif;
}
body {
  padding: 18px 16px;
}
.top {
  border-bottom: 3px solid #000;
  margin-bottom: 18px;
  padding-bottom: 10px;
}
h1 {
  font-size: 28px;
  line-height: 1;
  margin: 0 0 8px 0;
  letter-spacing: 0;
}
.sub {
  font-size: 14px;
  line-height: 1.3;
  margin: 0;
}
.card {
  border: 2px solid #000;
  margin: 0 0 18px 0;
  padding: 12px 10px 8px 10px;
  page-break-inside: avoid;
}
.head {
  border-bottom: 1px solid #000;
  margin-bottom: 8px;
  padding-bottom: 6px;
}
h2 {
  font-size: 28px;
  line-height: 1;
  margin: 0 0 5px 0;
  text-transform: uppercase;
}
p {
  margin: 0;
}
.head p {
  font-size: 13px;
}
table {
  width: 100%;
  border-collapse: collapse;
}
th, td {
  padding: 4px 0;
  vertical-align: baseline;
}
th {
  width: 36%;
  font-size: 17px;
  text-align: left;
  text-transform: uppercase;
}
.num {
  width: 30%;
  font-size: 36px;
  font-weight: bold;
  text-align: right;
}
.reset {
  width: 28%;
  font-size: 13px;
  text-align: right;
}
.mark {
  width: 6%;
  font-size: 30px;
  font-weight: bold;
  text-align: right;
}
.barrow td {
  padding: 0 0 12px 0;
}
.bar {
  width: 100%;
  height: 14px;
  border: 1px solid #000;
  background: #fff;
}
.fill {
  height: 14px;
  background: #000;
}
.alert .num,
.alert .mark {
  color: #000;
}
.footer {
  border-top: 1px solid #000;
  padding-top: 8px;
  font-size: 12px;
  line-height: 1.25;
}
@media (min-width: 760px) {
  body {
    padding: 24px;
  }
  .wrap {
    width: 720px;
    margin: 0 auto;
  }
}
</style>
</head>
<body>
<div class="wrap">
  <div class="top">
    <h1>AI Usage</h1>
    <p class="sub">KOBO / e-ink mode - showing ${formatModeLabel(mode)} - refresh ${Math.max(15, Math.round(KOBO_REFRESH_SECONDS))}s</p>
  </div>
  ${koboCard('Claude', claude, mode)}
  ${koboCard('Codex', codex, mode, true)}
  <div class="footer">
    <p>Generated ${generatedAt}. Short URLs: <strong>/k</strong> for remaining, <strong>/u</strong> for used.</p>
    <p>Long URLs also work: <strong>/kobo?mode=remaining</strong> and <strong>/kobo?mode=used</strong>.</p>
    <p>Marked <strong>!</strong> means used percentage is at or above ${Math.round(ALERT_PERCENT)}%.</p>
  </div>
</div>
</body>
</html>`;
}

const PUBLIC_DIR = path.join(__dirname, 'public');
const STATIC_CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
};

function readPublicFile(relativePath) {
  const resolved = path.resolve(PUBLIC_DIR, relativePath);
  if (!resolved.startsWith(PUBLIC_DIR + path.sep)) return null;
  try {
    return fs.readFileSync(resolved, 'utf8');
  } catch (error) {
    return null;
  }
}

function sendHtmlShell(response, name, injections) {
  let html = readPublicFile(name);
  if (html === null) throw new Error('missing public/' + name);
  for (const [marker, value] of Object.entries(injections || {})) {
    html = html.replace(marker, value);
  }
  response.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  response.end(html);
}

// JSON destined for an inline <script>: escape "<" so a "</script>" inside
// the data can never terminate the tag early.
function bootStateScript(state) {
  return '<script>window.__BOOT__ = ' + JSON.stringify(state).replace(/</g, '\\u003c') + ';</script>';
}

const server = http.createServer(async (request, response) => {
  try {
    const requestPath = request.url ? request.url.split('?')[0] : '/';

    if (isKoboPath(requestPath)) {
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      response.end(await koboPageHtml(request.url));
      return;
    }

    if (request.url === '/api/usage') {
      response.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      response.end(JSON.stringify({
        displayMode: DISPLAY_MODE,
        claude: await getClaudeUsage(),
        codex: await getCodexUsage(),
      }));
      return;
    }

    if (requestPath === '/api/providers') {
      response.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      response.end(JSON.stringify(await getConfiguredProviderBalances()));
      return;
    }

    if (requestPath === '/api/details') {
      response.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      response.end(JSON.stringify(await getUsageDetailsWithProviders()));
      return;
    }

    if (requestPath === '/api/settings' && request.method === 'GET') {
      response.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      response.end(JSON.stringify(settingsPayload()));
      return;
    }

    if (requestPath === '/api/settings' && request.method === 'POST') {
      const body = await readRequestJson(request);
      mergeSettingsConfig(body);
      claudeApiCache = { attemptedAt: 0, data: null, error: '', failures: 0 };
      codexCache = { fetchedAt: 0, data: null };
      detailsCache = { fetchedAt: 0, data: null };
      clearProviderCache();
      response.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      response.end(JSON.stringify(settingsPayload()));
      return;
    }

    if (requestPath === '/api/settings/test') {
      const url = new URL(request.url || '/', 'http://localhost');
      const result = await testSettingsSource(String(url.searchParams.get('source') || '').toLowerCase());
      response.writeHead(result.ok ? 200 : 400, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      response.end(JSON.stringify(result));
      return;
    }

    if (requestPath === '/details' || requestPath === '/details/') {
      sendHtmlShell(response, 'details.html');
      return;
    }

    if (requestPath === '/settings' || requestPath === '/settings/') {
      sendHtmlShell(response, 'settings.html');
      return;
    }

    if (requestPath.startsWith('/assets/')) {
      const type = STATIC_CONTENT_TYPES[path.extname(requestPath)];
      const body = type ? readPublicFile(requestPath.slice(1)) : null;
      if (body === null) {
        response.writeHead(404, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        response.end(JSON.stringify({ error: 'Not found' }));
        return;
      }
      response.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
      response.end(body);
      return;
    }

    let bootState = null;
    try {
      bootState = {
        initialUsage: { displayMode: DISPLAY_MODE, claude: await getClaudeUsage(), codex: await getCodexUsage() },
        displayMode: DISPLAY_MODE,
        alertPercent: ALERT_PERCENT,
      };
    } catch (error) { /* client falls back to fetching /api/usage */ }
    sendHtmlShell(response, 'index.html', {
      '<!--BOOT_STATE-->': bootState ? bootStateScript(bootState) : '',
    });
  } catch (error) {
    response.writeHead(500, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    response.end(JSON.stringify({ error: 'Dashboard request failed' }));
  }
});

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    const visibleHost = HOST === '0.0.0.0' ? getLanAddress() : HOST;
    console.log('Claude / Codex usage dashboard');
    console.log('Local:  http://localhost:' + PORT);
    console.log('Device: http://' + visibleHost + ':' + PORT);
    console.log('Details: http://' + visibleHost + ':' + PORT + '/details');
    console.log('KOBO:   http://' + visibleHost + ':' + PORT + '/k');
  });
}

module.exports = {
  server,
  __test: {
    getClaudeUsage,
    readClaudeUsage,
    readCodexUsage,
    getCodexUsage,
    refreshClaudeAccessToken,
    refreshClaudeOAuthWithReread,
    fetchCodexRateLimitsFromAppServer,
    parseAppServerRateLimits,
    classifyCodexWindows,
    normalizeCodexCredits,
    annotateUsageSnapshot,
    maskUrlCredentials,
    mergeMaskedUrl,
  },
};
