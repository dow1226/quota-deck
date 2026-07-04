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
const CODEX_SESSIONS = process.env.CODEX_SESSIONS_DIR
  || path.join(os.homedir(), '.codex', 'sessions');
const CODEX_USAGE_STALE_MS = envNumber('CODEX_USAGE_STALE_MS', 5 * 60000);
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
    fetchedAt,
    updatedAt: fetchedAt,
    source,
    stale: Boolean(staleReason),
    staleReason,
    five: snapshot ? snapshot.five : null,
    seven: snapshot ? snapshot.seven : null,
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

  return annotateUsageSnapshot({
    fetchedAt: data.fetchedAt || null,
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
      return { data: null, error: 'usage API failed HTTP ' + response.status };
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
let claudeLastGoodApi = { data: null, fetchedAt: 0 };
const CLAUDE_LAST_GOOD_MAX_MS = envNumber('CLAUDE_LAST_GOOD_MAX_MS', 60 * 60000);

function claudeBackoffMs(failures) {
  if (failures <= 0) return CLAUDE_API_CACHE_MS;
  return Math.min(CLAUDE_API_CACHE_MS * (3 ** failures), 15 * 60000);
}

async function getClaudeUsage() {
  const now = Date.now();
  if (now - claudeApiCache.attemptedAt >= claudeBackoffMs(claudeApiCache.failures)) {
    const result = await fetchClaudeUsageFromApi();
    const failures = result.data ? 0 : claudeApiCache.failures + 1;
    claudeApiCache = { attemptedAt: now, data: result.data, error: result.error || '', failures };
    if (result.data) claudeLastGoodApi = { data: result.data, fetchedAt: now };
  }
  if (claudeApiCache.data) return claudeApiCache.data;

  // API currently unavailable: prefer the last good API snapshot while it is
  // recent enough, annotated honestly with its age and the current error.
  if (claudeLastGoodApi.data && now - claudeLastGoodApi.fetchedAt <= CLAUDE_LAST_GOOD_MAX_MS) {
    return annotateUsageSnapshot(
      { ...claudeLastGoodApi.data, source: 'oauth-api-last-good' },
      'oauth-api-last-good',
      CLAUDE_USAGE_STALE_MS,
      now,
      claudeApiCache.error || 'live OAuth unavailable',
    );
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

  const snapshot = annotateUsageSnapshot({
    fetchedAt: newest.timestamp,
    five: normalizeCodexWindow(newest.rateLimits.primary),
    seven: normalizeCodexWindow(newest.rateLimits.secondary),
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
  };
}

function parseAppServerRateLimits(result, nowMs = Date.now()) {
  const rateLimits = result && result.rateLimits;
  const five = normalizeAppServerWindow(rateLimits && rateLimits.primary);
  const seven = normalizeAppServerWindow(rateLimits && rateLimits.secondary);
  if (!five && !seven) return null;
  return { fetchedAt: nowMs, five, seven };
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
      return annotateUsageSnapshot(
        { ...codexAppServerLastGood.data },
        'codex-app-server-last-good',
        CODEX_USAGE_STALE_MS,
        now,
        codexAppServerCache.error || 'app-server unavailable',
      );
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

function koboCard(name, usage, mode) {
  return '<section class="card">'
    + '<div class="head">'
    + '<h2>' + name + '</h2>'
    + '<p>' + formatAge(usage.fetchedAt) + '</p>'
    + '</div>'
    + '<table>'
    + '<tbody>'
    + koboMetric('5 hours', usage.five, mode)
    + koboMetric('weekly', usage.seven, mode)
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
  ${koboCard('Codex', codex, mode)}
  <div class="footer">
    <p>Generated ${generatedAt}. Short URLs: <strong>/k</strong> for remaining, <strong>/u</strong> for used.</p>
    <p>Long URLs also work: <strong>/kobo?mode=remaining</strong> and <strong>/kobo?mode=used</strong>.</p>
    <p>Marked <strong>!</strong> means used percentage is at or above ${Math.round(ALERT_PERCENT)}%.</p>
  </div>
</div>
</body>
</html>`;
}

function themeBootScript() {
  return `<script>
(function () {
  const KEY = 'usage-dashboard-theme';
  const PRESETS = {
    cyberpunk: { name: 'Cyberpunk', accentPrimary: '#57E7FF', accentSecondary: '#FF4FD8', bgBase: '#080B12', panelBase: '#0D1220', panelAlt: '#11182A' },
    aurora: { name: 'Aurora', accentPrimary: '#7CFFCB', accentSecondary: '#D47BFF', bgBase: '#07100F', panelBase: '#10201E', panelAlt: '#172A28' },
    graphite: { name: 'Graphite', accentPrimary: '#D9E6FF', accentSecondary: '#FFB8D9', bgBase: '#08090D', panelBase: '#151821', panelAlt: '#202431' },
    volt: { name: 'Volt', accentPrimary: '#B7FF5A', accentSecondary: '#56D6FF', bgBase: '#090D11', panelBase: '#121B20', panelAlt: '#1A262C' }
  };

  function hexToRgb(hex) {
    const clean = String(hex || '').replace('#', '');
    if (!/^[0-9a-f]{6}$/i.test(clean)) return [87, 231, 255];
    return [
      parseInt(clean.slice(0, 2), 16),
      parseInt(clean.slice(2, 4), 16),
      parseInt(clean.slice(4, 6), 16)
    ];
  }

  function rgba(hex, alpha) {
    const rgb = hexToRgb(hex);
    return 'rgba(' + rgb[0] + ', ' + rgb[1] + ', ' + rgb[2] + ', ' + alpha + ')';
  }

  function normalizeTheme(value) {
    const stored = value && typeof value === 'object' ? value : {};
    const presetName = PRESETS[stored.preset] ? stored.preset : 'cyberpunk';
    const base = PRESETS[presetName];
    const custom = stored.custom && typeof stored.custom === 'object' ? stored.custom : {};
    return {
      preset: presetName,
      custom: {
        accentPrimary: custom.accentPrimary || base.accentPrimary,
        accentSecondary: custom.accentSecondary || base.accentSecondary,
        bgBase: custom.bgBase || base.bgBase,
        panelBase: custom.panelBase || base.panelBase,
        panelAlt: custom.panelAlt || base.panelAlt
      }
    };
  }

  function readTheme() {
    try {
      return normalizeTheme(JSON.parse(localStorage.getItem(KEY) || 'null'));
    } catch (error) {
      return normalizeTheme(null);
    }
  }

  function writeTheme(theme) {
    const normalized = normalizeTheme(theme);
    localStorage.setItem(KEY, JSON.stringify(normalized));
    applyTheme(normalized);
    return normalized;
  }

  function applyTheme(theme) {
    const normalized = normalizeTheme(theme);
    const c = normalized.custom;
    const root = document.documentElement;
    root.style.setProperty('--accent-primary', c.accentPrimary);
    root.style.setProperty('--accent-secondary', c.accentSecondary);
    root.style.setProperty('--bg-base', c.bgBase);
    root.style.setProperty('--panel-base', c.panelBase);
    root.style.setProperty('--panel-alt', c.panelAlt);
    root.style.setProperty('--bg', c.bgBase);
    root.style.setProperty('--panel', c.panelBase);
    root.style.setProperty('--panel-2', c.panelAlt);
    root.style.setProperty('--cyan', c.accentPrimary);
    root.style.setProperty('--magenta', c.accentSecondary);
    root.style.setProperty('--claude', c.accentPrimary);
    root.style.setProperty('--codex', c.accentSecondary);
    root.style.setProperty('--line', rgba(c.accentPrimary, 0.28));
  }

  window.DashboardTheme = { KEY, PRESETS, readTheme, writeTheme, applyTheme, normalizeTheme };
  applyTheme(readTheme());
}());
</script>`;
}

function pageHtml(initialUsage = null) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover,user-scalable=no">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="theme-color" content="#080B12">
<title>Claude / Codex Usage Dashboard</title>
<style>
:root {
  --bg: #080B12;
  --panel: #0D1220;
  --panel-2: #11182A;
  --text: #E8FBFF;
  --muted: #7D92A8;
  --faint: #4D6076;
  --track: #152035;
  --line: rgba(87, 231, 255, 0.28);
  --cyan: #57E7FF;
  --magenta: #FF4FD8;
  --green: #61FFA8;
  --alert: #FF5B78;
  --claude: #57E7FF;
  --codex: #FF4FD8;
}
* {
  box-sizing: border-box;
  margin: 0;
  -webkit-tap-highlight-color: transparent;
  user-select: none;
}
html,
body {
  width: 100%;
  min-height: 100%;
  background: var(--bg);
  color: var(--text);
  font-family: "Segoe UI", system-ui, -apple-system, "Noto Sans TC", "PingFang TC", sans-serif;
}
body {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: clamp(14px, 2.2vh, 24px);
  padding: 4.2vh calc(env(safe-area-inset-right) + 4vw) calc(env(safe-area-inset-bottom) + 2.6vh) calc(env(safe-area-inset-left) + 4vw);
  overflow: auto;
  background:
    linear-gradient(rgba(87, 231, 255, 0.045) 1px, transparent 1px),
    linear-gradient(90deg, rgba(255, 79, 216, 0.04) 1px, transparent 1px),
    radial-gradient(circle at 18% 12%, rgba(87, 231, 255, 0.18), transparent 26%),
    radial-gradient(circle at 88% 18%, rgba(255, 79, 216, 0.13), transparent 24%),
    var(--bg);
  background-size: 42px 42px, 42px 42px, auto, auto, auto;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", "Noto Sans Mono CJK TC", monospace;
}
body::after {
  content: "";
  position: fixed;
  inset: 0;
  pointer-events: none;
  background: repeating-linear-gradient(0deg, rgba(255,255,255,0.025), rgba(255,255,255,0.025) 1px, transparent 1px, transparent 4px);
  mix-blend-mode: screen;
  opacity: 0.45;
}
.cards {
  min-height: 0;
  flex: 1;
  display: flex;
  gap: clamp(14px, 3vw, 34px);
}
.card {
  position: relative;
  min-width: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
  background: linear-gradient(180deg, rgba(17, 24, 42, 0.96), rgba(9, 13, 24, 0.98));
  border: 1px solid var(--line);
  border-radius: 8px;
  box-shadow: 0 0 30px rgba(87, 231, 255, 0.10), inset 0 0 30px rgba(87, 231, 255, 0.035);
  padding: clamp(20px, 3.6vmin, 42px) clamp(20px, 4.6vmin, 52px);
  overflow: hidden;
}
.card::before {
  content: "";
  position: absolute;
  inset: 0;
  border-top: 2px solid rgba(87, 231, 255, 0.45);
  pointer-events: none;
}
.card.stale {
  border-color: rgba(255, 91, 120, 0.78);
  box-shadow: 0 0 34px rgba(255, 91, 120, 0.22), inset 0 0 36px rgba(255, 91, 120, 0.06);
}
.head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  min-height: 74px;
}
.brand {
  font-size: clamp(28px, 5.2vmin, 64px);
  font-weight: 800;
  line-height: 1;
  letter-spacing: 0;
  white-space: nowrap;
  text-transform: uppercase;
  text-shadow: 0 0 18px currentColor;
}
.brand.claude { color: var(--claude); }
.brand.codex { color: var(--codex); }
.freshness {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 6px;
  max-width: 52%;
}
.age,
.source {
  color: var(--faint);
  font-size: clamp(12px, 1.8vmin, 18px);
  font-weight: 700;
  line-height: 1.2;
  text-transform: uppercase;
}
.age { white-space: nowrap; }
.source {
  color: var(--muted);
  overflow-wrap: anywhere;
  text-align: right;
}
.freshness.stale .age,
.freshness.stale .source {
  color: var(--alert);
  text-shadow: 0 0 12px rgba(255, 91, 120, 0.72);
}
.mode {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  align-self: flex-start;
  min-height: 28px;
  padding: 5px 11px;
  margin-top: 14px;
  border: 1px solid rgba(87, 231, 255, 0.34);
  border-radius: 6px;
  color: var(--cyan);
  font-size: clamp(12px, 1.7vmin, 17px);
  font-weight: 800;
  line-height: 1;
  white-space: nowrap;
  text-transform: uppercase;
  box-shadow: inset 0 0 14px rgba(87, 231, 255, 0.07);
}
.metrics {
  flex: 1;
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: clamp(22px, 4.2vh, 46px);
}
.label {
  color: var(--muted);
  font-size: clamp(18px, 3.4vmin, 38px);
  font-weight: 800;
  line-height: 1.1;
  letter-spacing: 0;
  text-transform: uppercase;
}
.numrow {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 18px;
  margin-top: 0.8vh;
}
.big {
  font-size: clamp(58px, 13vmin, 140px);
  font-weight: 800;
  line-height: 0.9;
  letter-spacing: 0;
  white-space: nowrap;
  text-shadow: 0 0 18px currentColor;
}
.big .percent {
  font-size: 0.42em;
  font-weight: 600;
  margin-left: 0.16em;
}
.reset {
  color: var(--faint);
  font-size: clamp(13px, 2.2vmin, 24px);
  font-weight: 700;
  line-height: 1.2;
  padding-bottom: 1.5vh;
  text-align: right;
  white-space: nowrap;
  text-transform: uppercase;
}
.bar {
  height: clamp(10px, 1.7vmin, 18px);
  background: var(--track);
  border: 1px solid rgba(87, 231, 255, 0.18);
  border-radius: 6px;
  overflow: hidden;
  margin-top: 1.6vh;
  box-shadow: inset 0 0 16px rgba(0, 0, 0, 0.55);
}
.bar > i {
  display: block;
  width: 0;
  height: 100%;
  border-radius: 5px;
  transition: width 0.7s ease, background 0.7s ease, box-shadow 0.7s ease;
  box-shadow: 0 0 16px currentColor, 0 0 28px currentColor;
}
.providers {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.provider-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 14px;
  color: var(--muted);
  font-size: clamp(12px, 1.7vmin, 17px);
  font-weight: 800;
  line-height: 1.35;
  text-transform: uppercase;
}
.provider-title {
  color: var(--cyan);
  font-weight: 800;
  text-shadow: 0 0 12px rgba(87, 231, 255, 0.65);
}
.provider-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 12px;
}
.provider-card {
  min-height: 96px;
  border: 1px solid rgba(255, 79, 216, 0.25);
  border-radius: 8px;
  background: rgba(13, 18, 32, 0.86);
  box-shadow: inset 0 0 20px rgba(255, 79, 216, 0.045);
  padding: 14px;
}
.provider-card.warning,
.provider-card.error,
.provider-card.missing {
  border-color: rgba(255, 91, 120, 0.62);
}
.provider-name {
  color: var(--muted);
  font-size: 12px;
  font-weight: 800;
  text-transform: uppercase;
}
.provider-primary {
  margin-top: 8px;
  color: var(--green);
  font-size: clamp(18px, 3vmin, 30px);
  font-weight: 800;
  line-height: 1.05;
  overflow-wrap: anywhere;
  text-shadow: 0 0 14px rgba(97, 255, 168, 0.45);
}
.provider-card.warning .provider-primary,
.provider-card.error .provider-primary,
.provider-card.missing .provider-primary {
  color: var(--alert);
  text-shadow: 0 0 14px rgba(255, 91, 120, 0.5);
}
.provider-secondary {
  margin-top: 8px;
  color: var(--faint);
  font-size: 12px;
  font-weight: 700;
  line-height: 1.35;
  overflow-wrap: anywhere;
}
.provider-links {
  display: inline-flex;
  gap: 12px;
  white-space: nowrap;
}
.provider-links a {
  display: inline-flex;
  align-items: center;
  min-height: 26px;
  border: 1px solid rgba(255, 79, 216, 0.28);
  border-radius: 6px;
  background: rgba(13, 18, 32, 0.62);
  padding: 4px 8px;
  color: var(--magenta);
  font-size: 12px;
  text-decoration: none;
  font-weight: 800;
  text-shadow: 0 0 10px rgba(255, 79, 216, 0.55);
}
.provider-links a:hover {
  text-decoration: underline;
}
@media (max-width: 720px) {
  body {
    min-height: 100%;
    padding: calc(env(safe-area-inset-top) + 16px) calc(env(safe-area-inset-right) + 14px) calc(env(safe-area-inset-bottom) + 16px) calc(env(safe-area-inset-left) + 14px);
  }
  .cards {
    flex-direction: column;
  }
  .card {
    min-height: 338px;
  }
  .head {
    align-items: flex-start;
    flex-direction: column;
    min-height: 0;
  }
  .freshness {
    align-items: flex-start;
    max-width: 100%;
  }
  .source { text-align: left; }
  .provider-head {
    align-items: flex-start;
    flex-direction: column;
  }
  .numrow {
    align-items: flex-start;
    flex-direction: column;
    gap: 8px;
  }
  .reset {
    padding-bottom: 0;
    text-align: left;
  }
}
</style>
${themeBootScript()}
</head>
<body>
<main class="cards">
  <section class="card" aria-label="Claude usage">
    <div class="head">
      <div class="brand claude">Claude</div>
      <div class="freshness" id="fresh_claude">
        <div class="age" id="age_claude">No data</div>
        <div class="source" id="source_claude">Standby</div>
      </div>
    </div>
    <div class="mode">${DISPLAY_MODE === 'remaining' ? 'Remaining' : 'Used'}</div>
    <div class="metrics">
      <div class="metric">
        <div class="label">5 hours</div>
        <div class="numrow">
          <div class="big"><span id="num_claude_five">--</span><span class="percent" id="pct_claude_five"></span></div>
          <div class="reset" id="reset_claude_five"></div>
        </div>
        <div class="bar"><i id="bar_claude_five"></i></div>
      </div>
      <div class="metric">
        <div class="label">Weekly</div>
        <div class="numrow">
          <div class="big"><span id="num_claude_seven">--</span><span class="percent" id="pct_claude_seven"></span></div>
          <div class="reset" id="reset_claude_seven"></div>
        </div>
        <div class="bar"><i id="bar_claude_seven"></i></div>
      </div>
    </div>
  </section>
  <section class="card" aria-label="Codex usage">
    <div class="head">
      <div class="brand codex">Codex</div>
      <div class="freshness" id="fresh_codex">
        <div class="age" id="age_codex">No data</div>
        <div class="source" id="source_codex">Standby</div>
      </div>
    </div>
    <div class="mode">${DISPLAY_MODE === 'remaining' ? 'Remaining' : 'Used'}</div>
    <div class="metrics">
      <div class="metric">
        <div class="label">5 hours</div>
        <div class="numrow">
          <div class="big"><span id="num_codex_five">--</span><span class="percent" id="pct_codex_five"></span></div>
          <div class="reset" id="reset_codex_five"></div>
        </div>
        <div class="bar"><i id="bar_codex_five"></i></div>
      </div>
      <div class="metric">
        <div class="label">Weekly</div>
        <div class="numrow">
          <div class="big"><span id="num_codex_seven">--</span><span class="percent" id="pct_codex_seven"></span></div>
          <div class="reset" id="reset_codex_seven"></div>
        </div>
        <div class="bar"><i id="bar_codex_seven"></i></div>
      </div>
    </div>
  </section>
</main>
<footer class="providers" aria-label="Provider balances">
  <div class="provider-head">
    <div><span class="provider-title">其他訂閱額度剩餘</span> <span id="provider_summary">Loading provider balances...</span></div>
  <nav class="provider-links" aria-label="Dashboard links">
    <a href="/settings">&#9881; SETTINGS</a>
    <a href="/details">DETAILS</a>
  </nav>
  </div>
  <div class="provider-grid" id="provider_cards"></div>
</footer>
<script>
const COLORS = {
  claude: '#57E7FF',
  codex: '#FF4FD8',
  alert: '#FF5B78',
  faint: '#4D6076',
};
const ALERT_PERCENT = ${JSON.stringify(ALERT_PERCENT)};
const DISPLAY_MODE = ${JSON.stringify(DISPLAY_MODE)};
const $ = (id) => document.getElementById(id);

function esc(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[ch]));
}

function resetText(timestamp) {
  if (!timestamp) return '';
  const seconds = Math.floor((timestamp - Date.now()) / 1000);
  if (seconds <= 0) return 'Reset';
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return 'Reset in ' + days + 'd ' + hours + 'h';
  if (hours > 0) return 'Reset in ' + hours + 'h ' + minutes + 'm';
  return 'Reset in ' + Math.max(0, minutes) + 'm';
}

function ageText(timestamp) {
  if (!timestamp) return 'No data';
  const seconds = Math.floor((Date.now() - timestamp) / 1000);
  if (seconds < 60) return 'Updated now';
  if (seconds < 3600) return 'Updated ' + Math.floor(seconds / 60) + 'm ago';
  if (seconds < 86400) return 'Updated ' + Math.floor(seconds / 3600) + 'h ago';
  return 'Updated ' + Math.floor(seconds / 86400) + 'd ago';
}

function sourceText(usage) {
  const source = usage && usage.source ? String(usage.source) : 'unknown source';
  if (usage && usage.stale) return 'STALE · ' + source;
  return 'LIVE · ' + source;
}

function providerSummaryText(data) {
  if (data && data.summary) return data.summary;
  const rows = data && data.providers;
  if (!rows || rows.length === 0) return 'Provider balances unavailable';
  return rows.map((row) => (row.name || row.id || 'Provider') + ' ' + (row.primary || '--')).join(' · ');
}

function providerCardsHtml(data) {
  const rows = data && data.providers;
  if (!rows || rows.length === 0) {
    return '<section class="provider-card missing"><div class="provider-name">Providers</div><div class="provider-primary">Unavailable</div><div class="provider-secondary">No provider balance rows returned.</div></section>';
  }
  return rows.map((row) => {
    const status = String(row.status || 'missing').toLowerCase().replace(/[^a-z0-9_-]/g, '');
    return '<section class="provider-card ' + esc(status) + '">'
      + '<div class="provider-name">' + esc(row.name || row.id || 'Provider') + ' · ' + esc(row.status || 'missing') + '</div>'
      + '<div class="provider-primary">' + esc(row.primary || '--') + '</div>'
      + '<div class="provider-secondary">' + esc(row.secondary || ageText(row.updatedAt)) + '</div>'
      + '</section>';
  }).join('');
}

function setFreshness(provider, usage) {
  const card = document.querySelector('[aria-label="' + (provider === 'claude' ? 'Claude usage' : 'Codex usage') + '"]');
  const fresh = $('fresh_' + provider);
  const age = $('age_' + provider);
  const source = $('source_' + provider);
  const updatedAt = usage && (usage.updatedAt || usage.fetchedAt);
  const stale = Boolean(usage && usage.stale);
  if (card) card.classList.toggle('stale', stale);
  if (fresh) fresh.classList.toggle('stale', stale);
  age.textContent = (stale ? 'STALE · ' : '') + ageText(updatedAt);
  source.textContent = stale && usage && usage.staleReason
    ? sourceText(usage) + ' · ' + usage.staleReason
    : sourceText(usage);
}

function setMetric(prefix, data, baseColor) {
  const number = $('num_' + prefix);
  const percent = $('pct_' + prefix);
  const bar = $('bar_' + prefix);
  const reset = $('reset_' + prefix);

  if (!data || typeof data.used !== 'number') {
    number.textContent = '--';
    number.style.color = COLORS.faint;
    percent.textContent = '';
    bar.style.width = '0';
    reset.textContent = '';
    return;
  }

  const displayValue = DISPLAY_MODE === 'remaining'
    ? Math.max(0, 100 - data.used)
    : data.used;
  const color = data.used >= ALERT_PERCENT ? COLORS.alert : baseColor;
  number.textContent = String(Math.round(displayValue));
  number.style.color = color;
  percent.textContent = '%';
  percent.style.color = color;
  bar.style.width = Math.max(2, Math.min(100, displayValue)) + '%';
  bar.style.background = color;
  reset.textContent = resetText(data.resetAt);
}

const INITIAL_USAGE = ${initialUsage ? JSON.stringify(initialUsage) : 'null'};

function applyUsage(usage) {
  const claude = usage.claude || {};
  const codex = usage.codex || {};
  setMetric('claude_five', claude.five, COLORS.claude);
  setMetric('claude_seven', claude.seven, COLORS.claude);
  setMetric('codex_five', codex.five, COLORS.codex);
  setMetric('codex_seven', codex.seven, COLORS.codex);
  setFreshness('claude', claude);
  setFreshness('codex', codex);
}

async function refreshUsage() {
  try {
    const response = await fetch('/api/usage', { cache: 'no-store' });
    const usage = await response.json();
    applyUsage(usage);
  } catch (error) {
    $('age_claude').textContent = 'Offline';
    $('age_codex').textContent = 'Offline';
    $('source_claude').textContent = 'Network unavailable';
    $('source_codex').textContent = 'Network unavailable';
  }
}

async function refreshProviders() {
  try {
    const response = await fetch('/api/providers', { cache: 'no-store' });
    const data = await response.json();
    $('provider_summary').textContent = providerSummaryText(data);
    $('provider_cards').innerHTML = providerCardsHtml(data);
  } catch (error) {
    $('provider_summary').textContent = 'Provider balances offline';
    $('provider_cards').innerHTML = '<section class="provider-card error"><div class="provider-name">Providers</div><div class="provider-primary">Offline</div><div class="provider-secondary">Could not load /api/providers.</div></section>';
  }
}

let wakeLock = null;
async function requestWakeLock() {
  try {
    if (navigator.wakeLock) wakeLock = await navigator.wakeLock.request('screen');
  } catch (error) {}
}

if (INITIAL_USAGE) { applyUsage(INITIAL_USAGE); } else { refreshUsage(); }
refreshProviders();
setInterval(refreshUsage, 2000);
setInterval(refreshProviders, 60000);
requestWakeLock();

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    refreshUsage();
    refreshProviders();
    requestWakeLock();
  }
});

document.body.addEventListener('click', () => {
  refreshUsage();
  refreshProviders();
  requestWakeLock();
  const page = document.documentElement;
  if (page.requestFullscreen && !document.fullscreenElement) {
    try {
      page.requestFullscreen();
    } catch (error) {}
  }
});
</script>
</body>
</html>`;
}

function detailsPageHtml() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>AI Usage Details</title>
<style>
:root {
  --bg: #080B12;
  --panel: #0D1220;
  --text: #E8FBFF;
  --muted: #7D92A8;
  --line: rgba(87, 231, 255, 0.22);
  --claude: #57E7FF;
  --codex: #FF4FD8;
  --ok: #61FFA8;
  --warn: #FF5B78;
  --bad: #FF5B78;
}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  min-height: 100%;
  color: var(--text);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", "Noto Sans Mono CJK TC", monospace;
}
body {
  padding: 24px;
  background:
    linear-gradient(rgba(87, 231, 255, 0.04) 1px, transparent 1px),
    linear-gradient(90deg, rgba(255, 79, 216, 0.035) 1px, transparent 1px),
    radial-gradient(circle at 10% 8%, rgba(87, 231, 255, 0.16), transparent 26%),
    radial-gradient(circle at 92% 16%, rgba(255, 79, 216, 0.12), transparent 25%),
    var(--bg);
  background-size: 42px 42px, 42px 42px, auto, auto, auto;
}
main {
  max-width: 1480px;
  margin: 0 auto;
}
.topbar {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 16px;
}
h1 {
  margin: 0;
  font-size: 28px;
  line-height: 1.15;
  letter-spacing: 0;
  color: var(--claude);
  text-transform: uppercase;
  text-shadow: 0 0 16px rgba(87, 231, 255, 0.7);
}
.stamp {
  color: var(--muted);
  font-size: 14px;
  white-space: nowrap;
}
.topnav {
  display: inline-flex;
  gap: 10px;
  align-items: center;
  color: var(--muted);
  font-size: 12px;
  font-weight: 800;
  text-transform: uppercase;
}
.topnav a {
  border: 1px solid rgba(255, 79, 216, 0.28);
  border-radius: 6px;
  background: rgba(13, 18, 32, 0.62);
  color: var(--codex);
  padding: 5px 8px;
  text-decoration: none;
  text-shadow: 0 0 10px rgba(255, 79, 216, 0.45);
}
.grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 12px;
  margin-bottom: 14px;
}
.panel {
  background: linear-gradient(180deg, rgba(17, 24, 42, 0.96), rgba(9, 13, 24, 0.98));
  border: 1px solid var(--line);
  border-radius: 8px;
  padding: 14px;
  box-shadow: 0 0 22px rgba(87, 231, 255, 0.08), inset 0 0 22px rgba(87, 231, 255, 0.035);
}
.metric-title {
  color: var(--muted);
  font-size: 13px;
  font-weight: 700;
  text-transform: uppercase;
}
.metric-value {
  margin-top: 8px;
  font-size: 28px;
  font-weight: 800;
  line-height: 1;
  color: var(--claude);
  text-shadow: 0 0 12px rgba(87, 231, 255, 0.45);
}
.metric-sub {
  margin-top: 6px;
  color: var(--muted);
  font-size: 13px;
  line-height: 1.35;
}
.section {
  margin-top: 14px;
}
.section h2 {
  margin: 0 0 10px 0;
  font-size: 18px;
  line-height: 1.2;
  letter-spacing: 0;
  color: var(--codex);
  text-transform: uppercase;
  text-shadow: 0 0 12px rgba(255, 79, 216, 0.45);
}
table {
  width: 100%;
  border-collapse: collapse;
  table-layout: fixed;
  font-size: 13px;
}
th, td {
  border-top: 1px solid var(--line);
  padding: 8px 7px;
  text-align: right;
  vertical-align: top;
}
th {
  color: var(--muted);
  font-size: 11px;
  text-transform: uppercase;
  white-space: nowrap;
}
td:first-child,
th:first-child {
  text-align: left;
}
.wide {
  width: 28%;
}
.path {
  overflow-wrap: anywhere;
  color: var(--muted);
}
.source-action {
  appearance: none;
  border: 0;
  background: none;
  color: var(--codex);
  cursor: pointer;
  font: inherit;
  font-weight: 700;
  padding: 0;
  text-align: left;
  text-decoration: underline;
  overflow-wrap: anywhere;
}
.source-action:focus-visible {
  outline: 2px solid var(--codex);
  outline-offset: 2px;
}
.tag {
  display: inline-block;
  min-width: 0;
  padding: 2px 7px;
  border: 1px solid rgba(87, 231, 255, 0.28);
  border-radius: 6px;
  background: rgba(87, 231, 255, 0.08);
  color: var(--muted);
  font-size: 12px;
  font-weight: 700;
  white-space: nowrap;
}
.tag.hermes {
  background: rgba(255, 79, 216, 0.10);
  color: var(--codex);
}
.tag.ok {
  background: rgba(97, 255, 168, 0.10);
  color: var(--ok);
}
.tag.warning {
  background: rgba(255, 91, 120, 0.10);
  color: var(--warn);
}
.tag.error {
  background: rgba(255, 91, 120, 0.10);
  color: var(--bad);
}
.tag.missing {
  background: rgba(125, 146, 168, 0.10);
  color: var(--muted);
}
.money {
  color: var(--ok);
  font-weight: 800;
}
.warn {
  color: var(--warn);
  font-weight: 800;
}
.empty {
  color: var(--muted);
  padding: 18px 0 4px;
}
@media (max-width: 960px) {
  body { padding: 14px; }
  .topbar { align-items: flex-start; flex-direction: column; }
  .grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  table { min-width: 940px; }
  .table-wrap { overflow-x: auto; }
}
@media (max-width: 560px) {
  .grid { grid-template-columns: 1fr; }
}
</style>
${themeBootScript()}
</head>
<body>
<main>
  <div class="topbar">
    <h1>AI Usage Details</h1>
    <div class="topnav"><a href="/">Dashboard</a><a href="/settings">Settings</a><span class="stamp" id="stamp">Loading...</span></div>
  </div>

  <div class="grid">
    <section class="panel">
      <div class="metric-title">Claude Code</div>
      <div class="metric-value" id="claude_tokens">--</div>
      <div class="metric-sub" id="claude_sub">--</div>
    </section>
    <section class="panel">
      <div class="metric-title">Codex</div>
      <div class="metric-value" id="codex_tokens">--</div>
      <div class="metric-sub" id="codex_sub">--</div>
    </section>
    <section class="panel">
      <div class="metric-title">Hermes-likely Codex</div>
      <div class="metric-value" id="hermes_tokens">--</div>
      <div class="metric-sub" id="hermes_sub">--</div>
    </section>
    <section class="panel">
      <div class="metric-title">Codex Limit Snapshot</div>
      <div class="metric-value" id="limit_value">--</div>
      <div class="metric-sub" id="limit_sub">--</div>
    </section>
  </div>

  <section class="panel section">
    <h2>Provider Balances</h2>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th class="wide">Provider</th>
            <th>Status</th>
            <th>Balance</th>
            <th>Detail</th>
            <th>Source</th>
            <th>Updated</th>
          </tr>
        </thead>
        <tbody id="providers"></tbody>
      </table>
    </div>
  </section>

  <section class="panel section">
    <h2>Claude by Model</h2>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th class="wide">Model</th>
            <th>Req</th>
            <th>Input</th>
            <th>Cache Write</th>
            <th>Cache Read</th>
            <th>Output</th>
            <th>Est. API Cost</th>
          </tr>
        </thead>
        <tbody id="claude_models"></tbody>
      </table>
    </div>
  </section>

  <section class="panel section">
    <h2>Codex by Model</h2>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th class="wide">Model</th>
            <th>Turns</th>
            <th>Input</th>
            <th>Cached</th>
            <th>Output</th>
            <th>Reasoning</th>
            <th>Est. API Cost</th>
          </tr>
        </thead>
        <tbody id="codex_models"></tbody>
      </table>
    </div>
  </section>

  <section class="panel section">
    <h2>Recent Codex Sessions</h2>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th class="wide">Session</th>
            <th>Model</th>
            <th>CWD</th>
            <th>Turns</th>
            <th>Input</th>
            <th>Cached</th>
            <th>Output</th>
            <th>Est. API Cost</th>
          </tr>
        </thead>
        <tbody id="codex_sessions"></tbody>
      </table>
    </div>
  </section>
</main>
<script>
const nf = new Intl.NumberFormat('en-US');
const cf = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const $ = (id) => document.getElementById(id);

function fmtTokens(value) {
  value = Number(value || 0);
  if (value >= 1000000) return (value / 1000000).toFixed(value >= 10000000 ? 1 : 2) + 'M';
  if (value >= 1000) return (value / 1000).toFixed(value >= 100000 ? 0 : 1) + 'K';
  return nf.format(value);
}

function fmtFull(value) {
  return nf.format(Math.round(Number(value || 0)));
}

function fmtCost(value) {
  return cf.format(Number(value || 0));
}

function age(ts) {
  if (!ts) return 'no data';
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (sec < 60) return 'updated now';
  if (sec < 3600) return 'updated ' + Math.floor(sec / 60) + 'm ago';
  return 'updated ' + Math.floor(sec / 3600) + 'h ago';
}

function resetText(ts) {
  if (!ts) return 'no reset';
  const sec = Math.floor((ts - Date.now()) / 1000);
  if (sec <= 0) return 'reset now';
  const hours = Math.floor(sec / 3600);
  const min = Math.floor((sec % 3600) / 60);
  return hours > 0 ? 'resets in ' + hours + 'h ' + min + 'm' : 'resets in ' + min + 'm';
}

function td(text, cls) {
  return '<td' + (cls ? ' class="' + cls + '"' : '') + '>' + text + '</td>';
}

function esc(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[ch]));
}

function tdSafe(text, cls) {
  return td(esc(text), cls);
}

function emptyRow(cols) {
  return '<tr><td class="empty" colspan="' + cols + '">No data in this lookback window.</td></tr>';
}

function sourceLabel(source) {
  const text = String(source || '');
  if (!text) return '--';
  if (text.endsWith('/.hermes/.env')) return '~/.hermes/.env';
  if (text.endsWith('/.hermes/config.yaml')) return '~/.hermes/config.yaml';
  return text;
}

function sourceCell(source) {
  const label = sourceLabel(source);
  if (label === '--') return tdSafe('--', 'path');
  return td(
    '<button type="button" class="source-action" data-copy="' + esc(label) + '" title="Copy credential source path">' + esc(label) + '</button>',
    'path'
  );
}

function statusTag(status) {
  const clean = String(status || 'missing').toLowerCase().replace(/[^a-z0-9_-]/g, '');
  return '<span class="tag ' + clean + '">' + esc(status || 'missing') + '</span>';
}

function renderProviders(providerData) {
  const rows = providerData && providerData.providers ? providerData.providers : providerData;
  if (!rows || rows.length === 0) return emptyRow(6);
  return rows.map((row) => '<tr>'
    + tdSafe(row.name || row.id || 'provider')
    + td(statusTag(row.status))
    + tdSafe(row.primary || '--', row.status === 'ok' ? 'money' : row.status === 'warning' ? 'warn' : '')
    + tdSafe(row.secondary || '--')
    + sourceCell(row.source)
    + tdSafe(age(row.updatedAt))
    + '</tr>').join('');
}

function renderClaudeModels(rows) {
  if (!rows || rows.length === 0) return emptyRow(7);
  return rows.map((row) => {
    const u = row.usage || {};
    return '<tr>'
      + td(row.model || 'unknown')
      + td(fmtFull(u.requests))
      + td(fmtFull(u.inputTokens))
      + td(fmtFull(u.cacheCreationInputTokens))
      + td(fmtFull(u.cacheReadInputTokens))
      + td(fmtFull(u.outputTokens))
      + td(fmtCost(u.estimatedCostUsd), 'money')
      + '</tr>';
  }).join('');
}

function renderCodexModels(rows) {
  if (!rows || rows.length === 0) return emptyRow(7);
  return rows.map((row) => {
    const u = row.usage || {};
    return '<tr>'
      + td(row.model || 'unknown')
      + td(fmtFull(u.requests))
      + td(fmtFull(u.inputTokens))
      + td(fmtFull(u.cachedInputTokens))
      + td(fmtFull(u.outputTokens))
      + td(fmtFull(u.reasoningOutputTokens))
      + td(fmtCost(u.estimatedCostUsd), 'money')
      + '</tr>';
  }).join('');
}

function renderCodexSessions(rows) {
  if (!rows || rows.length === 0) return emptyRow(8);
  return rows.slice(0, 30).map((row) => {
    const u = row.usage || {};
    const tag = row.hermesLikely ? '<span class="tag hermes">Hermes-likely</span> ' : '';
    return '<tr>'
      + td(tag + (row.name || row.id || 'session'))
      + td(row.model || 'unknown')
      + td(row.cwd || '', 'path')
      + td(fmtFull(u.requests))
      + td(fmtFull(u.inputTokens))
      + td(fmtFull(u.cachedInputTokens))
      + td(fmtFull(u.outputTokens))
      + td(fmtCost(u.estimatedCostUsd), 'money')
      + '</tr>';
  }).join('');
}

async function refreshDetails() {
  const response = await fetch('/api/details', { cache: 'no-store' });
  const data = await response.json();
  const claude = data.claude || {};
  const codex = data.codex || {};
  const providers = data.providers || {};
  const ct = claude.totals || {};
  const xt = codex.totals || {};
  const ht = codex.hermesTotals || {};
  const limit = codex.latestRateLimits && codex.latestRateLimits.rateLimits;

  $('stamp').textContent = 'Last ' + data.lookbackHours + 'h · ' + new Date(data.generatedAt).toLocaleString();
  $('claude_tokens').textContent = fmtTokens(ct.totalTokens);
  $('claude_sub').innerHTML = fmtFull(ct.requests) + ' requests · ' + '<span class="money">' + fmtCost(ct.estimatedCostUsd) + '</span> est. API cost';
  $('codex_tokens').textContent = fmtTokens(xt.inputTokens + xt.outputTokens);
  $('codex_sub').innerHTML = fmtFull(xt.requests) + ' turns · ' + '<span class="money">' + fmtCost(xt.estimatedCostUsd) + '</span> est. API cost';
  $('hermes_tokens').textContent = fmtTokens(ht.inputTokens + ht.outputTokens);
  $('hermes_sub').innerHTML = fmtFull(ht.requests) + ' turns · ' + '<span class="money">' + fmtCost(ht.estimatedCostUsd) + '</span> est. API cost';

  if (limit && limit.primary) {
    const used = Math.round(limit.primary.used_percent || 0);
    const remaining = Math.max(0, 100 - used);
    const weeklyUsed = Math.round((limit.secondary && limit.secondary.used_percent) || 0);
    const weeklyRemaining = Math.max(0, 100 - weeklyUsed);
    $('limit_value').textContent = remaining + '% left';
    $('limit_value').className = (limit.primary.used_percent || 0) >= ${JSON.stringify(ALERT_PERCENT)} ? 'metric-value warn' : 'metric-value';
    $('limit_sub').textContent = '5h used ' + used + '% · weekly left ' + weeklyRemaining + '% (used ' + weeklyUsed + '%) · '
      + resetText((limit.primary.resets_at || 0) * 1000) + ' · ' + age(codex.latestRateLimits.timestamp);
  } else {
    $('limit_value').textContent = '--';
    $('limit_sub').textContent = 'No Codex rate snapshot found';
  }

  $('providers').innerHTML = renderProviders(providers);
  $('claude_models').innerHTML = renderClaudeModels(claude.byModel);
  $('codex_models').innerHTML = renderCodexModels(codex.byModel);
  $('codex_sessions').innerHTML = renderCodexSessions(codex.sessions);
}

refreshDetails().catch((error) => {
  $('stamp').textContent = 'Failed to load details';
});
setInterval(() => refreshDetails().catch(() => {}), 10000);

document.addEventListener('click', async (event) => {
  const button = event.target && event.target.closest ? event.target.closest('.source-action') : null;
  if (!button) return;
  const text = button.getAttribute('data-copy') || '';
  try {
    await navigator.clipboard.writeText(text);
    const previous = button.textContent;
    button.textContent = 'Copied';
    setTimeout(() => { button.textContent = previous; }, 900);
  } catch (error) {
    button.textContent = text;
  }
});
</script>
</body>
</html>`;
}

function settingsPageHtml() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>AI Usage Settings</title>
<style>
:root {
  --bg: #080B12;
  --panel: #0D1220;
  --panel-2: #11182A;
  --text: #E8FBFF;
  --muted: #7D92A8;
  --faint: #4D6076;
  --line: rgba(87, 231, 255, 0.28);
  --cyan: #57E7FF;
  --magenta: #FF4FD8;
  --green: #61FFA8;
  --alert: #FF5B78;
}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  min-height: 100%;
  color: var(--text);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", "Noto Sans Mono CJK TC", monospace;
}
body {
  padding: 24px;
  background:
    linear-gradient(rgba(87, 231, 255, 0.045) 1px, transparent 1px),
    linear-gradient(90deg, rgba(255, 79, 216, 0.04) 1px, transparent 1px),
    radial-gradient(circle at 18% 12%, rgba(87, 231, 255, 0.18), transparent 26%),
    radial-gradient(circle at 88% 18%, rgba(255, 79, 216, 0.13), transparent 24%),
    var(--bg);
  background-size: 42px 42px, 42px 42px, auto, auto, auto;
}
body::after {
  content: "";
  position: fixed;
  inset: 0;
  pointer-events: none;
  background: repeating-linear-gradient(0deg, rgba(255,255,255,0.025), rgba(255,255,255,0.025) 1px, transparent 1px, transparent 4px);
  mix-blend-mode: screen;
  opacity: 0.45;
}
main {
  position: relative;
  max-width: 1120px;
  margin: 0 auto;
}
.topbar {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 16px;
}
h1 {
  margin: 0;
  color: var(--cyan);
  font-size: 28px;
  line-height: 1.15;
  letter-spacing: 0;
  text-transform: uppercase;
  text-shadow: 0 0 16px rgba(87, 231, 255, 0.7);
}
a {
  color: var(--magenta);
  font-weight: 800;
  text-decoration: none;
  text-shadow: 0 0 10px rgba(255, 79, 216, 0.55);
}
.grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px;
}
.panel {
  background: linear-gradient(180deg, rgba(17, 24, 42, 0.96), rgba(9, 13, 24, 0.98));
  border: 1px solid var(--line);
  border-radius: 8px;
  padding: 16px;
  box-shadow: 0 0 24px rgba(87, 231, 255, 0.09), inset 0 0 24px rgba(87, 231, 255, 0.035);
}
.panel h2 {
  margin: 0 0 14px 0;
  color: var(--magenta);
  font-size: 16px;
  line-height: 1.2;
  letter-spacing: 0;
  text-transform: uppercase;
  text-shadow: 0 0 12px rgba(255, 79, 216, 0.45);
}
.row {
  display: grid;
  grid-template-columns: minmax(148px, 0.35fr) minmax(0, 1fr) auto;
  align-items: end;
  gap: 10px;
  margin-top: 12px;
}
.toplinks {
  display: inline-flex;
  gap: 10px;
  align-items: center;
  font-size: 12px;
  text-transform: uppercase;
}
.toplinks a {
  border: 1px solid rgba(255, 79, 216, 0.28);
  border-radius: 6px;
  background: rgba(13, 18, 32, 0.62);
  padding: 5px 8px;
}
.provider-list {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.panel.wide {
  grid-column: 1 / -1;
}
.provider-row {
  display: grid;
  grid-template-columns: minmax(108px, 0.7fr) minmax(116px, 0.75fr) minmax(180px, 1.4fr) minmax(120px, 0.8fr) minmax(84px, 0.5fr) auto auto auto;
  gap: 8px;
  align-items: end;
  border-top: 1px solid rgba(87, 231, 255, 0.16);
  padding-top: 12px;
  min-width: 0;
}
.provider-row input, .provider-row > div {
  min-width: 0;
}
@media (max-width: 860px) {
  .provider-row {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
.provider-row:first-child {
  border-top: 0;
  padding-top: 0;
}
.provider-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 12px;
}
.checkrow {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 40px;
}
.checkrow input {
  width: 18px;
  min-height: 18px;
}
label {
  color: var(--muted);
  font-size: 12px;
  font-weight: 800;
  line-height: 1.25;
  text-transform: uppercase;
}
input,
select {
  width: 100%;
  min-height: 40px;
  border: 1px solid rgba(87, 231, 255, 0.28);
  border-radius: 6px;
  background: rgba(13, 18, 32, 0.86);
  color: var(--text);
  font: inherit;
  padding: 9px 10px;
  outline: none;
  box-shadow: inset 0 0 16px rgba(87, 231, 255, 0.035);
}
select {
  appearance: none;
  background-image: linear-gradient(45deg, transparent 50%, var(--cyan) 50%), linear-gradient(135deg, var(--cyan) 50%, transparent 50%);
  background-position: calc(100% - 18px) 55%, calc(100% - 12px) 55%;
  background-size: 6px 6px;
  background-repeat: no-repeat;
  padding-right: 32px;
  cursor: pointer;
}
input[type="color"] {
  min-height: 44px;
  padding: 4px;
  border: 1px solid rgba(87, 231, 255, 0.35);
  cursor: pointer;
}
.color-hex {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  color: rgba(230, 240, 255, 0.55);
  margin-left: 10px;
  letter-spacing: 0.08em;
}
input:focus,
select:focus {
  border-color: var(--cyan);
  box-shadow: 0 0 14px rgba(87, 231, 255, 0.18), inset 0 0 16px rgba(87, 231, 255, 0.05);
}
button {
  min-height: 40px;
  border: 1px solid rgba(255, 79, 216, 0.38);
  border-radius: 6px;
  background: rgba(255, 79, 216, 0.08);
  color: var(--magenta);
  cursor: pointer;
  font: inherit;
  font-size: 12px;
  font-weight: 800;
  padding: 9px 12px;
  text-transform: uppercase;
  text-shadow: 0 0 10px rgba(255, 79, 216, 0.45);
}
button.primary {
  border-color: rgba(87, 231, 255, 0.46);
  background: rgba(87, 231, 255, 0.10);
  color: var(--cyan);
}
.status {
  min-height: 24px;
  margin-top: 12px;
  color: var(--muted);
  font-size: 13px;
  line-height: 1.35;
}
.status.ok { color: var(--green); text-shadow: 0 0 10px rgba(97, 255, 168, 0.42); }
.status.error { color: var(--alert); text-shadow: 0 0 10px rgba(255, 91, 120, 0.42); }
.actions {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  margin-top: 14px;
}
@media (max-width: 820px) {
  body { padding: 14px; }
  .topbar { align-items: flex-start; flex-direction: column; }
  .grid { grid-template-columns: 1fr; }
  .row { grid-template-columns: 1fr; align-items: stretch; }
  .provider-row { grid-template-columns: 1fr; }
  .checkrow { justify-content: flex-start; }
}
</style>
${themeBootScript()}
</head>
<body>
<main>
  <div class="topbar">
    <h1>Settings</h1>
    <div class="toplinks"><a href="/" aria-label="Back to dashboard">Dashboard</a><a href="/details">Details</a></div>
  </div>
  <form id="settings_form">
    <div class="grid">
      <section class="panel">
        <h2>Data Sources</h2>
        <div class="row">
          <label for="claude_path">Claude credentials</label>
          <input id="claude_path" name="claudeCredentialsPath" autocomplete="off">
          <button type="button" data-test="claude">Test</button>
        </div>
        <div class="row">
          <label for="codex_dir">Codex sessions</label>
          <input id="codex_dir" name="codexSessionsDir" autocomplete="off">
          <button type="button" data-test="codex">Test</button>
        </div>
      </section>
      <section class="panel">
        <h2>Theme</h2>
        <div class="row">
          <label for="theme_preset">Preset</label>
          <select id="theme_preset" name="themePreset">
            <option value="cyberpunk">Cyberpunk</option>
            <option value="aurora">Aurora</option>
            <option value="graphite">Graphite</option>
            <option value="volt">Volt</option>
          </select>
          <button type="button" id="theme_reset">Reset</button>
        </div>
        <div class="row">
          <label for="accent_primary">Primary accent</label>
          <input id="accent_primary" data-hex name="accentPrimary" type="color"><span class="color-hex"></span>
        </div>
        <div class="row">
          <label for="accent_secondary">Secondary accent</label>
          <input id="accent_secondary" data-hex name="accentSecondary" type="color"><span class="color-hex"></span>
        </div>
        <div class="row">
          <label for="bg_base">Background</label>
          <input id="bg_base" data-hex name="bgBase" type="color"><span class="color-hex"></span>
        </div>
        <div class="row">
          <label for="panel_base">Panels</label>
          <input id="panel_base" data-hex name="panelBase" type="color"><span class="color-hex"></span>
    
      </section>
      <section class="panel wide">
        <h2>Balance Providers</h2>
        <div id="provider_list" class="provider-list"></div>
        <div class="provider-actions">
          <select id="provider_template" aria-label="Provider template"></select>
          <button type="button" id="add_provider">ADD PROVIDER</button>
        </div>
      </section>
    </div>
    <div class="actions">
      <button type="submit" class="primary">Save</button>
    </div>
    <div id="status" class="status"></div>
  </form>
</main>
<script>
const $ = (id) => document.getElementById(id);
const ProviderTemplates = ${JSON.stringify(providerTemplates())};
let currentProviders = [];
const themeApi = window.DashboardTheme;
const themeFields = {
  accentPrimary: 'accent_primary',
  accentSecondary: 'accent_secondary',
  bgBase: 'bg_base',
  panelBase: 'panel_base'
};

function setStatus(message, ok) {
  const el = $('status');
  el.textContent = message || '';
  el.className = 'status ' + (message ? (ok ? 'ok' : 'error') : '');
}

function esc(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[ch]));
}

function providerTemplateOptions(templates) {
  $('provider_template').innerHTML = (templates || ProviderTemplates).map((template, index) => {
    return '<option value="' + index + '">' + esc(template.label || template.id || 'Provider') + '</option>';
  }).join('');
}

function normalizeProvider(provider, index) {
  const source = provider && typeof provider === 'object' ? provider : {};
  return {
    id: String(source.id || source.label || ('provider-' + index)).trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || ('provider-' + index),
    label: String(source.label || source.id || 'Provider'),
    api_key: String(source.api_key || ''),
    url: String(source.url || ''),
    auth_style: String(source.auth_style || 'bearer'),
    extract: String(source.extract || ''),
    unit: String(source.unit || ''),
    enabled: source.enabled !== false
  };
}

function renderProviders() {
  $('provider_list').innerHTML = currentProviders.map((provider, index) => {
    const base = 'provider_' + index + '_';
    return '<div class="provider-row" data-provider-index="' + index + '">'
      + '<div><label for="' + base + 'label">Label</label><input id="' + base + 'label" data-provider-field="label" value="' + esc(provider.label) + '"></div>'
      + '<div><label for="' + base + 'key">Key</label><input id="' + base + 'key" data-provider-field="api_key" type="password" autocomplete="new-password" placeholder="' + esc(provider.api_key ? 'Stored ' + provider.api_key : '') + '"></div>'
      + '<div><label for="' + base + 'url">URL</label><input id="' + base + 'url" data-provider-field="url" value="' + esc(provider.url) + '"></div>'
      + '<div><label for="' + base + 'extract">Extract</label><input id="' + base + 'extract" data-provider-field="extract" value="' + esc(provider.extract) + '"></div>'
      + '<div><label for="' + base + 'unit">Unit</label><input id="' + base + 'unit" data-provider-field="unit" value="' + esc(provider.unit) + '"></div>'
      + '<div><label for="' + base + 'enabled">Enabled</label><div class="checkrow"><input id="' + base + 'enabled" data-provider-field="enabled" type="checkbox"' + (provider.enabled ? ' checked' : '') + '></div></div>'
      + '<button type="button" data-provider-test="' + esc(provider.id) + '">TEST</button>'
      + '<button type="button" data-provider-delete="' + index + '">Delete</button>'
      + '</div>';
  }).join('');
}

function syncProvidersFromDom() {
  const rows = Array.from(document.querySelectorAll('.provider-row'));
  currentProviders = rows.map((row, index) => {
    const existing = currentProviders[index] || {};
    const next = { ...existing };
    for (const input of row.querySelectorAll('[data-provider-field]')) {
      const field = input.getAttribute('data-provider-field');
      if (field === 'enabled') next[field] = input.checked;
      else next[field] = input.value.trim();
    }
    next.id = String(existing.id || next.label || ('provider-' + index)).trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || ('provider-' + index);
    return normalizeProvider(next, index);
  });
}

function addProviderFromTemplate() {
  const template = ProviderTemplates[Number($('provider_template').value)] || ProviderTemplates[ProviderTemplates.length - 1];
  const provider = normalizeProvider({ ...template }, currentProviders.length);
  let id = provider.id;
  let suffix = 2;
  const ids = new Set(currentProviders.map((entry) => entry.id));
  while (ids.has(id)) {
    id = provider.id + '-' + suffix;
    suffix += 1;
  }
  currentProviders.push({ ...provider, id });
  renderProviders();
}

async function loadSettings() {
  const response = await fetch('/api/settings', { cache: 'no-store' });
  const settings = await response.json();
  $('claude_path').value = settings.values.sources.claudeCredentialsPath || settings.defaults.sources.claudeCredentialsPath || '';
  $('codex_dir').value = settings.values.sources.codexSessionsDir || settings.defaults.sources.codexSessionsDir || '';
  currentProviders = (settings.values.providers || []).map(normalizeProvider);
  providerTemplateOptions(settings.templates && settings.templates.providers);
  renderProviders();
}

function loadThemeControls() {
  const theme = themeApi.readTheme();
  const preset = themeApi.PRESETS[theme.preset] || themeApi.PRESETS.cyberpunk;
  $('theme_preset').value = theme.preset;
  $('accent_primary').value = theme.custom.accentPrimary || preset.accentPrimary || '#57E7FF';
  $('accent_secondary').value = theme.custom.accentSecondary || preset.accentSecondary || '#FF4FD8';
  $('bg_base').value = theme.custom.bgBase || preset.bgBase || '#080B12';
  $('panel_base').value = theme.custom.panelBase || preset.panelBase || '#0D1220';
  syncColorHexLabels();
}

function syncColorHexLabels() {
  ['accent_primary', 'accent_secondary', 'bg_base', 'panel_base'].forEach((id) => {
    const input = $(id);
    const label = input && input.nextElementSibling;
    if (label && label.classList.contains('color-hex')) label.textContent = (input.value || '').toUpperCase();
  });
}
document.addEventListener('input', (event) => {
  if (event.target && event.target.matches('input[type="color"][data-hex]')) syncColorHexLabels();
});

function themeFromControls() {
  const presetName = $('theme_preset').value;
  const preset = themeApi.PRESETS[presetName] || themeApi.PRESETS.cyberpunk;
  const panelBase = $('panel_base').value || preset.panelBase;
  return themeApi.normalizeTheme({
    preset: presetName,
    custom: {
      accentPrimary: $('accent_primary').value || preset.accentPrimary,
      accentSecondary: $('accent_secondary').value || preset.accentSecondary,
      bgBase: $('bg_base').value || preset.bgBase,
      panelBase,
      panelAlt: preset.panelAlt || panelBase
    }
  });
}

function previewThemeFromControls() {
  const theme = themeFromControls();
  themeApi.applyTheme(theme);
  return theme;
}

function saveThemeFromControls() {
  return themeApi.writeTheme(themeFromControls());
}

function applyPresetToControls() {
  const presetName = $('theme_preset').value;
  const preset = themeApi.PRESETS[presetName] || themeApi.PRESETS.cyberpunk;
  $('accent_primary').value = preset.accentPrimary;
  $('accent_secondary').value = preset.accentSecondary;
  $('bg_base').value = preset.bgBase;
  $('panel_base').value = preset.panelBase;
  previewThemeFromControls();
}

async function saveSettings(event) {
  event.preventDefault();
  const payload = {
    sources: {
      claudeCredentialsPath: $('claude_path').value.trim(),
      codexSessionsDir: $('codex_dir').value.trim(),
    },
    providers: [],
  };
  syncProvidersFromDom();
  payload.providers = currentProviders;
  saveThemeFromControls();
  const response = await fetch('/api/settings', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = await response.json();
  setStatus(response.ok ? 'Saved' : (body.error || 'Save failed'), response.ok);
  if (response.ok) await loadSettings();
}

async function testSource(source) {
  setStatus('Testing ' + source + '...', true);
  const response = await fetch('/api/settings/test?source=' + encodeURIComponent(source), { cache: 'no-store' });
  const body = await response.json();
  setStatus(body.message || (body.ok ? 'OK' : 'Failed'), Boolean(body.ok));
}

document.getElementById('settings_form').addEventListener('submit', saveSettings);
document.addEventListener('click', (event) => {
  const button = event.target && event.target.closest ? event.target.closest('[data-test]') : null;
  if (button) testSource(button.getAttribute('data-test')).catch((error) => setStatus('Test failed', false));
  const providerTest = event.target && event.target.closest ? event.target.closest('[data-provider-test]') : null;
  if (providerTest) {
    syncProvidersFromDom();
    testSource(providerTest.getAttribute('data-provider-test')).catch((error) => setStatus('Test failed', false));
  }
  const providerDelete = event.target && event.target.closest ? event.target.closest('[data-provider-delete]') : null;
  if (providerDelete) {
    syncProvidersFromDom();
    currentProviders.splice(Number(providerDelete.getAttribute('data-provider-delete')), 1);
    renderProviders();
  }
});
document.getElementById('add_provider').addEventListener('click', addProviderFromTemplate);
document.getElementById('theme_preset').addEventListener('change', applyPresetToControls);
document.getElementById('theme_reset').addEventListener('click', () => {
  $('theme_preset').value = 'cyberpunk';
  applyPresetToControls();
});
for (const id of Object.values(themeFields)) {
  document.getElementById(id).addEventListener('input', previewThemeFromControls);
}
loadThemeControls();
loadSettings().catch(() => setStatus('Could not load settings', false));
</script>
</body>
</html>`;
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
      claudeApiCache = { attemptedAt: 0, data: null, error: '' };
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
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      response.end(detailsPageHtml());
      return;
    }

    if (requestPath === '/settings' || requestPath === '/settings/') {
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      response.end(settingsPageHtml());
      return;
    }

    response.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    let initialUsage = null;
    try {
      initialUsage = { displayMode: DISPLAY_MODE, claude: await getClaudeUsage(), codex: await getCodexUsage() };
    } catch (error) { /* skeleton fallback */ }
    response.end(pageHtml(initialUsage));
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
    annotateUsageSnapshot,
    maskUrlCredentials,
    mergeMaskedUrl,
  },
};
