'use strict';

// These tests hit page routes, which trigger usage lookups; keep the codex
// app-server probe off so no real `codex` binary is spawned.
process.env.CODEX_APPSERVER_DISABLED = '1';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

// fetch() normalizes ../ segments away before the request leaves the client,
// so traversal attempts must be sent as raw HTTP paths.
function rawGet(baseUrl, rawPath) {
  const { hostname, port } = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const request = http.request({ hostname, port, path: rawPath, method: 'GET' }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, body }));
    });
    request.on('error', reject);
    request.end();
  });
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

function testEnv(tmp) {
  return {
    DASHBOARD_CONFIG: path.join(tmp, 'config.json'),
    CLAUDE_CREDENTIALS: path.join(tmp, '.credentials.json'),
    CLAUDE_USAGE_CACHE: path.join(tmp, 'usage-cache.json'),
    CODEX_SESSIONS_DIR: path.join(tmp, 'sessions'),
  };
}

test('assets are served with correct content types and no-store', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'static-types-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { mod, restore } = loadServer(testEnv(tmp));
  t.after(restore);

  await withListeningServer(mod.server, async (baseUrl) => {
    const cases = [
      ['/assets/main.css', 'text/css; charset=utf-8'],
      ['/assets/main.js', 'application/javascript; charset=utf-8'],
      ['/assets/theme-boot.js', 'application/javascript; charset=utf-8'],
    ];
    for (const [assetPath, expectedType] of cases) {
      const response = await fetch(baseUrl + assetPath);
      assert.equal(response.status, 200, assetPath);
      assert.equal(response.headers.get('content-type'), expectedType, assetPath);
      assert.equal(response.headers.get('cache-control'), 'no-store', assetPath);
      assert.ok((await response.text()).length > 0, assetPath + ' body');
    }
  });
});

test('asset requests cannot escape the public directory', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'static-traversal-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { mod, restore } = loadServer(testEnv(tmp));
  t.after(restore);

  await withListeningServer(mod.server, async (baseUrl) => {
    for (const attempt of [
      '/assets/../../server.js',
      '/assets/..%2F..%2Fserver.js',
      '/assets/../../../../etc/passwd',
      '/assets/nope.js',
      '/assets/main.png',
    ]) {
      const { status, body } = await rawGet(baseUrl, attempt);
      assert.equal(status, 404, attempt);
      assert.ok(!body.includes('CLAUDE_OAUTH_CLIENT_ID'), attempt + ' must not leak server source');
    }
  });
});

test('main page gets the boot state injected in place of the marker', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'static-boot-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { mod, restore } = loadServer(testEnv(tmp));
  t.after(restore);

  await withListeningServer(mod.server, async (baseUrl) => {
    const html = await (await fetch(baseUrl + '/')).text();
    assert.doesNotMatch(html, /<!--BOOT_STATE-->/);
    assert.match(html, /window\.__BOOT__ = \{/);
    assert.match(html, /"displayMode"/);
    assert.match(html, /"alertPercent"/);
    assert.match(html, /<script src="\/assets\/main\.js"><\/script>/);

    const raw = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    assert.match(raw, /<!--BOOT_STATE-->/, 'marker must stay in the on-disk shell');
  });
});

test('unknown paths still serve the main dashboard shell', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'static-catchall-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { mod, restore } = loadServer(testEnv(tmp));
  t.after(restore);

  await withListeningServer(mod.server, async (baseUrl) => {
    const response = await fetch(baseUrl + '/definitely-not-a-page');
    assert.equal(response.status, 200);
    assert.match(await response.text(), /Claude \/ Codex Usage Dashboard/);
  });
});
