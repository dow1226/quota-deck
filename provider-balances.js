'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_HERMES_ENV = path.join(os.homedir(), '.hermes', '.env');
const DEFAULT_HERMES_CONFIG = path.join(os.homedir(), '.hermes', 'config.yaml');
const PROVIDER_CACHE_MS = 60000;
const REQUEST_TIMEOUT_MS = 15000;

const DEFAULT_PROVIDER_TEMPLATES = [
  {
    id: 'deepseek',
    label: 'DeepSeek',
    api_key: '',
    url: 'https://api.deepseek.com/user/balance',
    auth_style: 'bearer',
    extract: 'balance_infos[0].total_balance',
    unit: 'USD',
    enabled: true,
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    api_key: '',
    url: 'https://openrouter.ai/api/v1/credits',
    auth_style: 'bearer',
    extract: 'data.total_credits',
    unit: 'USD',
    enabled: true,
  },
  {
    id: 'minimax',
    label: 'MiniMax',
    api_key: '',
    url: 'https://www.minimax.io/v1/token_plan/remains',
    auth_style: 'bearer',
    extract: 'model_remains[0].remain',
    unit: 'tokens',
    enabled: true,
  },
];

const CUSTOM_PROVIDER_TEMPLATE = {
  id: 'custom',
  label: 'Custom',
  api_key: '',
  url: '',
  auth_style: 'bearer',
  extract: '',
  unit: '',
  enabled: true,
};

function providerTemplates() {
  return DEFAULT_PROVIDER_TEMPLATES
    .concat([CUSTOM_PROVIDER_TEMPLATE])
    .map((provider) => ({ ...provider }));
}

function parseDotEnv(text) {
  const result = {};
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match) continue;
    result[match[1]] = unquote(match[2].trim());
  }
  return result;
}

function unquote(value) {
  let text = String(value || '').trim();
  if (
    (text.startsWith('"') && text.endsWith('"'))
    || (text.startsWith("'") && text.endsWith("'"))
  ) {
    text = text.slice(1, -1);
  }
  return text;
}

function cleanSecret(value) {
  const text = unquote(value);
  if (!text) return '';
  if (text === 'null' || text === 'undefined') return '';
  if (/^\$|^env:|^ENV:|^<|^YOUR_/i.test(text)) return '';
  return text;
}

function readText(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    return '';
  }
}

function extractMinimaxApiKeyFromConfig(text) {
  const lines = String(text || '').split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const section = lines[index].match(/^(\s*)minimax:\s*(?:#.*)?$/i);
    if (!section) continue;

    const sectionIndent = section[1].length;
    for (let inner = index + 1; inner < lines.length; inner += 1) {
      const line = lines[inner];
      if (!line.trim() || line.trim().startsWith('#')) continue;

      const indent = line.match(/^(\s*)/)[1].length;
      if (indent <= sectionIndent) break;

      const apiKey = line.match(/^\s*api_key:\s*(.*?)\s*(?:#.*)?$/i);
      if (apiKey) return cleanSecret(apiKey[1]);
    }
  }
  return '';
}

function loadProviderCredentials(options = {}) {
  const env = options.env || process.env;
  const hermesEnvPath = options.hermesEnvPath || DEFAULT_HERMES_ENV;
  const hermesConfigPath = options.hermesConfigPath || DEFAULT_HERMES_CONFIG;
  const providerKeys = options.providerKeys || legacyProviderKeys(options.providers);
  const configPath = options.configPath || '';
  const hermesEnv = parseDotEnv(readText(hermesEnvPath));
  const hermesConfig = readText(hermesConfigPath);

  const deepseekApiKey = cleanSecret(providerKeys.deepseekApiKey)
    || cleanSecret(env.DEEPSEEK_API_KEY)
    || cleanSecret(hermesEnv.DEEPSEEK_API_KEY);
  const openrouterApiKey = cleanSecret(providerKeys.openrouterApiKey)
    || cleanSecret(env.OPENROUTER_API_KEY)
    || cleanSecret(hermesEnv.OPENROUTER_API_KEY);
  const minimaxApiKey = cleanSecret(providerKeys.minimaxApiKey)
    || cleanSecret(env.MINIMAX_API_KEY)
    || cleanSecret(env.MINIMAX_CN_API_KEY)
    || cleanSecret(hermesEnv.MINIMAX_API_KEY)
    || cleanSecret(hermesEnv.MINIMAX_CN_API_KEY)
    || extractMinimaxApiKeyFromConfig(hermesConfig);

  return {
    deepseekApiKey,
    openrouterApiKey,
    minimaxApiKey,
    sources: {
      deepseek: deepseekApiKey ? credentialSource(providerKeys.deepseekApiKey, env.DEEPSEEK_API_KEY, hermesEnv.DEEPSEEK_API_KEY, configPath, hermesEnvPath) : null,
      openrouter: openrouterApiKey ? credentialSource(providerKeys.openrouterApiKey, env.OPENROUTER_API_KEY, hermesEnv.OPENROUTER_API_KEY, configPath, hermesEnvPath) : null,
      minimax: minimaxApiKey ? credentialSource(providerKeys.minimaxApiKey, env.MINIMAX_API_KEY || env.MINIMAX_CN_API_KEY, hermesEnv.MINIMAX_API_KEY || hermesEnv.MINIMAX_CN_API_KEY, configPath, hermesEnvPath, hermesConfigPath) : null,
    },
  };
}

function legacyProviderKeys(providers) {
  const keys = {};
  for (const provider of Array.isArray(providers) ? providers : []) {
    if (!provider || typeof provider !== 'object') continue;
    if (provider.id === 'deepseek') keys.deepseekApiKey = provider.api_key || '';
    if (provider.id === 'openrouter') keys.openrouterApiKey = provider.api_key || '';
    if (provider.id === 'minimax') keys.minimaxApiKey = provider.api_key || '';
  }
  return keys;
}

function credentialSource(configValue, envValue, envFileValue, configPath, envFilePath, fallbackConfigPath) {
  if (cleanSecret(configValue)) return displayPath(configPath) || 'config.json';
  if (cleanSecret(envValue)) return 'process env';
  if (cleanSecret(envFileValue)) return displayPath(envFilePath);
  return displayPath(fallbackConfigPath) || null;
}

function displayPath(filePath) {
  const text = String(filePath || '');
  if (!text) return '';
  const home = os.homedir();
  return text.startsWith(home + path.sep) ? '~' + text.slice(home.length) : text;
}

function money(value) {
  const amount = Number(value);
  if (!Number.isFinite(amount)) return '--';
  return '$' + amount.toFixed(2);
}

function providerRow(id, name, status, primary, secondary, timestamp, extra = {}) {
  return {
    id,
    name,
    status,
    primary,
    secondary,
    updatedAt: timestamp || Date.now(),
    ...extra,
  };
}

function normalizeDeepSeekBalance(body, timestamp) {
  const balances = Array.isArray(body && body.balance_infos) ? body.balance_infos : [];
  const usd = balances.find((item) => item && item.currency === 'USD') || balances[0] || {};
  const total = Number(usd.total_balance);
  const toppedUp = Number(usd.topped_up_balance);
  const granted = Number(usd.granted_balance);
  const currency = usd.currency || 'USD';
  const status = body && body.is_available === false ? 'warning' : 'ok';

  return providerRow(
    'deepseek',
    'DeepSeek',
    Number.isFinite(total) ? status : 'warning',
    Number.isFinite(total) ? money(total) : 'No balance data',
    currency + ' total'
      + (Number.isFinite(toppedUp) ? ' · topped up ' + money(toppedUp) : '')
      + (Number.isFinite(granted) ? ' · granted ' + money(granted) : ''),
    timestamp,
    { balanceUsd: Number.isFinite(total) ? total : null }
  );
}

function normalizeOpenRouterCredits(body, timestamp) {
  const data = body && body.data ? body.data : {};
  const totalCredits = Number(data.total_credits);
  const totalUsage = Number(data.total_usage);
  const remaining = Number.isFinite(totalCredits) && Number.isFinite(totalUsage)
    ? totalCredits - totalUsage
    : null;

  return providerRow(
    'openrouter',
    'OpenRouter',
    remaining === null ? 'warning' : 'ok',
    remaining === null ? 'No credits data' : money(Math.max(0, remaining)) + ' left',
    (Number.isFinite(totalCredits) ? money(totalCredits) + ' credits' : 'credits unknown')
      + (Number.isFinite(totalUsage) ? ' · ' + money(totalUsage) + ' used' : ''),
    timestamp,
    {
      totalCredits: Number.isFinite(totalCredits) ? totalCredits : null,
      totalUsage: Number.isFinite(totalUsage) ? totalUsage : null,
      balanceUsd: remaining === null ? null : Math.max(0, remaining),
    }
  );
}

function normalizeMiniMaxRemains(body, timestamp) {
  const base = (body && body.base_resp) || {};
  const statusCode = Number(base.status_code);
  const statusMsg = base.status_msg || 'unknown status';
  const remains = body && body.model_remains;

  if (!remains) {
    return providerRow(
      'minimax',
      'MiniMax',
      statusCode === 0 ? 'warning' : 'warning',
      statusCode === 2062 ? 'No active token plan' : 'No token plan data',
      statusMsg,
      timestamp,
      { statusCode: Number.isFinite(statusCode) ? statusCode : null }
    );
  }

  const entries = Array.isArray(remains)
    ? remains
    : Object.entries(remains).map(([model, value]) => ({ model, ...(value || {}) }));
  const count = entries.length;
  const numericRemaining = entries
    .map((entry) => Number(entry.remain ?? entry.remaining ?? entry.tokens_remaining))
    .filter(Number.isFinite);
  const totalRemaining = numericRemaining.reduce((sum, value) => sum + value, 0);

  return providerRow(
    'minimax',
    'MiniMax',
    'ok',
    numericRemaining.length > 0 ? formatCompact(totalRemaining) + ' tokens left' : 'Active token plan',
    count + ' model' + (count === 1 ? '' : 's') + ' with remains data',
    timestamp,
    { tokenRemaining: numericRemaining.length > 0 ? totalRemaining : null }
  );
}

function formatCompact(value) {
  const amount = Number(value);
  if (!Number.isFinite(amount)) return '--';
  if (Math.abs(amount) >= 1000000) return (amount / 1000000).toFixed(2).replace(/\.?0+$/, '') + 'M';
  if (Math.abs(amount) >= 1000) return (amount / 1000).toFixed(1).replace(/\.?0+$/, '') + 'K';
  return String(Math.round(amount));
}

function formatProviderSummary(rows) {
  const providers = Array.isArray(rows) ? rows : [];
  if (providers.length === 0) return 'Provider balances unavailable';
  return providers
    .map((row) => String(row.name || row.id || 'Provider') + ' ' + String(row.primary || '--'))
    .join(' · ');
}

function missingProviderRow(id, name, sourceName) {
  return providerRow(id, name, 'missing', 'Missing API key', 'Set ' + sourceName + ' to enable this row', Date.now());
}

function errorProviderRow(id, name, error) {
  const message = error && error.message ? error.message : String(error || 'unknown error');
  return providerRow(id, name, 'error', 'Fetch failed', message.slice(0, 160), Date.now());
}

function extractJsonPath(value, expression) {
  const pathExpression = String(expression || '').trim();
  if (!pathExpression) return undefined;
  const tokens = [];
  const pattern = /([^.[\]]+)|\[(\d+)\]/g;
  let match = null;
  while ((match = pattern.exec(pathExpression)) !== null) {
    tokens.push(match[1] !== undefined ? match[1] : Number(match[2]));
  }
  if (tokens.length === 0) return undefined;

  let current = value;
  for (const token of tokens) {
    if (current == null) return undefined;
    current = current[token];
  }
  return current;
}

function cleanProviderId(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    || 'provider';
}

function normalizeProviderConfig(provider) {
  const source = provider && typeof provider === 'object' ? provider : {};
  const id = cleanProviderId(source.id || source.label || 'provider');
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

const LEGACY_DISCOVERY_IDS = ['deepseek', 'openrouter', 'minimax'];

function configuredProviders(options = {}) {
  const providers = Array.isArray(options.providers) ? options.providers.map(normalizeProviderConfig) : null;
  if (providers) {
    // Built-in providers with no user-set key fall back to the legacy
    // discovery (hermes .env / config.yaml / process env) so a fresh install
    // keeps working without config.json. User-entered keys always win.
    const missing = providers.filter(
      (provider) => LEGACY_DISCOVERY_IDS.includes(provider.id) && !cleanSecret(provider.api_key),
    );
    if (missing.length) {
      const credentials = loadProviderCredentials(options);
      for (const provider of missing) {
        const keyName = provider.id + 'ApiKey';
        if (credentials[keyName]) {
          provider.api_key = credentials[keyName];
          provider.source = credentials.sources[provider.id];
        }
      }
    }
    return providers;
  }

  const credentials = loadProviderCredentials(options);
  return DEFAULT_PROVIDER_TEMPLATES.map((template) => {
    const keyName = template.id + 'ApiKey';
    return normalizeProviderConfig({
      ...template,
      api_key: credentials[keyName] || '',
      source: credentials.sources[template.id],
    });
  }).map((provider) => ({
    ...provider,
    source: credentials.sources[provider.id],
  }));
}

function applyAuth(url, headers, authStyle, apiKey) {
  const style = String(authStyle || 'bearer').trim();
  if (!apiKey) return url;
  if (style === 'bearer') {
    headers.Authorization = 'Bearer ' + apiKey;
    return url;
  }
  if (style.startsWith('header:')) {
    const name = style.slice('header:'.length).trim();
    if (name) headers[name] = apiKey;
    return url;
  }
  if (style.startsWith('query:')) {
    const name = style.slice('query:'.length).trim();
    if (name) url.searchParams.set(name, apiKey);
    return url;
  }
  headers.Authorization = 'Bearer ' + apiKey;
  return url;
}

async function fetchJson(url, apiKey, fetchImpl = global.fetch, authStyle = 'bearer') {
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch is not available in this Node runtime');
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const requestUrl = new URL(url);
    const headers = { 'Content-Type': 'application/json' };
    applyAuth(requestUrl, headers, authStyle, apiKey);
    const response = await fetchImpl(String(requestUrl), {
      headers,
      signal: controller.signal,
    });
    const text = await response.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch (error) {
      throw new Error('Invalid JSON from provider');
    }
    if (!response.ok) {
      const detail = body && (body.error && body.error.message || body.message || body.status_msg);
      throw new Error(response.status + ' ' + response.statusText + (detail ? ': ' + detail : ''));
    }
    return body;
  } finally {
    clearTimeout(timeout);
  }
}

function genericProviderRow(provider, body, timestamp) {
  const value = extractJsonPath(body, provider.extract);
  const numberValue = Number(value);
  const hasValue = value !== undefined && value !== null && value !== '';
  const text = hasValue
    ? String(Number.isFinite(numberValue) ? Number(value) : value) + (provider.unit ? ' ' + provider.unit : '')
    : 'No balance data';
  return providerRow(
    provider.id,
    provider.label,
    hasValue ? 'ok' : 'warning',
    text,
    hasValue ? provider.extract : 'Missing extract path value: ' + provider.extract,
    timestamp,
    { balance: Number.isFinite(numberValue) ? numberValue : null }
  );
}

function normalizeProviderBody(provider, body, timestamp) {
  if (provider.id === 'deepseek') return normalizeDeepSeekBalance(body, timestamp);
  if (provider.id === 'openrouter') return normalizeOpenRouterCredits(body, timestamp);
  if (provider.id === 'minimax') return normalizeMiniMaxRemains(body, timestamp);
  return genericProviderRow(provider, body, timestamp);
}

async function fetchProviderBalances(options = {}) {
  const now = Date.now();
  const fetchImpl = options.fetch || global.fetch;
  const rows = [];

  for (const provider of configuredProviders(options)) {
    if (!provider.enabled) continue;
    if (!provider.api_key) {
      rows.push(missingProviderRow(provider.id, provider.label, provider.id.toUpperCase() + ' API key'));
      continue;
    }
    if (!provider.url || !provider.extract) {
      rows.push(providerRow(provider.id, provider.label, 'warning', 'Incomplete provider', 'Set URL and extract path', now));
      continue;
    }
    rows.push(await readProvider(
      provider,
      () => fetchJson(provider.url, provider.api_key, fetchImpl, provider.auth_style),
      now
    ));
  }

  return {
    generatedAt: now,
    cacheMs: PROVIDER_CACHE_MS,
    providers: rows,
    summary: formatProviderSummary(rows),
  };
}


const SENSITIVE_PARAM = /key|token|secret|auth|sig|password|credential/i;

function maskUrlForDisplay(rawUrl) {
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
    if (SENSITIVE_PARAM.test(name) && value) {
      parsed.searchParams.set(name, value.length <= 4 ? '****' : '****' + value.slice(-4));
    }
  }
  return parsed.toString();
}

async function readProvider(provider, requestBody, timestamp) {
  try {
    const body = await requestBody();
    return {
      ...normalizeProviderBody(provider, body, timestamp),
      source: provider.source || maskUrlForDisplay(provider.url),
    };
  } catch (error) {
    return {
      ...errorProviderRow(provider.id, provider.label, error),
      source: provider.source || maskUrlForDisplay(provider.url),
    };
  }
}

let providerCache = { fetchedAt: 0, data: null };

async function getProviderBalances(options = {}) {
  const now = Date.now();
  const cacheMs = Number.isFinite(options.cacheMs) ? options.cacheMs : PROVIDER_CACHE_MS;
  if (!options.forceRefresh && providerCache.data && now - providerCache.fetchedAt < cacheMs) {
    return providerCache.data;
  }

  const data = await fetchProviderBalances(options);
  providerCache = { fetchedAt: now, data };
  return data;
}

function clearProviderCache() {
  providerCache = { fetchedAt: 0, data: null };
}

module.exports = {
  clearProviderCache,
  configuredProviders,
  extractJsonPath,
  extractMinimaxApiKeyFromConfig,
  fetchProviderBalances,
  formatProviderSummary,
  getProviderBalances,
  loadProviderCredentials,
  normalizeDeepSeekBalance,
  normalizeMiniMaxRemains,
  normalizeOpenRouterCredits,
  parseDotEnv,
  providerTemplates,
};
