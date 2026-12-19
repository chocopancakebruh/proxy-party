const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const test = require('node:test');
const { createConnectionRegistry, CATALOG, connectionPath } = require('./ConnectionRegistry');
const { profileEnvironment } = require('./ConnectionProfiles');
const { createServer } = require('./server');
const { OAuthManager } = require('./OAuthManager');

const quiet = { info() {}, error() {}, debug() {}, warn() {} };
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'proxy-connections-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const filename = path.join(root, 'connections.json');
  const profilesDir = path.join(root, 'profiles');
  const config = { host: '127.0.0.1', mimo_model: 'xiaomi/mimo-v2.6-pro', codex_model: 'test-model', fallback_to_claude_code: true };
  const registry = createConnectionRegistry({ filename, profilesDir, config });
  return { root, filename, profilesDir, config, registry };
}

async function serverFixture(t, extraConfig = {}, overrides = {}) {
  const result = fixture(t);
  Object.assign(result.config, extraConfig);
  const accounts = Object.fromEntries(['claude1', 'claude2'].map(id => [id, {
    id, label: id, authBase: id === 'claude1' ? '/auth' : '/auth/claude2',
    manager: new OAuthManager({ accountId: id, tokenPath: path.join(result.root, `${id}.json`), identityFetch: async () => new Response('', { status: 401 }) })
  }]));
  const requests = [], logins = [];
  const cliAuthFactory = options => ({
    async getStatuses({ providerId } = {}) {
      return CATALOG.filter(provider => provider.kind === 'cli' && (!providerId || provider.id === providerId)).map(provider => ({
        id: provider.id, kind: 'cli', state: 'missing', canLogin: true, canRefresh: false, canReset: false
      }));
    },
    async login(provider) { logins.push({ provider, ...options }); return { message: 'Synthetic login' }; },
    close() {}
  });
  const providerFactory = options => Object.fromEntries(CATALOG.filter(provider => provider.handler).map(provider => [provider.handler,
    async (req, res, body, model) => {
      requests.push({ provider: provider.id, options, model });
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}');
    }
  ]));
  class FakeClaude {
    static clearAccountCache() {}
    constructor(req, options) { this.options = options; }
    async handleResponse(res) {
      requests.push({ provider: 'claude', options: this.options });
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}');
    }
  }
  const configFile = path.join(result.root, 'config.txt');
  fs.writeFileSync(configFile, 'mimo_model=xiaomi/mimo-v2.6-pro\n');
  const server = createServer({ registry: result.registry, config: result.config, configFile, accounts, logger: quiet,
    ClaudeRequest: FakeClaude, cliAuthFactory, providerFactory, identityFetch: async () => new Response('', { status: 401 }), ...overrides });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const api = (route, body, headers = {}) => fetch(`${base}/dashboard/api/${route}`, {
    method: body === undefined ? 'GET' : 'POST', headers: { 'X-Dashboard-Request': '1', 'Content-Type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const add = async (provider, label) => {
    const response = await api('connections', { provider, label });
    assert.equal(response.status, 201);
    return (await response.json()).connection;
  };
  const chat = url => fetch(`${base}${url}/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: 'Synthetic conversation' }] }) });
  return { ...result, server, accounts, requests, logins, base, api, add, chat };
}

test('migration preserves eight legacy URLs and repeated providers persist without reusing IDs', t => {
  const { registry, filename, profilesDir } = fixture(t);
  assert.deepEqual(registry.list().map(connectionPath), ['/v1', '/v1/claude2', '/v1/kimi', '/v1/codex', '/v1/grok', '/v1/argon', '/v1/mimo', '/v1/muse']);
  const third = registry.add('claude'), fourth = registry.add('claude');
  assert.equal(third.label, 'Claude 3'); assert.equal(fourth.label, 'Claude 4');
  for (const provider of CATALOG.filter(provider => provider.independentAccounts)) { registry.add(provider.id); registry.add(provider.id); }
  const restarted = createConnectionRegistry({ filename, profilesDir });
  assert.deepEqual(restarted.list(), registry.list());
  assert.equal(new Set(registry.list().map(connection => connection.id)).size, 22);
  assert.notEqual(registry.profileDir(third.id), registry.profileDir(fourth.id));
  for (const connection of restarted.list()) restarted.remove(connection.id);
  assert.deepEqual(createConnectionRegistry({ filename }).list(), []);
  assert.notEqual(restarted.add('claude').id, third.id);
});

test('invalid records fail closed and failed writes leave active connections unchanged', t => {
  const { registry, filename } = fixture(t);
  const failing = createConnectionRegistry({ filename, io: { ...fs, renameSync() { throw new Error('Synthetic disk failure'); } } });
  assert.throws(() => failing.add('claude'), /Could not save/);
  assert.throws(() => failing.remove('claude1'), /Could not save/);
  assert.deepEqual(failing.list(), registry.list());
  for (const provider of ['__proto__', 'constructor', '../claude', {}, null]) assert.throws(() => registry.add(provider), /supported provider/);
  assert.throws(() => registry.add('claude', 'x'.repeat(81)), /80 characters/);
  assert.throws(() => registry.profileDir('../credentials'), /Unknown connection/);
  fs.writeFileSync(filename, '{bad json');
  assert.throws(() => createConnectionRegistry({ filename }), /has not been replaced/);
  assert.equal(fs.readFileSync(filename, 'utf8'), '{bad json');
});

test('new profiles discard inherited credentials, overrides and keychain settings without mutating the parent', t => {
  const { root } = fixture(t);
  const inherited = { Path: 'synthetic-path', SystemRoot: 'C:\\Windows', HOME: 'real-home', userprofile: 'real-home',
    META_API_KEY: 'secret-meta', XAI_API_KEY: 'secret-xai', OpenAI_Api_Key: 'secret-openai',
    MIMOCODE_AUTH_CONTENT: 'secret-mimo', CODEX_HOME: 'real-codex', KIMI_SHARE_DIR: 'real-kimi',
    ANTIGRAVITY_LS_ADDRESS: 'existing-session', GOOGLE_APPLICATION_CREDENTIALS: 'real-google' };
  const one = profileEnvironment(path.join(root, 'one'), inherited), two = profileEnvironment(path.join(root, 'two'), inherited);
  assert.equal(one.Path, inherited.Path); assert.equal(one.SystemRoot, inherited.SystemRoot);
  assert.doesNotMatch(JSON.stringify(one), /secret-|real-|existing-session/);
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'CODEX_HOME', 'GROK_HOME', 'KIMI_CODE_HOME', 'KIMI_SHARE_DIR', 'MIMOCODE_HOME']) {
    assert.notEqual(one[key], two[key], key); assert.ok(one[key].startsWith(path.join(root, 'one')), key);
  }
  assert.equal(inherited.META_API_KEY, 'secret-meta');
});

test('four Claude accounts route to independent stores, report status and survive restart', async t => {
  const h = await serverFixture(t);
  const third = await h.add('claude', 'Personal'), fourth = await h.add('claude', 'Work');
  const status = await (await h.api('status')).json();
  assert.equal(status.providers.filter(provider => provider.provider === 'claude').length, 4);
  assert.equal(status.catalog.length, 7);
  assert.doesNotMatch(JSON.stringify(status), /tokenPath|profilesDir|settings|\.json/);
  for (const connection of [third, fourth]) {
    assert.equal((await h.chat(new URL(connection.proxyUrl).pathname)).status, 200);
    const request = h.requests.at(-1);
    assert.equal(request.options.accountId, connection.id);
    assert.equal(request.options.fallbackToClaudeCode, false);
    assert.ok(request.options.oauthManager.tokenPath.startsWith(h.registry.profileDir(connection.id)));
  }
  const activity = await (await h.api('activity')).json();
  assert.deepEqual(activity.requests.map(request => request.providerId), [fourth.id, third.id]);
  const restarted = createConnectionRegistry({ filename: h.filename, profilesDir: h.profilesDir });
  assert.equal(connectionPath(restarted.get(third.id)), new URL(third.proxyUrl).pathname);
});

test('OAuth callbacks cannot cross accounts; removing a pending login cannot resurrect credentials', async t => {
  const h = await serverFixture(t);
  const a = await h.add('claude'), b = await h.add('claude');
  await h.api('status');
  let resolveExchange;
  h.accounts[a.id].manager.exchangeCodeForTokens = () => new Promise(resolve => { resolveExchange = resolve; });
  h.accounts[b.id].manager.exchangeCodeForTokens = async () => ({ access_token: 'synthetic-b', refresh_token: 'synthetic-refresh', expires_in: 3600 });
  const loginA = await (await h.api(`providers/${a.id}/login`, {})).json();
  const loginB = await (await h.api(`providers/${b.id}/login`, {})).json();
  const callback = (url, state) => fetch(h.base + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: 'synthetic-code', state }) });
  assert.equal((await callback(loginB.callbackPath, loginA.state)).status, 400);
  assert.equal((await callback(loginB.callbackPath, loginB.state)).status, 200);
  const pending = callback(loginA.callbackPath, loginA.state);
  while (!resolveExchange) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal((await h.api(`providers/${a.id}/remove`, {})).status, 200);
  resolveExchange({ access_token: 'synthetic-a', refresh_token: 'synthetic-refresh', expires_in: 3600 });
  assert.equal((await pending).status, 409);
  assert.equal(fs.existsSync(path.join(h.registry.profileDir(a.id), 'oauth', 'tokens.json')), false);
  assert.equal(h.accounts[b.id].manager.isAuthenticated(), true);
  assert.equal((await h.chat(new URL(a.proxyUrl).pathname)).status, 404);
  assert.equal((await callback(loginA.callbackPath, loginA.state)).status, 404);
  assert.equal((await h.chat('/v1')).status, 200);
});

test('CLIs supporting independent accounts use matching private profiles for login, status and requests', async t => {
  const h = await serverFixture(t);
  for (const provider of CATALOG.filter(provider => provider.kind === 'cli' && provider.independentAccounts)) {
    const siblings = [await h.add(provider.id), await h.add(provider.id)];
    const homes = [];
    for (const connection of siblings) {
      assert.equal((await h.api(`providers/${connection.id}/login`, {})).status, 200);
      assert.equal((await h.chat(new URL(connection.proxyUrl).pathname)).status, 200);
      const login = h.logins.at(-1), request = h.requests.at(-1);
      assert.equal(login.provider, provider.id); assert.equal(request.provider, provider.id);
      assert.equal(login.env, request.options.process.env);
      assert.equal(login.homeDir, request.options.os.homedir());
      assert.equal(login.isolated, true); assert.ok(fs.existsSync(login.homeDir));
      homes.push(login.homeDir);
      if (provider.id === 'codex') assert.ok(request.options.config.codex_args.includes('cli_auth_credentials_store="file"'));
    }
    assert.notEqual(homes[0], homes[1]);
  }
});

test('Argon explicitly remains a single system account and cannot silently impersonate separate subscriptions', async t => {
  const h = await serverFixture(t);
  assert.equal(h.registry.catalog().find(provider => provider.id === 'argon').canAdd, false);
  assert.equal((await h.api('connections', { provider: 'argon' })).status, 409);
  await h.api('providers/argon/remove', {});
  assert.equal(h.registry.catalog().find(provider => provider.id === 'argon').canAdd, true);
  const connection = await h.add('argon');
  assert.equal(connection.independentAccounts, false);
  assert.equal((await h.chat(new URL(connection.proxyUrl).pathname)).status, 200);
  assert.equal(h.requests.at(-1).options.process.env, process.env);
  assert.equal((await h.api('connections', { provider: 'argon' })).status, 409);
});

test('Current Gemini selections persist and reach the next request on original and re-added Antigravity connections', async t => {
  const h = await serverFixture(t);
  const selection = async id => (await (await h.api('status')).json()).providers.find(p => p.id === id).modelSelection;
  const original = await selection('argon');
  assert.equal(original.selected, 'gemini-4-hydrogen-medium');
  assert.deepEqual(original.options.filter(o => o.id.startsWith('gemini-helium-')).map(o => o.id).sort(),
    ['gemini-helium-high', 'gemini-helium-low', 'gemini-helium-medium', 'gemini-helium-xhigh']);
  for (const { id: model } of original.options) {
    assert.equal((await h.api('providers/argon/model', { model })).status, 200);
    assert.equal((await h.chat('/v1/argon')).status, 200);
    assert.equal(h.requests.at(-1).options.config.argon_model, model);
    assert.equal(require('./Config').loadConfig(path.join(h.root, 'config.txt'), {}).argon_model, model);
  }
  await h.api('providers/argon/remove', {});
  const added = await h.add('argon', 'My Gemini account');
  const route = new URL(added.proxyUrl).pathname;
  await h.chat(route);
  const model = 'gemini-4-neon-xhigh';
  assert.equal((await h.api(`providers/${added.id}/model`, { model })).status, 200);
  assert.equal((await h.api(`providers/${added.id}/model`, { model: 'unknown' })).status, 400);
  assert.equal((await selection(added.id)).selected, model);
  assert.equal((await h.chat(route)).status, 200);
  assert.equal(h.requests.at(-1).options.config.argon_model, model);
  assert.equal(createConnectionRegistry({ filename: h.filename }).get(added.id).settings.model, model);
});

test('Antigravity refresh respects the CLI list and keeps the saved Helium selection if discovery goes offline', async t => {
  const model = 'gemini-helium-xhigh';
  const options = [{ id: model, label: 'Gemini Helium (XHigh)' }];
  let offline = false;
  const h = await serverFixture(t, {}, { async discoverModels(provider) {
    assert.equal(provider, 'argon');
    if (offline) throw Error('CLI offline');
    return options;
  } });
  await h.api('providers/argon/remove', {});
  const added = await h.add('argon');
  const route = 'providers/' + added.id;
  const live = (await (await h.api(route + '/catalog', {})).json()).modelSelection;
  assert.equal(live.catalogSource, 'cli');
  assert.deepEqual(live.options, options);
  assert.equal((await h.api(route + '/model', { model: 'gemini-helium-high' })).status, 400);
  assert.equal((await h.api(route + '/model', { model })).status, 200);
  offline = true;
  assert.equal((await h.api(route + '/catalog', {})).status, 502);
  const fallback = (await (await h.api('status')).json()).providers.find(p => p.id === added.id).modelSelection;
  assert.equal(fallback.catalogSource, 'built-in');
  assert.equal(fallback.selected, model);
  assert.equal(createConnectionRegistry({ filename: h.filename }).get(added.id).settings.model, model);
  assert.equal((await h.chat(new URL(added.proxyUrl).pathname)).status, 200);
  assert.equal(h.requests.at(-1).options.config.argon_model, model);
});

test('CLI model catalogs and saved effort belong to the account making the query', async t => {
  const live = [{ id: 'live-model', label: 'Synthetic model', efforts: ['medium', 'max'], defaultEffort: 'medium' }];
  let queriedHome;
  let failCatalog = false;
  const h = await serverFixture(t, {}, { async discoverModels(provider, runtime) {
    queriedHome = runtime.home;
    if (failCatalog) throw Error('CLI offline');
    return provider === 'muse' ? [{ id: 'muse-wonder-full', label: 'Muse Wonder Full' }] : live;
  } });
  const a = await h.add('codex'), b = await h.add('codex');
  const route = 'providers/' + a.id;
  assert.equal((await h.api(route + '/catalog', {})).status, 200);
  assert.equal(queriedHome, h.registry.profileDir(a.id));
  assert.equal((await h.api(route + '/model', { model: 'live-model', effort: 'max' })).status, 200);
  assert.equal((await h.api(route + '/model', { model: 'live-model', effort: 'ultra' })).status, 400);
  assert.equal((await h.api('providers/' + b.id + '/model', { model: 'live-model' })).status, 400);
  await h.chat(new URL(a.proxyUrl).pathname);
  assert.equal(h.requests.at(-1).options.config.codex_effort, 'max');
  assert.deepEqual(createConnectionRegistry({ filename: h.filename }).get(a.id).settings, { model: 'live-model', effort: 'max' });
  const codex = (await (await h.api('status')).json()).providers.find(p => p.id === 'codex').modelSelection;
  assert.deepEqual(codex.options.find(o => o.id === 'gpt-6.3-astra').efforts,
    ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
  for (const model of ['gpt-6.1-sol', 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.3-astra']) {
    assert.equal((await h.api('providers/codex/model', { model, effort: 'ultra' })).status, 200);
    const disk = require('./Config').loadConfig(path.join(h.root, 'config.txt'), {});
    assert.equal(disk.codex_model, model);
    assert.equal(disk.codex_effort, 'ultra');
    await h.chat('/v1/codex');
    assert.equal(h.requests.at(-1).options.config.codex_model, model);
    assert.equal(h.requests.at(-1).options.config.codex_effort, 'ultra');
  }
  assert.equal((await h.api('providers/muse/model', { model: 'muse-wonder-full' })).status, 400);
  await h.api('providers/muse/catalog', {});
  assert.equal((await h.api('providers/muse/model', { model: 'muse-wonder-full' })).status, 200);
  await h.chat('/v1/muse');
  assert.equal(h.requests.at(-1).options.config.muse_model, 'muse-wonder-full');
  assert.equal((await h.api('providers/muse/model', { model: 'cli-default' })).status, 200);
  await h.chat('/v1/muse');
  assert.equal(h.requests.at(-1).options.config.muse_model, '');
  failCatalog = true;
  assert.equal((await h.api('providers/muse/catalog', {})).status, 502);
  assert.equal((await h.api('providers/muse/model', { model: 'muse-wonder-full' })).status, 400);
  assert.equal(require('./Config').parseConfig('muse_model=  # use the CLI default').muse_model, '');
  assert.equal((await h.api('providers/argon/model', { model: 'gemini-4-hydrogen-medium' })).status, 200);
  await h.chat('/v1/argon');
  assert.equal(h.requests.at(-1).options.config.argon_model, 'gemini-4-hydrogen-medium');
});

test('Fable 5.2 explains incompatible settings on Claude routes only', async t => {
  const h = await serverFixture(t);
  const send = (route, settings) => fetch(h.base + route + '/messages', { method: 'POST',
    body: JSON.stringify({ model: 'claude-fable-5-2', messages: [{ role: 'user', content: 'Hi' }], ...settings }) });
  for (const settings of [{ thinking: { type: 'enabled', budget_tokens: 800 } }, { thinking: { type: 'disabled' } }, { tool_choice: { type: 'any' } }]) {
    const result = await send('/v1/claude2', settings);
    assert.equal(result.status, 400);
    assert.match((await result.json()).error.message, /Fable 5.2/);
  }
  assert.equal(h.requests.length, 0);
  assert.equal((await send('/v1', { thinking: { type: 'adaptive' } })).status, 200);
  assert.equal((await send('/v1/kimi', { thinking: { type: 'enabled', budget_tokens: 800 } })).status, 200);
});

test('MiMo model changes persist per connection and never alter another account or legacy config', async t => {
  const h = await serverFixture(t);
  const a = await h.add('mimo'), b = await h.add('mimo');
  assert.equal((await h.api(`providers/${a.id}/model`, { model: 'xiaomi/mimo-v2.6-flash' })).status, 200);
  const status = await (await h.api('status')).json();
  assert.equal(status.providers.find(provider => provider.id === a.id).modelSelection.selected, 'xiaomi/mimo-v2.6-flash');
  for (const id of [b.id, 'mimo']) assert.equal(status.providers.find(provider => provider.id === id).modelSelection.selected, 'xiaomi/mimo-v2.6-pro');
  assert.equal(createConnectionRegistry({ filename: h.filename }).get(a.id).settings.model, 'xiaomi/mimo-v2.6-flash');
  assert.equal((await h.api(`providers/${a.id}/model`, { model: 'ultraspeed' })).status, 400);
});

test('Kimi dropdown saves per account, routes new requests immediately and preserves fixed K3 URLs', async t => {
  const h = await serverFixture(t);
  const a = await h.add('kimi'), b = await h.add('kimi');
  const aPath = new URL(a.proxyUrl).pathname, bPath = new URL(b.proxyUrl).pathname;
  // Warm both runtimes before changing models so stale handler config is caught.
  for (const route of [aPath, bPath, '/v1/kimi']) {
    assert.equal((await h.chat(route)).status, 200);
    assert.equal(h.requests.at(-1).model, 'kimi-code/k3-256k');
  }
  assert.equal((await h.api(`providers/${a.id}/model`, { model: 'kimi-code/k3.1-pro' })).status, 200);
  assert.equal((await h.api('providers/kimi/model', { model: 'kimi-code/k3.1-pro-highspeed' })).status, 200);
  const status = await (await h.api('status')).json();
  assert.equal(status.providers.find(p => p.id === a.id).modelSelection.selected, 'kimi-code/k3.1-pro');
  assert.equal(status.providers.find(p => p.id === b.id).modelSelection.selected, 'kimi-code/k3-256k');
  assert.equal(status.providers.find(p => p.id === 'kimi').modelSelection.selected, 'kimi-code/k3.1-pro-highspeed');
  assert.equal(createConnectionRegistry({ filename: h.filename }).get(a.id).settings.model, 'kimi-code/k3.1-pro');
  assert.equal(require('./Config').loadConfig(path.join(h.root, 'config.txt'), {}).kimi_model, 'kimi-code/k3.1-pro-highspeed');
  for (const [route, model] of [
    [aPath, 'kimi-code/k3.1-pro'], [bPath, 'kimi-code/k3-256k'],
    ['/v1/kimi', 'kimi-code/k3.1-pro-highspeed'],
    [aPath + '/kimi-256k', 'kimi-code/k3-256k'], [aPath + '/kimi-1m', 'kimi-code/k3'],
    ['/v1/kimi-256k', 'kimi-code/k3-256k'], ['/v1/kimi-1m', 'kimi-code/k3']
  ]) {
    assert.equal((await h.chat(route)).status, 200, route);
    assert.equal(h.requests.at(-1).model, model, route);
  }
  for (const model of ['k3.1', 'kimi-code/k3.1', 'xiaomi/mimo-v2.6-pro']) {
    assert.equal((await h.api(`providers/${a.id}/model`, { model })).status, 400);
  }
  assert.equal(h.registry.get(a.id).settings.model, 'kimi-code/k3.1-pro');
});

test('connection mutations require local same-origin requests, the dashboard header and proxy key', async t => {
  const h = await serverFixture(t, { proxy_api_key: 'synthetic-key' });
  assert.equal((await h.api('connections', { provider: 'claude' })).status, 401);
  assert.equal((await h.api('connections', { provider: 'claude' }, { 'X-Proxy-Key': 'synthetic-key', Origin: 'https://example.com' })).status, 403);
  assert.equal((await h.api('connections', { provider: 'claude' }, { 'X-Proxy-Key': 'synthetic-key', 'X-Dashboard-Request': '' })).status, 403);
  assert.equal((await h.api('connections', { provider: '../claude' }, { 'X-Proxy-Key': 'synthetic-key' })).status, 400);
  assert.equal((await h.api('connections', { provider: 'claude' }, { 'X-Proxy-Key': 'synthetic-key' })).status, 201);
  assert.equal((await h.api('providers/claude1/remove', {}, { 'X-Proxy-Key': 'synthetic-key', Origin: 'https://example.com' })).status, 403);
  assert.equal(h.registry.list().length, 9);
});

test('removing legacy connections disables their reserved URLs without redirecting to a different account', async t => {
  const h = await serverFixture(t);
  for (const id of ['claude2', 'kimi', 'grok', 'codex', 'argon', 'mimo', 'muse']) {
    await h.api(`providers/${id}/remove`, {});
    assert.equal((await h.chat(`/v1/${id}`)).status, 404);
  }
  assert.equal((await h.chat('/v1/kimi-1m')).status, 404);
  assert.equal((await h.chat('/v1')).status, 200);
  await h.api('providers/claude1/remove', {});
  assert.equal((await h.chat('/v1')).status, 404);
  assert.equal((await h.chat('/v1/pyrite')).status, 404);
  assert.deepEqual((await (await h.api('status')).json()).providers, []);
});
