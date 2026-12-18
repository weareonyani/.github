const test = require('node:test');
const assert = require('node:assert/strict');
const { anthropicToken, askClaude, createClaude } = require('./claude');

const ENV = {
  ANTHROPIC_FEDERATION_RULE_ID: 'fdrl_1',
  ANTHROPIC_ORGANIZATION_ID: 'org_1',
  ANTHROPIC_SERVICE_ACCOUNT_ID: 'svac_1',
  ANTHROPIC_WORKSPACE_ID: 'wrkspc_1',
};

function fakeCore() {
  const core = { warnings: [], secrets: [], audiences: [] };
  core.warning = (m) => core.warnings.push(m);
  core.setSecret = (s) => core.secrets.push(s);
  core.getIDToken = async (aud) => { core.audiences.push(aud); return 'jwt-123'; };
  return core;
}

function respond(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

test('missing env skips quietly without requesting an OIDC token', async () => {
  const core = fakeCore();
  let called = false;
  const token = await anthropicToken(core, { ANTHROPIC_ORGANIZATION_ID: 'org_1' }, async () => { called = true; });
  assert.equal(token, null);
  assert.equal(called, false);
  assert.deepEqual(core.audiences, []);
  assert.match(core.warnings[0], /ANTHROPIC_FEDERATION_RULE_ID/);
  assert.equal(await createClaude(core, {}), null);
});

test('exchanges the GitHub OIDC token for an access token', async () => {
  const core = fakeCore();
  let sent;
  const token = await anthropicToken(core, ENV, async (url, init) => {
    sent = { url, body: JSON.parse(init.body) };
    return respond(200, { access_token: 'sk-access' });
  });
  assert.equal(token, 'sk-access');
  assert.deepEqual(core.audiences, ['https://api.anthropic.com']);
  assert.deepEqual(core.secrets, ['jwt-123', 'sk-access']);
  assert.equal(sent.url, 'https://api.anthropic.com/v1/oauth/token');
  assert.deepEqual(sent.body, {
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion: 'jwt-123',
    federation_rule_id: 'fdrl_1',
    organization_id: 'org_1',
    service_account_id: 'svac_1',
    workspace_id: 'wrkspc_1',
  });
});

test('failed exchange or network error returns null with a warning', async () => {
  const core = fakeCore();
  assert.equal(await anthropicToken(core, ENV, async () => respond(401, { error: { message: 'denied' } })), null);
  assert.equal(await anthropicToken(core, ENV, async () => { throw new Error('offline'); }), null);
  core.getIDToken = async () => { throw new Error('no id-token permission'); };
  assert.equal(await anthropicToken(core, ENV, async () => respond(200, { access_token: 'x' })), null);
  assert.equal(core.warnings.length, 3);
});

test('askClaude sends structured output request and parses JSON', async () => {
  let sent;
  const result = await askClaude({
    token: 'sk-access',
    system: 'sys',
    prompt: 'hi',
    schema: { type: 'object' },
    fetchImpl: async (url, init) => {
      sent = { url, headers: init.headers, body: JSON.parse(init.body) };
      return respond(200, { type: 'message', content: [{ type: 'text', text: '{"ok":true}' }] });
    },
  });
  assert.deepEqual(result, { ok: true });
  assert.equal(sent.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(sent.headers.authorization, 'Bearer sk-access');
  assert.equal(sent.headers['anthropic-version'], '2026-10-21');
  assert.equal(sent.body.model, 'claude-sonnet-5-5');
  assert.equal(sent.body.max_tokens, 8000);
  assert.deepEqual(sent.body.output_config, { format: { type: 'json_schema', schema: { type: 'object' } } });
  assert.deepEqual(sent.body.messages, [{ role: 'user', content: 'hi' }]);
  assert.equal(sent.body.system, 'sys');
});

test('askClaude returns null on API errors and bad JSON', async () => {
  const opts = { token: 't', system: 's', prompt: 'p', schema: {} };
  assert.equal(await askClaude({ ...opts, fetchImpl: async () => respond(500, { type: 'error', error: { message: 'boom' } }) }), null);
  assert.equal(await askClaude({ ...opts, fetchImpl: async () => respond(200, { content: [{ type: 'text', text: 'not json' }] }) }), null);
  assert.equal(await askClaude({ ...opts, fetchImpl: async () => respond(200, { content: [] }) }), null);
  assert.equal(await askClaude({ ...opts, fetchImpl: async () => { throw new Error('offline'); } }), null);
});
