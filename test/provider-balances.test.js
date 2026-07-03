'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  extractJsonPath,
  extractMinimaxApiKeyFromConfig,
  fetchProviderBalances,
  loadProviderCredentials,
  normalizeDeepSeekBalance,
  normalizeMiniMaxRemains,
  normalizeOpenRouterCredits,
  parseDotEnv,
  formatProviderSummary,
} = require('../provider-balances');

test('parseDotEnv reads quoted and unquoted values without comments', () => {
  const parsed = parseDotEnv(`
OPENROUTER_API_KEY=or-key
DEEPSEEK_API_KEY="ds-key"
# MINIMAX_API_KEY=ignored
EMPTY=
`);

  assert.deepEqual(parsed, {
    OPENROUTER_API_KEY: 'or-key',
    DEEPSEEK_API_KEY: 'ds-key',
    EMPTY: '',
  });
});

test('extractMinimaxApiKeyFromConfig reads tts minimax api_key', () => {
  const config = `
llm:
  provider: deepseek
tts:
  provider: minimax
  minimax:
    api_key: "mini"
    model: speech-02
delegation:
  api_key: skip
`;

  assert.equal(extractMinimaxApiKeyFromConfig(config), 'mini');
});

test('normalizeDeepSeekBalance returns a safe balance row', () => {
  const row = normalizeDeepSeekBalance({
    is_available: true,
    balance_infos: [
      {
        currency: 'USD',
        total_balance: '5.37',
        granted_balance: '0.00',
        topped_up_balance: '5.37',
      },
    ],
  }, Date.UTC(2026, 6, 2));

  assert.equal(row.id, 'deepseek');
  assert.equal(row.status, 'ok');
  assert.equal(row.primary, '$5.37');
  assert.match(row.secondary, /topped up \$5\.37/);
  assert.equal(row.apiKey, undefined);
});

test('normalizeOpenRouterCredits returns remaining credits', () => {
  const row = normalizeOpenRouterCredits({
    data: {
      total_credits: 50,
      total_usage: 39.893393403,
    },
  }, Date.UTC(2026, 6, 2));

  assert.equal(row.id, 'openrouter');
  assert.equal(row.status, 'ok');
  assert.equal(row.primary, '$10.11 left');
  assert.match(row.secondary, /\$50\.00 credits/);
  assert.match(row.secondary, /\$39\.89 used/);
});

test('normalizeMiniMaxRemains shows inactive token plans as warnings', () => {
  const row = normalizeMiniMaxRemains({
    model_remains: null,
    base_resp: {
      status_code: 2062,
      status_msg: 'no active token plan subscription',
    },
  }, Date.UTC(2026, 6, 2));

  assert.equal(row.id, 'minimax');
  assert.equal(row.status, 'warning');
  assert.equal(row.primary, 'No active token plan');
  assert.match(row.secondary, /no active token plan subscription/);
});

test('formatProviderSummary creates compact homepage text', () => {
  const text = formatProviderSummary([
    { name: 'DeepSeek', primary: '$5.37', status: 'ok' },
    { name: 'OpenRouter', primary: '$10.11 left', status: 'ok' },
    { name: 'MiniMax', primary: 'No active token plan', status: 'warning' },
  ]);

  assert.equal(text, 'DeepSeek $5.37 · OpenRouter $10.11 left · MiniMax No active token plan');
});

test('extractJsonPath supports dot paths and bracket array indexes', () => {
  const body = {
    data: { balance: '12.34' },
    credits: [{ remaining: 8 }, { remaining: 4 }],
  };

  assert.equal(extractJsonPath(body, 'data.balance'), '12.34');
  assert.equal(extractJsonPath(body, 'credits[0].remaining'), 8);
});

test('fetchProviderBalances applies bearer, header, and query auth styles', async () => {
  const calls = [];
  const dataByPath = {
    '/bearer': { data: { balance: '3.25' } },
    '/header': { credits: [{ remaining: 17 }] },
    '/query': { balance: 42 },
  };
  const fetch = async (url, options = {}) => {
    const parsed = new URL(String(url));
    calls.push({ url: parsed, headers: options.headers || {} });
    return new Response(JSON.stringify(dataByPath[parsed.pathname]), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  const result = await fetchProviderBalances({
    fetch,
    providers: [
      {
        id: 'bearer',
        label: 'Bearer Provider',
        api_key: 'bearer-key',
        url: 'https://provider.test/bearer',
        auth_style: 'bearer',
        extract: 'data.balance',
        unit: 'USD',
        enabled: true,
      },
      {
        id: 'header',
        label: 'Header Provider',
        api_key: 'header-key',
        url: 'https://provider.test/header',
        auth_style: 'header:x-api-key',
        extract: 'credits[0].remaining',
        unit: 'credits',
        enabled: true,
      },
      {
        id: 'query',
        label: 'Query Provider',
        api_key: 'query-key',
        url: 'https://provider.test/query',
        auth_style: 'query:token',
        extract: 'balance',
        unit: 'credits',
        enabled: true,
      },
    ],
  });

  assert.equal(calls[0].headers.Authorization, 'Bearer bearer-key');
  assert.equal(calls[1].headers['x-api-key'], 'header-key');
  assert.equal(calls[2].url.searchParams.get('token'), 'query-key');
  assert.equal(result.providers[0].primary, '3.25 USD');
  assert.equal(result.providers[1].primary, '17 credits');
  assert.equal(result.providers[2].primary, '42 credits');
});

test('generic provider errors are isolated to the failing row', async () => {
  const result = await fetchProviderBalances({
    fetch: async (url) => {
      if (String(url).includes('/bad')) {
        return new Response(JSON.stringify({ error: { message: 'denied' } }), {
          status: 403,
          statusText: 'Forbidden',
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ data: { balance: 9 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
    providers: [
      { id: 'good', label: 'Good', api_key: 'ok', url: 'https://provider.test/good', auth_style: 'bearer', extract: 'data.balance', unit: 'USD', enabled: true },
      { id: 'bad', label: 'Bad', api_key: 'no', url: 'https://provider.test/bad', auth_style: 'bearer', extract: 'data.balance', unit: 'USD', enabled: true },
    ],
  });

  assert.equal(result.providers.length, 2);
  assert.equal(result.providers[0].status, 'ok');
  assert.equal(result.providers[1].status, 'error');
  assert.match(result.providers[1].secondary, /403 Forbidden/);
});

test('loadProviderCredentials reads provider keys from dashboard config before env files', () => {
  const credentials = loadProviderCredentials({
    env: {},
    hermesEnvPath: '/tmp/not-present.env',
    hermesConfigPath: '/tmp/not-present.yaml',
    providers: [
      { id: 'deepseek', api_key: 'ds-config-key' },
      { id: 'openrouter', api_key: 'or-config-key' },
      { id: 'minimax', api_key: 'mini-config-key' },
    ],
    configPath: '/tmp/dashboard-config.json',
  });

  assert.equal(credentials.deepseekApiKey, 'ds-config-key');
  assert.equal(credentials.openrouterApiKey, 'or-config-key');
  assert.equal(credentials.minimaxApiKey, 'mini-config-key');
  assert.equal(credentials.sources.deepseek, '/tmp/dashboard-config.json');
  assert.equal(credentials.sources.openrouter, '/tmp/dashboard-config.json');
  assert.equal(credentials.sources.minimax, '/tmp/dashboard-config.json');
});
