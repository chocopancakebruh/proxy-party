const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

function dashboard() {
  class Element {
    constructor() { this.dataset = {}; this.children = []; this.value = ''; }
    set innerHTML(value) { assert.fail('Account text must never be interpreted as HTML'); }
    append(...children) { this.children.push(...children); }
    setAttribute() {}
    addEventListener() {}
  }
  const elements = new Map();
  const document = { createElement: () => new Element(), addEventListener() {},
    getElementById(id) { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); } };
  const source = fs.readFileSync(path.join(__dirname, 'dashboard', 'app.js'), 'utf8');
  // Keep production rendering and event registration; replace only startup
  // network polling with access to the state used to exercise the card.
  const harness = source.replace(/  refreshStatus\(\);\r?\n  refreshActivity\(\);\r?\n\}\)\(\);\s*$/, `
    globalThis.view = { renderCard, updateCard, cards, providers,
      state(value) { statusStale = !!value.stale; activeAction = value.action || null; loginFlow = value.login || null; } };
  })();`);
  assert.notEqual(harness, source);
  const context = vm.createContext({ document, setInterval() {}, URL, AbortController });
  vm.runInContext(harness, context);
  const view = context.view;
  const provider = { id: 'account-1', provider: 'codex', label: 'Codex 1', kind: 'cli', state: 'saved',
    identity: { email: 'account@example.com', source: 'saved_sign_in' }, proxyUrl: 'http://localhost/v1' };
  view.renderCard(provider);
  view.providers.set(provider.id, provider);
  view.updateCard(provider.id);
  return { view, provider, card: view.cards.get(provider.id), update() { view.updateCard(provider.id); } };
}

test('cards display email as text, label historical sources, and handle missing email', () => {
  const h = dashboard();
  assert.equal(h.card.identityEmail.textContent, 'account@example.com');
  assert.equal(h.card.identityLabel.textContent, 'SAVED SIGN-IN');
  h.provider.identity = { email: 'last@example.com', source: 'last_sign_in' };
  h.update();
  assert.equal(h.card.identityLabel.textContent, 'LAST SIGN-IN');
  assert.match(h.card.identity.title, /current session has not been verified/);
  h.provider.identity = { email: '<img src=x onerror=alert(1)>@example.com', source: 'profile' };
  h.update();
  assert.equal(h.card.identityEmail.textContent, h.provider.identity.email);
  h.provider.identity = { email: null, source: 'api_key' };
  h.update();
  assert.equal(h.card.identityEmail.textContent, 'API key');
  h.provider.identity = null;
  h.update();
  assert.equal(h.card.identityEmail.textContent, 'Email unavailable');
});

test('stale status, sign-out and account switches do not leave the old email visible', () => {
  const h = dashboard();
  for (const state of [{ stale: true }, { action: { id: h.provider.id, action: 'logout' } }, { login: { id: h.provider.id } }]) {
    h.view.state(state); h.update();
    assert.doesNotMatch(h.card.identityEmail.textContent, /account@example.com/);
  }
  h.view.state({});
  h.provider.loginRunning = true; h.update();
  assert.equal(h.card.identityEmail.textContent, 'Checking sign-in…');
  h.provider.loginRunning = false;
  h.provider.state = 'missing'; h.update();
  assert.equal(h.card.identityEmail.textContent, 'Not signed in');
  h.provider.state = 'saved';
  h.provider.identity = { email: 'new@example.com', source: 'saved_sign_in' }; h.update();
  assert.equal(h.card.identityEmail.textContent, 'new@example.com');
});
