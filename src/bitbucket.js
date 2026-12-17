// bitbucket.js — read-only Bitbucket Cloud REST calls.
//
// Bitbucket authenticates a person with their Atlassian email + an API token (Basic
// auth). App passwords were switched off on 9 June 2026, and an OAuth consumer needs a
// workspace admin to create, so a scoped API token is the one personal credential that
// works for everyone. The token is stored per user in bitbucket_connections, like the
// Jira tokens; the extension never holds it.
//
// Scopes the token needs (id.atlassian.com → Security → "Create API token with
// scopes" → app: Bitbucket):
//   read:user:bitbucket, read:workspace:bitbucket,
//   read:repository:bitbucket, read:pullrequest:bitbucket
// Nothing here writes to Bitbucket.

const API = 'https://api.bitbucket.org/2.0';
export const BB_SCOPES = ['read:user:bitbucket', 'read:workspace:bitbucket', 'read:repository:bitbucket', 'read:pullrequest:bitbucket'];
export const DEFAULT_REPOS = ['jobins', 'jobins-jp-ai-frontend', 'jobins-frontend-components'];
export const PR_SIZE_LIMIT = { lines: 400, files: 30 };   // F2's size warning

const enc = encodeURIComponent;

export class BitbucketError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

// `creds` is { email, token } (a connect attempt) or a bitbucket_connections row.
async function call(creds, path, { raw = false } = {}) {
  const email = creds.email;
  const token = creds.token || creds.api_token;
  const url = path.startsWith('http') ? path : `${API}${path}`;
  let res;
  try {
    res = await fetch(url, {
      headers: {
        Authorization: 'Basic ' + Buffer.from(`${email}:${token}`).toString('base64'),
        Accept: raw ? 'text/plain' : 'application/json',
      },
    });
  } catch {
    throw new BitbucketError('Couldn’t reach Bitbucket.', 502);
  }
  if (res.status === 401) throw new BitbucketError('Bitbucket rejected the token. Use your Atlassian email (not your username) and an API token with Bitbucket scopes.', 401);
  if (res.status === 403) throw new BitbucketError('The Bitbucket token is missing a scope. It needs: ' + BB_SCOPES.join(', '), 403);
  if (res.status === 429) throw new BitbucketError('Bitbucket is rate-limiting. Try again in a minute.', 429);
  if (!res.ok) {
    let msg = '';
    try { msg = (await res.json())?.error?.message || ''; } catch { /* not JSON */ }
    throw new BitbucketError(msg || `Bitbucket error ${res.status}`, res.status);
  }
  return raw ? res.text() : res.json();
}

async function all(creds, path, { maxPages = 10 } = {}) {
  const out = [];
  let next = path;
  for (let i = 0; next && i < maxPages; i++) {
    const page = await call(creds, next);
    out.push(...(page.values || []));
    next = page.next || null;
  }
  return out;
}

// ───────── connect ─────────
// Check the credentials, find the account, confirm the workspace and repos are
// visible. Returns what to store; throws a readable BitbucketError otherwise.
export async function verifyBitbucket({ email, token, workspace, repos }) {
  email = String(email || '').trim();
  token = String(token || '').trim();
  workspace = String(workspace || '').trim().replace(/^.*bitbucket\.org\//, '').replace(/\/.*$/, '');
  repos = (Array.isArray(repos) ? repos : String(repos || '').split(/[\s,]+/)).map((r) => String(r).trim()).filter(Boolean);
  if (!repos.length) repos = [...DEFAULT_REPOS];
  if (!email || !token || !workspace) throw new BitbucketError('Email, API token and workspace are all needed.', 400);

  const creds = { email, token };
  const me = await call(creds, '/user');
  try {
    await call(creds, `/workspaces/${enc(workspace)}`);
  } catch (e) {
    if (e.status === 404 || e.status === 403) {
      throw new BitbucketError(`Can't see the workspace "${workspace}". Check the slug (bitbucket.org/<workspace>/…) and the token's read:workspace scope.`, 400);
    }
    throw e;
  }
  const missing = [];
  for (const r of repos) {
    try { await call(creds, `/repositories/${enc(workspace)}/${enc(r)}?fields=slug`); } catch { missing.push(r); }
  }
  if (missing.length === repos.length) {
    throw new BitbucketError(`None of these repos are visible: ${missing.join(', ')}. Check the names and the read:repository scope.`, 400);
  }
  return {
    email, token, workspace,
    repos: repos.filter((r) => !missing.includes(r)),
    skipped: missing,
    uuid: me.uuid, accountId: me.account_id, displayName: me.display_name, nickname: me.nickname,
  };
}

// ───────── shapes ─────────
const TICKET_RE = /\b[A-Z][A-Z0-9]+-\d+\b/g;
const ticketKeys = (...texts) => [...new Set(texts.join(' ').match(TICKET_RE) || [])];
const hoursSince = (iso) => (Date.now() - new Date(iso).getTime()) / 36e5;
const PR_FIELDS = '+values.participants,+values.reviewers';

// "My PRs to push" (F3): no reviewers, idle 24h+, or open 5+ days.
function pushReasons(pr) {
  const r = [];
  if (!pr.reviewers.length) r.push('No reviewers');
  if (pr.idleHours >= 24) r.push(`No activity for ${Math.max(1, Math.floor(pr.idleHours / 24))}d`);
  if (pr.ageHours >= 24 * 5) r.push(`Open ${Math.floor(pr.ageHours / 24)}d`);
  return r;
}

function normalizePR(pr, myUuid) {
  const repo = pr.destination?.repository?.name || pr.source?.repository?.name || '';
  const repoFull = pr.destination?.repository?.full_name || '';
  const participants = pr.participants || [];
  const reviewers = (pr.reviewers || []).map((u) => {
    const p = participants.find((x) => x.user?.uuid === u.uuid);
    return { uuid: u.uuid, name: u.display_name, accountId: u.account_id, approved: !!p?.approved, state: p?.state || null };
  });
  const mine = participants.find((p) => p.user?.uuid === myUuid);
  const out = {
    id: pr.id,
    key: `${repoFull}#${pr.id}`,
    repo, repoFull,
    title: pr.title,
    url: pr.links?.html?.href,
    state: pr.state,
    author: { uuid: pr.author?.uuid, name: pr.author?.display_name },
    reviewers,
    sourceBranch: pr.source?.branch?.name,
    destBranch: pr.destination?.branch?.name,
    createdOn: pr.created_on,
    updatedOn: pr.updated_on,
    ageHours: hoursSince(pr.created_on),
    idleHours: hoursSince(pr.updated_on),
    commentCount: pr.comment_count ?? 0,
    taskCount: pr.task_count ?? 0,
    tickets: ticketKeys(pr.title || '', pr.source?.branch?.name || ''),
    myReview: mine ? { approved: !!mine.approved, state: mine.state } : null,
  };
  out.pushReasons = pushReasons(out);
  return out;
}

const reposOf = (conn) => (Array.isArray(conn.repos) ? conn.repos : DEFAULT_REPOS);

async function listPRs(conn, q, extra = '', maxPages = 3) {
  const lists = await Promise.all(reposOf(conn).map((r) =>
    all(conn, `/repositories/${enc(conn.workspace)}/${enc(r)}/pullrequests?q=${enc(q)}${extra}&fields=${enc(PR_FIELDS)}&pagelen=50`, { maxPages })
      .catch((e) => { if (e.status === 401) throw e; return []; })));
  return lists.flat().map((p) => normalizePR(p, conn.bb_uuid))
    .sort((a, b) => new Date(a.createdOn) - new Date(b.createdOn));
}

// ───────── reads ─────────

// Open PRs I wrote, and open PRs where I'm a reviewer and haven't approved yet.
export async function myPRs(conn) {
  const [mine, asReviewer] = await Promise.all([
    listPRs(conn, `author.uuid="${conn.bb_uuid}" AND state="OPEN"`),
    listPRs(conn, `reviewers.uuid="${conn.bb_uuid}" AND state="OPEN"`),
  ]);
  return {
    mine,
    toPush: mine.filter((p) => p.pushReasons.length),
    waiting: asReviewer.filter((p) => !p.myReview?.approved)
      .map((p) => ({ ...p, waitingHours: p.ageHours, overdue: p.ageHours > 4 })),
  };
}

// PRs (any state) whose branch or title mentions a ticket key.
export async function prsForTicket(conn, key) {
  const k = String(key).replace(/[^A-Za-z0-9-]/g, '');
  return listPRs(conn, `(source.branch.name ~ "${k}" OR title ~ "${k}")`, '&state=OPEN&state=MERGED&state=DECLINED', 1);
}

export async function prDiffstat(conn, repo, id) {
  const rows = await all(conn, `/repositories/${enc(conn.workspace)}/${enc(repo)}/pullrequests/${id}/diffstat?pagelen=100`, { maxPages: 10 });
  const list = rows.map((r) => ({ path: r.new?.path || r.old?.path, status: r.status, added: r.lines_added || 0, removed: r.lines_removed || 0 }));
  const added = list.reduce((s, r) => s + r.added, 0);
  const removed = list.reduce((s, r) => s + r.removed, 0);
  const lines = added + removed;
  return { files: list.length, added, removed, lines, limit: PR_SIZE_LIMIT, tooBig: lines > PR_SIZE_LIMIT.lines || list.length > PR_SIZE_LIMIT.files, list };
}

export function prDiff(conn, repo, id) {
  return call(conn, `/repositories/${enc(conn.workspace)}/${enc(repo)}/pullrequests/${id}/diff`, { raw: true });
}

export async function prActivity(conn, repo, id) {
  const rows = await all(conn, `/repositories/${enc(conn.workspace)}/${enc(repo)}/pullrequests/${id}/activity?pagelen=50`, { maxPages: 2 });
  return rows.map((a) => {
    if (a.comment) return { type: 'comment', by: a.comment.user?.display_name, byUuid: a.comment.user?.uuid, at: a.comment.created_on, text: a.comment.content?.raw || '' };
    if (a.approval) return { type: 'approval', by: a.approval.user?.display_name, byUuid: a.approval.user?.uuid, at: a.approval.date };
    if (a.changes_requested) return { type: 'changes_requested', by: a.changes_requested.user?.display_name, byUuid: a.changes_requested.user?.uuid, at: a.changes_requested.date };
    if (a.update) return { type: 'update', by: a.update.author?.display_name, byUuid: a.update.author?.uuid, at: a.update.date, state: a.update.state };
    return { type: 'other', at: null };
  });
}

// My commits in one repo since a date, newest first. Bitbucket can't filter commits
// by author server-side, so this pages and filters; maxPages bounds the cost.
export async function myCommits(conn, repo, { since, branch, maxPages = 6 } = {}) {
  const sinceMs = since ? new Date(since).getTime() : 0;
  const out = [];
  let next = `/repositories/${enc(conn.workspace)}/${enc(repo)}/commits${branch ? `/${enc(branch)}` : ''}?pagelen=100`;
  for (let i = 0; next && i < maxPages; i++) {
    const page = await call(conn, next);
    let older = false;
    for (const cm of page.values || []) {
      if (sinceMs && new Date(cm.date).getTime() < sinceMs) { older = true; continue; }
      if (cm.author?.user?.uuid !== conn.bb_uuid && !String(cm.author?.raw || '').includes(conn.email)) continue;
      const msg = (cm.message || '').trim();
      out.push({
        hash: cm.hash, short: cm.hash.slice(0, 7), date: cm.date, repo,
        message: msg, subject: msg.split('\n')[0].trim(),
        email: /<([^>]+)>/.exec(cm.author?.raw || '')?.[1] || '',
        tickets: ticketKeys(msg),
        isMerge: (cm.parents || []).length > 1,
        url: cm.links?.html?.href,
      });
    }
    next = older ? null : page.next || null;
  }
  return out;
}
