const crypto = require('node:crypto');
const filesystem = require('node:fs');

const UNKNOWN = Object.freeze({ email: null, source: 'unavailable' });
const API_KEY = Object.freeze({ email: null, source: 'api_key' });
const MAX_BYTES = 256 * 1024;
const PROFILE_URLS = Object.freeze({
  claude: 'https://api.anthropic.com/api/oauth/profile',
  kimi: 'https://api.kimi.com/coding/v1/me',
  kimiGlobal: 'https://api.kimi.ai/coding/v1/me'
});

function emailIdentity(value, source) {
  if (typeof value !== 'string') return UNKNOWN;
  const email = value.trim();
  return email.length <= 254 && /^[^\s<>"\x00-\x1f\x7f@]+@[^\s<>"\x00-\x1f\x7f@]+\.[^\s<>"\x00-\x1f\x7f@]+$/.test(email)
    ? { email, source } : UNKNOWN;
}

function readText(fs, filename, limit = MAX_BYTES) {
  try {
    const stat = fs.statSync(filename);
    if (!stat.isFile() || !Number.isFinite(stat.size) || stat.size > limit) return null;
    // Bound the read even if another process grows the file after stat.
    const fd = fs.openSync(filename, 'r');
    try {
      const buffer = Buffer.alloc(limit + 1);
      const size = fs.readSync(fd, buffer, 0, buffer.length, 0);
      return size <= limit ? buffer.toString('utf8', 0, size) : null;
    } finally { fs.closeSync(fd); }
  } catch { return null; }
}

function readJson(fs, filename) {
  try { return JSON.parse(readText(fs, filename)); } catch { return null; }
}

// Profile requests only go to fixed provider endpoints, never custom hosts or
// redirects. Only the email survives parsing; tokens and raw responses stay here.
function createProfileIdentity({ fetch: fetchProfile = globalThis.fetch, now = Date.now, timeoutMs = 3000 } = {}) {
  let cache;
  return async function profile(provider, token, { force = false } = {}) {
    const url = PROFILE_URLS[provider];
    if (!url || typeof token !== 'string' || !token.trim() || /[\r\n]/.test(token)) return UNKNOWN;
    const key = crypto.createHash('sha256').update(url).update(token).digest('hex');
    if (cache?.key === key && (cache.pending || (!force && cache.until > now()))) return cache.promise;
    const entry = { key, pending: true };
    cache = entry;
    entry.promise = (async () => {
      const controller = new AbortController();
      let timer, response;
      const deadline = new Promise(resolve => {
        timer = setTimeout(() => { controller.abort(); resolve(UNKNOWN); }, timeoutMs);
      });
      const lookup = async () => {
        try {
          response = await fetchProfile(url, { method: 'GET', redirect: 'error', signal: controller.signal,
            headers: { Authorization: `Bearer ${token}`, Accept: 'application/json',
              ...(provider === 'claude' ? { 'anthropic-beta': 'oauth-2025-04-20' } : {}) } });
          if (!response.ok || !response.body) { await response.body?.cancel(); return UNKNOWN; }
          const chunks = [];
          let bytes = 0;
          for await (const chunk of response.body) {
            bytes += chunk.byteLength;
            if (bytes > MAX_BYTES) { controller.abort(); return UNKNOWN; }
            chunks.push(Buffer.from(chunk));
          }
          const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          return emailIdentity(provider === 'claude' ? data.account?.email : data.email, 'profile');
        } catch { return UNKNOWN; }
      };
      try {
        const result = await Promise.race([lookup(), deadline]);
        entry.until = now() + (result.email ? 300000 : 15000);
        return result;
      } finally { clearTimeout(timer); entry.pending = false; }
    })();
    return entry.promise;
  };
}

function createCliIdentity({ fs = filesystem, path, home, environment, credentialFiles, fetch, now } = {}) {
  const profile = createProfileIdentity({ fetch, now });
  let logCache;
  function credential(id) {
    for (const filename of credentialFiles(id)) {
      try {
        if (fs.statSync(filename).isFile()) return readJson(fs, filename);
      } catch (error) { if (error.code !== 'ENOENT') return null; }
    }
    return null;
  }
  function antigravity() {
    try {
      const directory = path.join(home, '.gemini', 'antigravity-cli', 'log');
      const name = fs.readdirSync(directory).filter(name => /^cli-\d{8}_\d{6}\.log$/.test(name)).sort().at(-1);
      if (!name) return UNKNOWN;
      const filename = path.join(directory, name);
      const stat = fs.statSync(filename);
      const key = `${name}:${stat.size}:${stat.mtimeMs}`;
      if (logCache?.key === key) return logCache.identity;
      const text = readText(fs, filename, 1024 * 1024);
      let identity = UNKNOWN;
      // This is historical sign-in metadata, not a live check of the keychain.
      for (const line of (text || '').split(/\r?\n/)) {
        const match = line.match(/^I\d{4} \d{2}:\d{2}:\d{2}\.\d+\s+\d+ server_oauth\.go:\d+\] OAuth: authenticated successfully as (\S+)\s*$/);
        if (match) identity = emailIdentity(match[1], 'last_sign_in');
        else if (/^[IWEF]\d{4} .*server_oauth\.go:\d+\].*(?:signed out|logged out|logout|authentication failed)/i.test(line)) identity = UNKNOWN;
      }
      logCache = { key, identity };
      return identity;
    } catch { return UNKNOWN; }
  }

  return async function identity(id, options = {}) {
    try {
      if (id === 'argon') return antigravity();
      if (id === 'codex' && (environment('OPENAI_FEDERATION_RULE_ID') || environment('OPENAI_IDENTITY_TOKEN_FILE'))) return UNKNOWN;
      const keyVariables = { codex: ['OPENAI_API_KEY'], kimi: ['KIMI_API_KEY', 'KIMI_MODEL_API_KEY', 'MOONSHOT_API_KEY'],
        grok: ['XAI_API_KEY'], muse: ['META_API_KEY'] };
      if ((keyVariables[id] || []).some(name => environment(name).trim())) return API_KEY;
      if (id === 'codex') {
        const auth = credential(id);
        if (auth?.auth_mode === 'apikey' || auth?.OPENAI_API_KEY) return API_KEY;
        const token = auth?.tokens?.id_token;
        if (typeof token !== 'string' || token.length > MAX_BYTES || token.split('.').length !== 3) return UNKNOWN;
        // Display-only metadata from this profile's saved sign-in, not JWT verification.
        return emailIdentity(JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')).email, 'saved_sign_in');
      }
      if (id === 'kimi') {
        const base = environment('KIMI_CODE_BASE_URL').replace(/\/+$/, '');
        const provider = !base || base === 'https://api.kimi.com/coding/v1' ? 'kimi'
          : base === 'https://api.kimi.ai/coding/v1' ? 'kimiGlobal' : null;
        if (!provider) return UNKNOWN;
        const token = credential(id)?.access_token;
        const result = await profile(provider, token, options);
        return credential(id)?.access_token === token ? result : UNKNOWN;
      }
      if (id === 'mimo') {
        let auth;
        try { auth = JSON.parse(environment('MIMOCODE_AUTH_CONTENT')); } catch { auth = credential(id); }
        return auth?.xiaomi?.type === 'api' && typeof auth.xiaomi.key === 'string' && auth.xiaomi.key.trim() ? API_KEY : UNKNOWN;
      }
      // Other CLIs do not expose a supported email field. Do not guess from
      // unrelated account files or treat an API key/UID as an email address.
      return UNKNOWN;
    } catch { return UNKNOWN; }
  };
}

module.exports = { UNKNOWN, createProfileIdentity, createCliIdentity, emailIdentity };
