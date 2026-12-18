const API = 'https://api.anthropic.com';
const AUDIENCE = 'https://api.anthropic.com';
const API_VERSION = '2026-10-21';
const MODEL = 'claude-sonnet-5-5';
const MAX_TOKENS = 8000;

const ENV_KEYS = {
  federation_rule_id: 'ANTHROPIC_FEDERATION_RULE_ID',
  organization_id: 'ANTHROPIC_ORGANIZATION_ID',
  service_account_id: 'ANTHROPIC_SERVICE_ACCOUNT_ID',
  workspace_id: 'ANTHROPIC_WORKSPACE_ID',
};

async function anthropicToken(core, env, fetchImpl = globalThis.fetch) {
  const ids = {};
  const missing = [];
  for (const [field, key] of Object.entries(ENV_KEYS)) {
    if (env[key]) ids[field] = env[key];
    else missing.push(key);
  }
  if (missing.length) {
    core.warning(`Claude skipped: missing ${missing.join(', ')}`);
    return null;
  }
  try {
    const jwt = await core.getIDToken(AUDIENCE);
    core.setSecret(jwt);
    const response = await fetchImpl(`${API}/v1/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: jwt,
        ...ids,
      }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.access_token) {
      core.warning(`Claude skipped: token exchange failed (${response.status} ${data.error?.message ?? data.error ?? ''})`.trim());
      return null;
    }
    core.setSecret(data.access_token);
    return data.access_token;
  } catch (error) {
    core.warning(`Claude skipped: ${error.message}`);
    return null;
  }
}

async function askClaude({ token, system, prompt, schema, fetchImpl = globalThis.fetch, core }) {
  try {
    const response = await fetchImpl(`${API}/v1/messages`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'anthropic-version': API_VERSION,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: MAX_TOKENS,
        system,
        output_config: { format: { type: 'json_schema', schema } },
        messages: [{ role: 'user', content: prompt }],
      }),
    });
    const data = await response.json();
    if (!response.ok || data.type === 'error') {
      core?.warning(`Claude request failed: ${response.status} ${data.error?.message ?? ''}`.trim());
      return null;
    }
    const text = (data.content || []).find((block) => block.type === 'text');
    if (!text) return null;
    return JSON.parse(text.text);
  } catch (error) {
    core?.warning(`Claude request failed: ${error.message}`);
    return null;
  }
}

async function createClaude(core, env, fetchImpl = globalThis.fetch) {
  const token = await anthropicToken(core, env, fetchImpl);
  if (!token) return null;
  return { ask: (options) => askClaude({ token, fetchImpl, core, ...options }) };
}

module.exports = { anthropicToken, askClaude, createClaude, MODEL, API_VERSION };
