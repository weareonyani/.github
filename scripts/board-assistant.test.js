const test = require('node:test');
const assert = require('node:assert/strict');
const { run, triageChanges, eligibleActions, validFollowups, MARKER } = require('./board-assistant');

const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (n) => new Date(Date.now() - n * DAY_MS).toISOString();
const today = new Date().toISOString().slice(0, 10);
const sprintStart = new Date(Date.now() - 2 * DAY_MS).toISOString().slice(0, 10);

const options = (names) => names.map((name) => ({ id: `opt-${name}`, name }));
const PROJECT = {
  organization: { projectV2: { id: 'P', fields: { nodes: [
    { id: 'F-Status', name: 'Status', options: options(['Backlog', 'Todo', 'In Progress', 'In Review', 'Blocked', 'Done']) },
    { id: 'F-Area', name: 'Area', options: options(['Backend', 'Frontend', 'Mobile', 'Website', 'Shortlinks', 'Infra / DevOps']) },
    { id: 'F-Priority', name: 'Priority', options: options(['P0', 'P1', 'P2', 'P3']) },
    { id: 'F-Size', name: 'Size', options: options(['XS', 'S', 'M', 'L', 'XL']) },
    { id: 'F-Sprint', name: 'Sprint', configuration: { iterations: [{ id: 'IT-now', title: 'Sprint 9', startDate: sprintStart, duration: 14 }] } },
  ] } } },
};

function issue({ id, repo = 'r_backend', number = 1, title = 'Thing', labels = [], assignees = [], updatedAt = daysAgo(0), createdAt = daysAgo(10), prs = [], state = 'OPEN' }) {
  return {
    __typename: 'Issue', id, title, url: `https://github.com/weareonyani/${repo}/issues/${number}`, state, body: 'Body text', createdAt, updatedAt, number,
    repository: { name: repo, owner: { login: 'weareonyani' } },
    labels: { nodes: labels.map((name) => ({ name })) },
    assignees: { nodes: assignees.map((login) => ({ login })) },
    closedByPullRequestsReferences: { nodes: prs.map((pr) => ({ headRefName: 'feat/x', isDraft: false, merged: false, updatedAt: daysAgo(1), repository: { name: repo }, url: 'pr-url', ...pr })) },
  };
}

function card(itemId, content, fields = {}) {
  const nodes = Object.entries(fields).map(([name, value]) => (name === 'Sprint' ? { iterationId: value, field: { name } } : { name: value, field: { name } }));
  return { id: itemId, content, fieldValues: { nodes } };
}

function harness({ cards = [], recent = [], comments = {}, digest = null, pinned = [] } = {}) {
  const writes = [];
  const logs = [];
  let summary = '';
  const github = {
    graphql: async (q, vars) => {
      if (q.includes('organization(login')) return PROJECT;
      if (q.includes('search(')) return { search: { nodes: recent } };
      if (q.includes('items(first')) return { node: { items: { pageInfo: { hasNextPage: false }, nodes: cards } } };
      if (q.includes('addProjectV2ItemById')) { writes.push({ kind: 'add', contentId: vars.contentId }); return { addProjectV2ItemById: { item: { id: `item-${vars.contentId}` } } }; }
      if (q.includes('updateProjectV2ItemFieldValue')) { writes.push({ kind: 'field', itemId: vars.itemId, fieldId: vars.fieldId, value: vars.value }); return {}; }
      throw new Error(`unexpected query ${q}`);
    },
    rest: { issues: {
      addLabels: async (a) => { writes.push({ kind: 'label', ...a }); },
      createComment: async (a) => { writes.push({ kind: 'comment', ...a }); },
      listComments: async ({ repo, issue_number }) => ({ data: comments[`${repo}#${issue_number}`] ?? [] }),
      update: async (a) => { writes.push({ kind: 'forbidden-update', ...a }); },
    } },
  };
  const state = { digest };
  const issuesApi = {
    rest: { issues: {
      listForRepo: async () => ({ data: state.digest ? [state.digest] : [] }),
      create: async (a) => { writes.push({ kind: 'digest-create', ...a }); state.digest = { number: 50, node_id: 'DIGEST', title: a.title, body: a.body }; return { data: state.digest }; },
      update: async (a) => { writes.push({ kind: 'digest-update', ...a }); state.digest.body = a.body; },
    } },
    graphql: async (q) => {
      if (q.includes('pinnedIssues')) return { repository: { pinnedIssues: { nodes: pinned.map((id) => ({ issue: { id } })) } } };
      if (q.includes('pinIssue')) { writes.push({ kind: 'pin' }); pinned.push('DIGEST'); return {}; }
      throw new Error('unexpected');
    },
  };
  const core = {
    info: (m) => logs.push(m),
    warning: (m) => logs.push(`warn: ${m}`),
    summary: { addRaw(t) { summary += t; return this; }, write: async () => {} },
  };
  const go = (opts) => run({ github, issuesApi, context: { repo: { owner: 'weareonyani', repo: '.github' } }, core, org: 'weareonyani', projectNumber: 1, ...opts });
  return { go, writes, logs, state, getSummary: () => summary };
}

function fakeClaude(answer) {
  const calls = [];
  return { calls, ask: async (req) => { calls.push(req); return typeof answer === 'function' ? answer(req) : answer; } };
}

const fieldWrites = (writes, itemId) => Object.fromEntries(
  writes.filter((w) => w.kind === 'field' && w.itemId === itemId).map((w) => [w.fieldId, w.value.singleSelectOptionId ?? w.value.iterationId]),
);

test('without Claude, triage still applies repo Area and current sprint and skips the rest quietly', async () => {
  const h = harness({ cards: [card('I1', issue({ id: 'C1' }), { Status: 'Backlog' })] });
  const result = await h.go({ mode: 'all', claude: null });
  assert.deepEqual(fieldWrites(h.writes, 'I1'), { 'F-Sprint': 'IT-now', 'F-Area': 'opt-Backend' });
  assert.equal(h.writes.some((w) => w.kind === 'label' || w.kind.startsWith('digest')), false);
  assert.equal(result.digest, null);
  assert.equal(h.logs.some((l) => l.startsWith('warn')), false);
});

test('triage fills only empty fields, keeps repo Area over Claude and validates options', async () => {
  const cards = [
    card('I1', issue({ id: 'C1', number: 1 }), { Status: 'Backlog', Priority: 'P1', Sprint: 'IT-now' }),
    card('I2', issue({ id: 'C2', number: 2, labels: ['type:bug'] }), { Status: 'Todo', Area: 'Frontend', Priority: 'P2', Size: 'S', Sprint: 'IT-now' }),
  ];
  const claude = fakeClaude({ issues: [{ key: 'r_backend#1', type: 'feature', area: 'Mobile', priority: 'P0', size: 'M', reason: 'new flow' }] });
  const h = harness({ cards });
  await h.go({ mode: 'triage', claude });
  assert.equal(claude.calls.length, 1);
  assert.match(claude.calls[0].prompt, /r_backend#1/);
  assert.doesNotMatch(claude.calls[0].prompt, /r_backend#2/);
  assert.deepEqual(fieldWrites(h.writes, 'I1'), { 'F-Area': 'opt-Backend', 'F-Size': 'opt-M' });
  assert.deepEqual(fieldWrites(h.writes, 'I2'), {});
  assert.deepEqual(h.writes.filter((w) => w.kind === 'label').map((w) => w.labels), [['type:feature']]);
});

test('invalid Claude values are ignored', () => {
  const project = { fields: Object.fromEntries(PROJECT.organization.projectV2.fields.nodes.map((f) => [f.name, f])) };
  const item = { repo: 'unknown_repo', area: null, priority: null, size: null, labels: [] };
  const out = triageChanges(project, item, { type: 'chore', area: 'Marketing', priority: 'P9', size: 'Huge', reason: 'x' });
  assert.deepEqual(out.fields, {});
  assert.equal(out.label, null);
  const ok = triageChanges(project, { ...item, labels: ['type:task'] }, { type: 'bug', area: 'Website', priority: 'P3', size: 'XS' });
  assert.deepEqual(ok.fields, { Area: 'Website', Priority: 'P3', Size: 'XS' });
  assert.equal(ok.label, null);
});

test('recent issues missing from the board are added, bookkeeping issues are not', async () => {
  const recent = [
    issue({ id: 'NEW', repo: 'r_frontend', number: 7, labels: ['type:bug'] }),
    issue({ id: 'C1' }),
    issue({ id: 'DIG', repo: '.github', number: 50, title: 'Board digest' }),
  ];
  const h = harness({ cards: [card('I1', issue({ id: 'C1' }), { Status: 'Backlog', Area: 'Backend', Priority: 'P2', Size: 'S', Sprint: 'IT-now' })], recent });
  await h.go({ mode: 'triage', claude: fakeClaude({ issues: [{ key: 'r_frontend#7', type: 'bug', area: 'Backend', priority: 'P2', size: 'S', reason: 'r' }] }) });
  assert.deepEqual(h.writes.filter((w) => w.kind === 'add').map((w) => w.contentId), ['NEW']);
  assert.deepEqual(fieldWrites(h.writes, 'item-NEW'), { 'F-Status': 'opt-Backlog', 'F-Sprint': 'IT-now', 'F-Area': 'opt-Frontend', 'F-Priority': 'opt-P2', 'F-Size': 'opt-S' });
});

test('eligible actions follow the deterministic rules', () => {
  const now = Date.now();
  const base = { owner: 'weareonyani', repo: 'r_backend', assignees: ['ann'] };
  const items = [
    { ...base, key: 'a', status: 'In Review', updatedAt: daysAgo(4), prs: [{ state: 'OPEN' }] },
    { ...base, key: 'b', status: 'In Review', updatedAt: daysAgo(1), prs: [{ state: 'CLOSED', merged: false }] },
    { ...base, key: 'c', status: 'In Progress', updatedAt: daysAgo(6), prs: [] },
    { ...base, key: 'd', status: 'Todo', updatedAt: daysAgo(0), prs: [{ state: 'OPEN', draft: false }] },
    { ...base, key: 'e', status: 'Blocked', updatedAt: daysAgo(8), prs: [] },
    { ...base, key: 'f', status: 'In Review', updatedAt: daysAgo(1), prs: [{ state: 'MERGED', merged: true }] },
    { ...base, key: 'g', status: 'Todo', updatedAt: daysAgo(0), prs: [{ state: 'OPEN', draft: true }] },
  ];
  const ids = [...eligibleActions(items, now).keys()].sort();
  assert.deepEqual(ids, ['comment:a', 'comment:c', 'comment:e', 'set_status:b', 'set_status:d']);
  const eligible = eligibleActions(items, now);
  const accepted = validFollowups([
    { action: 'close', key: 'a', status: '', message: 'x' },
    { action: 'set_status', key: 'b', status: 'Done', message: 'x' },
    { action: 'set_status', key: 'd', status: 'In Review', message: 'ok' },
    { action: 'comment', key: 'f', status: '', message: 'x' },
    { action: 'comment', key: 'a', status: '', message: 'Hey @bob \u2014 any update?' },
  ], eligible);
  assert.deepEqual(accepted.map((a) => `${a.action}:${a.item.key}`), ['set_status:d', 'comment:a']);
  assert.equal(accepted[1].message, 'Hey bob, any update?');
});

function staleCards(n) {
  return Array.from({ length: n }, (_, i) => card(`S${i}`, issue({ id: `SC${i}`, number: 100 + i, labels: ['type:task'], assignees: ['ann'], updatedAt: daysAgo(10) }), { Status: 'Blocked', Area: 'Backend', Priority: 'P2', Size: 'S', Sprint: 'IT-now' }));
}

function digestAnswer(n, extra = []) {
  return {
    digest: '### Counts\n\nAll good \u2014 mostly.',
    followups: [
      ...Array.from({ length: n }, (_, i) => ({ action: 'comment', key: `r_backend#${100 + i}`, status: '', message: 'Any update?' })),
      ...extra,
    ],
  };
}

test('follow-ups are capped at 10, skip recently nudged issues and mention the assignee', async () => {
  const comments = { 'r_backend#100': [{ body: `${MARKER}\nold`, created_at: daysAgo(1) }] };
  const h = harness({ cards: staleCards(14), comments });
  const result = await h.go({ mode: 'digest', claude: fakeClaude(digestAnswer(14, [{ action: 'close', key: 'r_backend#101', status: '', message: 'x' }])) });
  const posted = h.writes.filter((w) => w.kind === 'comment');
  assert.equal(posted.length, 10);
  assert.equal(result.digest.applied.length, 10);
  assert.equal(posted.some((c) => c.issue_number === 100), false);
  assert.ok(posted.every((c) => c.body.startsWith(`${MARKER}\n@ann Any update?`)));
  assert.equal(h.writes.some((w) => w.kind === 'forbidden-update'), false);
});

test('dry run writes nothing', async () => {
  const cards = [...staleCards(2), card('I1', issue({ id: 'C1', number: 1 }), { Status: 'Todo' })];
  const h = harness({ cards, recent: [issue({ id: 'NEW', repo: 'r_frontend', number: 7 })] });
  const claude = fakeClaude((req) => (req.schema.required.includes('digest')
    ? digestAnswer(2)
    : { issues: [{ key: 'r_backend#1', type: 'bug', area: 'Backend', priority: 'P1', size: 'S', reason: 'r' }] }));
  await h.go({ mode: 'all', dryRun: true, claude });
  assert.deepEqual(h.writes, []);
  assert.ok(h.logs.some((l) => l.startsWith('[dry run] r_backend#100 comment')));
  assert.match(h.getSummary(), /Counts/);
});

test('digest issue is created and pinned once, then updated in place', async () => {
  const h = harness({ cards: staleCards(1) });
  const claude = fakeClaude(digestAnswer(0));
  await h.go({ mode: 'digest', claude });
  await h.go({ mode: 'digest', claude });
  const kinds = h.writes.map((w) => w.kind);
  assert.deepEqual(kinds, ['digest-create', 'pin', 'digest-update']);
  const created = h.writes[0];
  assert.equal(created.title, 'Board digest');
  assert.deepEqual(created.labels, ['type:task']);
  assert.match(created.body, /All good, mostly\./);
  assert.doesNotMatch(created.body, /[\u2013\u2014]/);
  assert.match(claude.calls[1].prompt, /All good, mostly/);
});

test('set_status follow-ups only move cards along the allowed transitions', async () => {
  const cards = [
    card('R1', issue({ id: 'X1', number: 1, labels: ['type:task'], prs: [{ number: 9, state: 'CLOSED', merged: false }] }), { Status: 'In Review', Area: 'Backend', Priority: 'P2', Size: 'S', Sprint: 'IT-now' }),
    card('R2', issue({ id: 'X2', number: 2, labels: ['type:task'], prs: [{ number: 10, state: 'OPEN' }] }), { Status: 'In Progress', Area: 'Backend', Priority: 'P2', Size: 'S', Sprint: 'IT-now' }),
    card('R3', issue({ id: 'X3', number: 3, labels: ['type:task'] }), { Status: 'Todo', Area: 'Backend', Priority: 'P2', Size: 'S', Sprint: 'IT-now' }),
  ];
  const h = harness({ cards });
  await h.go({ mode: 'digest', claude: fakeClaude({ digest: 'd', followups: [
    { action: 'set_status', key: 'r_backend#1', status: 'In Progress', message: 'closed' },
    { action: 'set_status', key: 'r_backend#2', status: 'In Review', message: 'open pr' },
    { action: 'set_status', key: 'r_backend#3', status: 'Done', message: 'nope' },
  ] }) });
  assert.deepEqual(fieldWrites(h.writes, 'R1'), { 'F-Status': 'opt-In Progress' });
  assert.deepEqual(fieldWrites(h.writes, 'R2'), { 'F-Status': 'opt-In Review' });
  assert.deepEqual(fieldWrites(h.writes, 'R3'), {});
});
