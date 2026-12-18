const { STATUS, addItem, currentIteration, loadProject, setIteration, setSingleSelect } = require('./project-sync');

const DAY_MS = 24 * 60 * 60 * 1000;
const MARKER = '<!-- board-assistant -->';
const DIGEST_TITLE = 'Board digest';
const HEALTH_LABEL = 'board-health';
const TRIAGE_BATCH = 20;
const MAX_ACTIONS = 10;
const COMMENT_COOLDOWN_DAYS = 3;
const BODY_EXCERPT = 600;
const MESSAGE_LIMIT = 600;
const RELEASE_BRANCH = 'staging';
const TYPES = ['bug', 'feature', 'task'];
const TRIAGE_FIELDS = ['Area', 'Priority', 'Size'];

const REPO_AREAS = {
  r_backend: 'Backend',
  r_frontend: 'Frontend',
  r_website: 'Website',
  r_shortlinks: 'Shortlinks',
  reckot_mobile: 'Mobile',
  '.github': 'Infra / DevOps',
  zero_devops: 'Infra / DevOps',
};

const STALE_RULES = {
  [STATUS.inReview]: { days: 3, needsOpenPr: true, reason: 'In Review for 3+ days with its pull request still open' },
  [STATUS.inProgress]: { days: 5, needsNoPr: true, reason: 'In Progress for 5+ days with no linked pull request' },
  [STATUS.blocked]: { days: 7, reason: 'Blocked for 7+ days with no activity' },
};

const ISSUE_FIELDS = `
  id title url state body createdAt updatedAt number
  repository { name owner { login } }
  labels(first: 20) { nodes { name } }
  assignees(first: 10) { nodes { login } }
  closedByPullRequestsReferences(first: 10, includeClosedPrs: true) {
    nodes { number url state merged isDraft headRefName updatedAt repository { name } }
  }
`;

function clean(text) {
  return String(text ?? '').replace(/\s*[\u2013\u2014]\s*/g, ', ');
}

function typeLabel(labels) {
  return labels.find((name) => name.startsWith('type:')) || null;
}

function normalizeIssue(c) {
  return {
    contentId: c.id,
    key: `${c.repository.name}#${c.number}`,
    owner: c.repository.owner.login,
    repo: c.repository.name,
    number: c.number,
    title: c.title,
    url: c.url,
    body: c.body || '',
    open: c.state === 'OPEN',
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    labels: c.labels.nodes.map((l) => l.name),
    assignees: c.assignees.nodes.map((a) => a.login),
    prs: c.closedByPullRequestsReferences.nodes
      .filter((pr) => pr.headRefName !== RELEASE_BRANCH)
      .map((pr) => ({ number: pr.number, url: pr.url, repo: pr.repository.name, state: pr.state, merged: pr.merged, draft: pr.isDraft, updatedAt: pr.updatedAt })),
  };
}

function normalizeItem(node) {
  const values = {};
  for (const v of node.fieldValues.nodes) {
    if (v && v.field) values[v.field.name] = v;
  }
  return {
    ...normalizeIssue(node.content),
    id: node.id,
    status: values.Status?.name ?? null,
    area: values.Area?.name ?? null,
    priority: values.Priority?.name ?? null,
    size: values.Size?.name ?? null,
    sprint: values.Sprint?.iterationId ?? null,
  };
}

async function loadBoard(github, projectId) {
  const items = [];
  let after = null;
  do {
    const { node } = await github.graphql(
      `query($id: ID!, $after: String) {
        node(id: $id) {
          ... on ProjectV2 {
            items(first: 100, after: $after) {
              pageInfo { hasNextPage endCursor }
              nodes {
                id
                content { __typename ... on Issue { ${ISSUE_FIELDS} } }
                fieldValues(first: 20) {
                  nodes {
                    ... on ProjectV2ItemFieldSingleSelectValue { name field { ... on ProjectV2FieldCommon { name } } }
                    ... on ProjectV2ItemFieldIterationValue { iterationId field { ... on ProjectV2FieldCommon { name } } }
                  }
                }
              }
            }
          }
        }
      }`,
      { id: projectId, after },
    );
    const page = node.items;
    items.push(...page.nodes.filter((n) => n.content && n.content.__typename === 'Issue').map(normalizeItem));
    after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (after);
  return items;
}

async function recentIssues(github, org, since) {
  const { search } = await github.graphql(
    `query($q: String!) {
      search(query: $q, type: ISSUE, first: 50) { nodes { __typename ... on Issue { ${ISSUE_FIELDS} } } }
    }`,
    { q: `org:${org} is:issue is:open created:>=${since}` },
  );
  return search.nodes.filter((n) => n && n.__typename === 'Issue').map(normalizeIssue);
}

function isBookkeeping(issue, context) {
  return (
    issue.repo === context.repo.repo &&
    (issue.title === DIGEST_TITLE || issue.labels.includes(HEALTH_LABEL))
  );
}

function optionNames(project, fieldName) {
  return (project.fields[fieldName]?.options ?? []).map((o) => o.name);
}

function needsTriage(item) {
  return !item.area || !item.priority || !item.size || !typeLabel(item.labels);
}

function needsClaude(item) {
  return !item.priority || !item.size || !typeLabel(item.labels) || (!item.area && !REPO_AREAS[item.repo]);
}

function triageSchema(project) {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['issues'],
    properties: {
      issues: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['key', 'type', 'area', 'priority', 'size', 'reason'],
          properties: {
            key: { type: 'string' },
            type: { type: 'string', enum: TYPES },
            area: { type: 'string', enum: optionNames(project, 'Area') },
            priority: { type: 'string', enum: optionNames(project, 'Priority') },
            size: { type: 'string', enum: optionNames(project, 'Size') },
            reason: { type: 'string' },
          },
        },
      },
    },
  };
}

function triagePrompt(project, batch) {
  const issues = batch.map((i) => ({
    key: i.key,
    repo: i.repo,
    title: i.title,
    labels: i.labels,
    body: i.body.slice(0, BODY_EXCERPT),
  }));
  return [
    'Triage these issues from the Reckot GitHub project board.',
    `Area options: ${optionNames(project, 'Area').join(', ')}.`,
    'Priority: P0 production down or data loss, P1 broken core flow, P2 normal work, P3 nice to have.',
    'Size: XS under an hour, S half a day, M one to two days, L most of a week, XL more than a week.',
    'Type: bug for broken behaviour, feature for new user facing capability, task for everything else.',
    'Return one entry per issue with its key and a one line reason.',
    '',
    JSON.stringify(issues, null, 2),
  ].join('\n');
}

function validTriage(project, suggestion) {
  const pick = (fieldName, value) => (optionNames(project, fieldName).includes(value) ? value : null);
  return {
    Area: pick('Area', suggestion?.area),
    Priority: pick('Priority', suggestion?.priority),
    Size: pick('Size', suggestion?.size),
    type: TYPES.includes(suggestion?.type) ? suggestion.type : null,
    reason: clean(suggestion?.reason ?? '').slice(0, 200),
  };
}

function triageChanges(project, item, suggestion) {
  const valid = validTriage(project, suggestion);
  const current = { Area: item.area, Priority: item.priority, Size: item.size };
  const repoArea = REPO_AREAS[item.repo];
  const fields = {};
  if (!current.Area && repoArea && optionNames(project, 'Area').includes(repoArea)) fields.Area = repoArea;
  for (const name of TRIAGE_FIELDS) {
    if (!current[name] && !fields[name] && valid[name]) fields[name] = valid[name];
  }
  const label = !typeLabel(item.labels) && valid.type ? `type:${valid.type}` : null;
  return { fields, label, reason: valid.reason };
}

async function triage({ github, context, core, org, project, items, dryRun, claude }) {
  const today = new Date().toISOString().slice(0, 10);
  const sprint = currentIteration(project.fields.Sprint?.configuration?.iterations ?? [], today);
  const onBoard = new Set(items.map((i) => i.contentId));
  const since = new Date(Date.now() - DAY_MS).toISOString().slice(0, 19) + 'Z';

  const added = [];
  for (const issue of await recentIssues(github, org, since)) {
    if (onBoard.has(issue.contentId) || isBookkeeping(issue, context)) continue;
    const item = { ...issue, id: null, status: null, area: null, priority: null, size: null, sprint: null };
    core.info(`${item.key} added to the board`);
    if (!dryRun) {
      item.id = await addItem(github, project.id, issue.contentId);
      await setSingleSelect(github, project, item.id, 'Status', STATUS.backlog, core);
    }
    item.status = STATUS.backlog;
    onBoard.add(issue.contentId);
    added.push(item);
  }

  const open = [...items, ...added].filter((i) => i.open && !isBookkeeping(i, context));

  for (const item of open) {
    if (item.sprint || !sprint) continue;
    core.info(`${item.key} Sprint -> ${sprint.title}`);
    if (!dryRun && item.id) await setIteration(github, project, item.id, 'Sprint', sprint.id);
    item.sprint = sprint.id;
  }

  const pending = open.filter(needsTriage);
  const askFor = pending.filter(needsClaude).slice(0, TRIAGE_BATCH);
  const suggestions = new Map();
  if (askFor.length && claude) {
    const answer = await claude.ask({
      system: 'You triage GitHub issues for the Reckot engineering board. Answer only with the requested JSON.',
      prompt: triagePrompt(project, askFor),
      schema: triageSchema(project),
    });
    for (const s of answer?.issues ?? []) {
      if (s && typeof s.key === 'string') suggestions.set(s.key, s);
    }
  } else if (askFor.length) {
    core.info(`Claude unavailable, ${askFor.length} issues left for manual triage`);
  }

  const changed = [];
  for (const item of pending) {
    const { fields, label, reason } = triageChanges(project, item, suggestions.get(item.key));
    const names = Object.keys(fields);
    if (!names.length && !label) continue;
    core.info(`${item.key} ${[...names.map((n) => `${n}=${fields[n]}`), label].filter(Boolean).join(' ')}${reason ? ` (${reason})` : ''}`);
    if (!dryRun) {
      for (const name of names) {
        if (item.id) await setSingleSelect(github, project, item.id, name, fields[name], core);
      }
      if (label) {
        await github.rest.issues.addLabels({ owner: item.owner, repo: item.repo, issue_number: item.number, labels: [label] });
      }
    }
    changed.push({ key: item.key, fields, label });
  }
  core.info(`triage: added=${added.length} triaged=${changed.length} asked=${claude ? askFor.length : 0}`);
  return { added, changed };
}

function ageDays(iso, now) {
  return Math.floor((now - Date.parse(iso)) / DAY_MS);
}

function lastActivity(item) {
  return [item.updatedAt, ...item.prs.map((pr) => pr.updatedAt)].filter(Boolean).sort().pop();
}

function eligibleActions(items, now) {
  const actions = new Map();
  for (const item of items) {
    const openPrs = item.prs.filter((pr) => pr.state === 'OPEN');
    const age = ageDays(item.updatedAt, now);
    const rule = STALE_RULES[item.status];
    if (rule && age >= rule.days && (!rule.needsOpenPr || openPrs.length) && (!rule.needsNoPr || !openPrs.length)) {
      actions.set(`comment:${item.key}`, { action: 'comment', item, reason: rule.reason });
    }
    if (item.status === STATUS.inReview && item.prs.length && item.prs.every((pr) => pr.state === 'CLOSED' && !pr.merged)) {
      actions.set(`set_status:${item.key}`, { action: 'set_status', item, status: STATUS.inProgress, reason: 'every linked pull request was closed without merging' });
    }
    if ([STATUS.inProgress, STATUS.todo].includes(item.status) && openPrs.some((pr) => !pr.draft)) {
      actions.set(`set_status:${item.key}`, { action: 'set_status', item, status: STATUS.inReview, reason: 'an open pull request is linked' });
    }
  }
  return actions;
}

function validFollowups(followups, eligible) {
  const accepted = [];
  const seen = new Set();
  for (const f of followups ?? []) {
    const id = `${f?.action}:${f?.key}`;
    const candidate = eligible.get(id);
    if (!candidate || seen.has(candidate.item.key)) continue;
    if (candidate.action === 'set_status' && f.status !== candidate.status) continue;
    seen.add(candidate.item.key);
    accepted.push({ ...candidate, message: clean(f.message).replace(/@(?=[\w-])/g, '').trim().slice(0, MESSAGE_LIMIT) });
  }
  return accepted;
}

function digestSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['digest', 'followups'],
    properties: {
      digest: { type: 'string' },
      followups: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['action', 'key', 'status', 'message'],
          properties: {
            action: { type: 'string', enum: ['comment', 'set_status'] },
            key: { type: 'string' },
            status: { type: 'string' },
            message: { type: 'string' },
          },
        },
      },
    },
  };
}

function digestPrompt(cards, eligible, previous, now) {
  const counts = {};
  for (const c of cards) counts[c.status ?? 'No status'] = (counts[c.status ?? 'No status'] ?? 0) + 1;
  const candidates = [...eligible.values()].map((a) => ({
    action: a.action, key: a.item.key, status: a.status ?? '', why: a.reason, assignees: a.item.assignees,
  }));
  return [
    `Today is ${new Date(now).toISOString().slice(0, 10)}. Write the daily digest of the Reckot GitHub project board.`,
    'The digest is markdown with these sections, in this order, using ### headings:',
    'Counts (by status and by owner), Moved since yesterday, Stuck and why, Top 5 follow-ups.',
    'Link every issue as [title](url). Be short and factual. Never use em or en dashes.',
    'Then pick follow-up actions ONLY from the candidates list, copying action, key and status exactly.',
    'For comment actions write a short, friendly message to the assignee asking for an update or the next step; do not include @mentions.',
    'For set_status actions the message is a one line reason. Skip candidates that do not need action.',
    '',
    `Status counts: ${JSON.stringify(counts)}`,
    '',
    'Cards:',
    JSON.stringify(cards, null, 2),
    '',
    'Candidates:',
    JSON.stringify(candidates, null, 2),
    '',
    'Previous digest (for what moved since yesterday):',
    previous ? previous.slice(0, 4000) : '_None_',
  ].join('\n');
}

async function findDigestIssue(issuesApi, owner, repo) {
  const { data } = await issuesApi.rest.issues.listForRepo({ owner, repo, state: 'open', labels: 'type:task', per_page: 100 });
  return data.find((i) => i.title === DIGEST_TITLE && !i.pull_request) || null;
}

async function pinIssue(issuesApi, core, owner, repo, issueNodeId) {
  try {
    const { repository } = await issuesApi.graphql(
      `query($owner: String!, $repo: String!) { repository(owner: $owner, name: $repo) { pinnedIssues(first: 3) { nodes { issue { id } } } } }`,
      { owner, repo },
    );
    if (repository.pinnedIssues.nodes.some((n) => n.issue.id === issueNodeId)) return;
    await issuesApi.graphql(`mutation($id: ID!) { pinIssue(input: { issueId: $id }) { issue { id } } }`, { id: issueNodeId });
    core.info('Board digest pinned');
  } catch (error) {
    core.warning(`Could not pin the board digest: ${error.message}`);
  }
}

async function publishDigest({ issuesApi, core, owner, repo, body, existing, dryRun }) {
  if (dryRun) {
    core.info(`Board digest ${existing ? `#${existing.number} would be updated` : 'would be created'}`);
    return existing;
  }
  let issue = existing;
  if (issue) {
    await issuesApi.rest.issues.update({ owner, repo, issue_number: issue.number, body });
  } else {
    ({ data: issue } = await issuesApi.rest.issues.create({ owner, repo, title: DIGEST_TITLE, labels: ['type:task'], body }));
    core.info(`Board digest created as #${issue.number}`);
  }
  await pinIssue(issuesApi, core, owner, repo, issue.node_id);
  return issue;
}

async function recentlyNudged(github, item, now) {
  const since = new Date(now - COMMENT_COOLDOWN_DAYS * DAY_MS).toISOString();
  const { data } = await github.rest.issues.listComments({ owner: item.owner, repo: item.repo, issue_number: item.number, since, per_page: 100 });
  return data.some((c) => (c.body || '').includes(MARKER) && Date.parse(c.created_at) >= Date.parse(since));
}

async function applyFollowups({ github, core, project, actions, dryRun, now }) {
  const applied = [];
  for (const a of actions) {
    if (applied.length >= MAX_ACTIONS) break;
    if (await recentlyNudged(github, a.item, now)) {
      core.info(`${a.item.key} skipped, nudged in the last ${COMMENT_COOLDOWN_DAYS} days`);
      continue;
    }
    if (a.action === 'comment') {
      const mentions = a.item.assignees.map((login) => `@${login}`).join(' ');
      const body = `${MARKER}\n${mentions ? `${mentions} ` : ''}${a.message || a.reason}`;
      core.info(`${dryRun ? '[dry run] ' : ''}${a.item.key} comment: ${a.reason}`);
      if (!dryRun) await github.rest.issues.createComment({ owner: a.item.owner, repo: a.item.repo, issue_number: a.item.number, body });
    } else {
      core.info(`${dryRun ? '[dry run] ' : ''}${a.item.key} ${a.item.status} -> ${a.status}: ${a.reason}`);
      if (!dryRun) await setSingleSelect(github, project, a.item.id, 'Status', a.status, core);
    }
    applied.push(a);
  }
  return applied;
}

async function digest({ github, issuesApi, context, core, project, items, dryRun, claude }) {
  if (!claude) {
    core.info('Claude unavailable, digest and follow-ups skipped');
    return null;
  }
  const now = Date.now();
  const active = items.filter((i) => i.open && i.status !== STATUS.done && !isBookkeeping(i, context));
  const cards = active.map((i) => ({
    key: i.key,
    title: i.title,
    url: i.url,
    status: i.status,
    assignees: i.assignees,
    repo: i.repo,
    daysInStatus: ageDays(i.updatedAt, now),
    lastActivity: lastActivity(i),
    movedSinceYesterday: now - Date.parse(i.updatedAt) < DAY_MS,
    prs: i.prs.map((pr) => ({ ref: `${pr.repo}#${pr.number}`, url: pr.url, state: pr.merged ? 'MERGED' : pr.state, draft: pr.draft })),
  }));
  const eligible = eligibleActions(active, now);
  const { owner, repo } = context.repo;
  const existing = await findDigestIssue(issuesApi, owner, repo);
  const answer = await claude.ask({
    system: 'You keep the Reckot GitHub project board in order for a small engineering team. Answer only with the requested JSON.',
    prompt: digestPrompt(cards, eligible, existing?.body, now),
    schema: digestSchema(),
  });
  if (!answer || typeof answer.digest !== 'string') {
    core.warning('Claude returned no digest, skipped');
    return null;
  }
  const stamp = new Date(now).toISOString().slice(0, 16).replace('T', ' ');
  const body = [`Daily digest of the [Reckot board](${project.url}). Updated ${stamp} UTC.`, clean(answer.digest).trim()].join('\n\n');
  const issue = await publishDigest({ issuesApi, core, owner, repo, body, existing, dryRun });
  await core.summary.addRaw(body).write();

  const actions = validFollowups(answer.followups, eligible);
  const applied = await applyFollowups({ github, core, project, actions, dryRun, now });
  core.info(`digest: cards=${cards.length} eligible=${eligible.size} proposed=${answer.followups?.length ?? 0} applied=${applied.length}`);
  return { issue, body, applied };
}

async function run({ github, issuesApi, context, core, org, projectNumber, mode = 'triage', dryRun = false, claude = null }) {
  const project = await loadProject(github, org, projectNumber);
  project.url = `https://github.com/orgs/${org}/projects/${projectNumber}`;
  const items = await loadBoard(github, project.id);
  const result = {};
  if (['triage', 'all'].includes(mode)) {
    result.triage = await triage({ github, context, core, org, project, items, dryRun, claude });
  }
  if (['digest', 'all'].includes(mode)) {
    result.digest = await digest({ github, issuesApi, context, core, project, items, dryRun, claude });
  }
  return result;
}

module.exports = {
  MARKER,
  REPO_AREAS,
  triageChanges,
  eligibleActions,
  validFollowups,
  run,
};
