const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createProfileIdentity, createCliIdentity, emailIdentity } = require('./AccountIdentity');
const { OAuthManager } = require('./OAuthManager');

const unknown = { email: null, source: 'unavailable' };
const jwt = email => `header.${Buffer.from(JSON.stringify({ email, secret: 'not-for-browser' })).toString('base64url')}.signature`;
function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'proxy-identity-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = {};
  const file = id => path.join(home, id, 'auth.json');
  const write = (id, data) => { fs.mkdirSync(path.dirname(file(id)), { recursive: true }); fs.writeFileSync(file(id), JSON.stringify(data)); };
  const make = options => createCliIdentity({ fs, path, home, environment: name => env[name] || '',
    credentialFiles: id => [file(id)], fetch: async () => assert.fail('Unexpected network request'), ...options });
  return { home, env, file, write, make };
}

test('profile lookup uses the fixed provider endpoint and returns only email metadata', async () => {
  const calls = [];
  const profile = createProfileIdentity({ fetch: async (url, options) => {
    calls.push({ url, options });
    return Response.json({ account: { email: 'claude@example.com', uuid: 'private-id' }, email: 'kimi@example.com', access_token: 'private-token' });
  } });
  assert.deepEqual(await profile('claude', 'synthetic-access'), { email: 'claude@example.com', source: 'profile' });
  assert.deepEqual(await profile('kimi', 'synthetic-kimi'), { email: 'kimi@example.com', source: 'profile' });
  assert.equal(calls[0].url, 'https://api.anthropic.com/api/oauth/profile');
  assert.equal(calls[1].url, 'https://api.kimi.com/coding/v1/me');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer synthetic-access');
  assert.equal(calls[0].options.redirect, 'error');
  assert.deepEqual(await profile('https://untrusted.example', 'synthetic-access'), unknown);
  assert.equal(calls.length, 2);
});

test('lookups coalesce, cache successes, invalidate on token changes, and clear old emails after failed forced checks', async () => {
  let calls = 0, time = 0, reject = false;
  const profile = createProfileIdentity({ now: () => time, fetch: async () => {
    calls++;
    return reject ? new Response('', { status: 401 }) : Response.json({ email: `user${calls}@example.com` });
  } });
  const first = await Promise.all([profile('kimi', 'a'), profile('kimi', 'a', { force: true })]);
  assert.equal(calls, 1);
  assert.deepEqual(first[0], first[1]);
  assert.deepEqual(await profile('kimi', 'a'), first[0]);
  assert.equal((await profile('kimi', 'b')).email, 'user2@example.com');
  reject = true;
  assert.deepEqual(await profile('kimi', 'b', { force: true }), unknown);
  assert.deepEqual(await profile('kimi', 'b'), unknown);
  assert.equal(calls, 3);
  time += 15001;
  await profile('kimi', 'b');
  assert.equal(calls, 4);
  reject = false;
  time += 15001;
  await profile('kimi', 'b');
  time += 300001;
  await profile('kimi', 'b');
  assert.equal(calls, 6);
});

test('a stalled profile request is bounded and aborted', async () => {
  let signal;
  const profile = createProfileIdentity({ timeoutMs: 10, fetch: async (url, options) => {
    signal = options.signal;
    return new Promise(() => {});
  } });
  assert.deepEqual(await profile('kimi', 'synthetic'), unknown);
  assert.equal(signal.aborted, true);
});

test('malformed, oversized, redirected and missing-email responses never expose raw data', async () => {
  for (const response of [
    new Response('not json'), new Response('x'.repeat(256 * 1024 + 1)),
    new Response('', { status: 302, headers: { Location: 'https://untrusted.example' } }),
    Response.json({ email: '<script>@example.com', access_token: 'secret' }), Response.json({ phone: 'private' })
  ]) {
    const profile = createProfileIdentity({ fetch: async () => response });
    assert.deepEqual(await profile('kimi', 'synthetic'), unknown);
  }
  for (const email of [null, 123, '', 'not-an-email', 'a\nb@example.com', '<img>@example.com', 'x'.repeat(255) + '@example.com']) {
    assert.deepEqual(emailIdentity(email, 'profile'), unknown);
  }
});

test('Codex uses only the selected connection profile and API keys do not inherit its saved email', async t => {
  const a = fixture(t), b = fixture(t);
  a.write('codex', { auth_mode: 'chatgpt', tokens: { id_token: jwt('first@example.com'), access_token: 'private' } });
  b.write('codex', { auth_mode: 'chatgpt', tokens: { id_token: jwt('second@example.com') } });
  const first = a.make(), second = b.make();
  assert.deepEqual(await first('codex'), { email: 'first@example.com', source: 'saved_sign_in' });
  assert.equal((await second('codex')).email, 'second@example.com');
  a.env.OPENAI_API_KEY = 'private';
  assert.deepEqual(await first('codex'), { email: null, source: 'api_key' });
  delete a.env.OPENAI_API_KEY;
  a.env.OPENAI_FEDERATION_RULE_ID = 'workload';
  assert.deepEqual(await first('codex'), unknown);
  delete a.env.OPENAI_FEDERATION_RULE_ID;
  a.write('codex', { tokens: { id_token: 'malformed' } });
  assert.deepEqual(await first('codex'), unknown);
  fs.unlinkSync(a.file('codex'));
  assert.deepEqual(await first('codex'), unknown);
  assert.equal((await second('codex')).email, 'second@example.com');
});

test('Kimi discards an in-flight email after a credential switch and rejects custom profile destinations', async t => {
  const h = fixture(t);
  h.write('kimi', { access_token: 'first' });
  let complete, calls = 0;
  const identity = h.make({ fetch: async () => { calls++; return new Promise(resolve => { complete = resolve; }); } });
  const pending = identity('kimi');
  h.write('kimi', { access_token: 'second' });
  complete(Response.json({ email: 'first@example.com' }));
  assert.deepEqual(await pending, unknown);
  h.env.KIMI_CODE_BASE_URL = 'https://custom.example/coding/v1';
  assert.deepEqual(await identity('kimi'), unknown);
  h.env.KIMI_API_KEY = 'private';
  assert.deepEqual(await identity('kimi'), { email: null, source: 'api_key' });
  assert.equal(calls, 1);
});

test('Kimi does not fall back to a different account when the preferred credential file is malformed', async t => {
  const h = fixture(t);
  h.write('kimi', { access_token: 'private' });
  const primary = path.join(h.home, 'broken.json');
  fs.writeFileSync(primary, '{');
  const identity = h.make({ credentialFiles: () => [primary, h.file('kimi')] });
  assert.deepEqual(await identity('kimi'), unknown);
});

test('Antigravity only displays anchored sign-in records from its latest native log', async t => {
  const h = fixture(t);
  const directory = path.join(h.home, '.gemini', 'antigravity-cli', 'log');
  fs.mkdirSync(directory, { recursive: true });
  const log = path.join(directory, 'cli-20261201_120000.log');
  const line = email => `I1201 12:00:00.123456       1 server_oauth.go:226] OAuth: authenticated successfully as ${email}\n`;
  fs.writeFileSync(log, line('first@example.com') + 'User prompt: somebody@example.com\n');
  const identity = h.make();
  assert.deepEqual(await identity('argon'), { email: 'first@example.com', source: 'last_sign_in' });
  fs.appendFileSync(log, line('second@example.com'));
  assert.equal((await identity('argon')).email, 'second@example.com');
  fs.appendFileSync(log, 'I1201 12:01:00.123456       1 server_oauth.go:250] signed out\n');
  assert.deepEqual(await identity('argon'), unknown);
  fs.writeFileSync(path.join(directory, 'cli-20261202_120000.log'), 'Startup without a confirmed account\n');
  assert.deepEqual(await identity('argon'), unknown);
  fs.writeFileSync(path.join(directory, 'cli-20261202_120000.log'), line('third@example.com') + 'x'.repeat(1024 * 1024));
  assert.deepEqual(await identity('argon'), unknown);
});

test('MiMo and environment API keys display the authentication type without inventing an email', async t => {
  const h = fixture(t), identity = h.make();
  h.write('mimo', { xiaomi: { type: 'api', key: 'private', metadata: { uid: 'private-id' } } });
  assert.deepEqual(await identity('mimo'), { email: null, source: 'api_key' });
  h.env.META_API_KEY = 'private';
  assert.deepEqual(await identity('muse'), { email: null, source: 'api_key' });
  assert.deepEqual(await identity('grok'), unknown);
});

test('Claude suppresses an old profile response after sign-out or a different account is saved', async t => {
  const h = fixture(t);
  let complete;
  const manager = new OAuthManager({ tokenPath: h.file('claude'), identityFetch: async () => new Promise(resolve => { complete = resolve; }) });
  const tokens = access_token => ({ access_token, refresh_token: 'synthetic-refresh', expires_at: Date.now() + 3600000 });
  manager.saveTokens(tokens('first'));
  const pending = manager.getIdentity();
  manager.saveTokens(tokens('second'));
  complete(Response.json({ account: { email: 'first@example.com' } }));
  assert.deepEqual(await pending, unknown);
  const next = manager.getIdentity();
  fs.writeFileSync(manager.signedOutPath, 'signed out');
  complete(Response.json({ account: { email: 'second@example.com' } }));
  assert.deepEqual(await next, unknown);
  assert.deepEqual(await manager.getIdentity(), unknown);
});
