// growth.js — routes behind the extension's Growth OS dashboard.
//
//   Jira    GET  /growth/jira/issues        my recent + active issues, with status-change times
//           GET  /growth/jira/transitions   ?key=   where a ticket can move next
//           POST /growth/jira/start         F1: subtasks, kickoff comment, estimate, move to In Progress
//           POST /growth/jira/review        F2: checklist comment, move to Review
//           POST /growth/jira/comment       any confirmed comment (design note, bug ownership, …)
//   Slack   GET  /growth/slack/mentions     mentions of me: replied / reacted-only / nothing
//           GET  /growth/slack/users        people picker
//           GET  /growth/slack/my-posts     my own messages (after-hours tracker)
//           GET  /growth/slack/unanswered   ?channels=a,b  teammates' questions nobody answered
//           POST /growth/slack/send         post a message I wrote and confirmed
//   Bitbucket
//           GET  /growth/bitbucket/reviews  PRs I reviewed: comments, approval, time to review
//           GET  /growth/bitbucket/pr-sizes my recent PRs with diffstat
//           GET  /growth/bitbucket/commit-files  ?repo=&since=  my commits + whether each touches tests
//           GET  /growth/bitbucket/unreviewed    teammates' open PRs with no reviewers
//
// Every write happens only because the person clicked Confirm on a preview in the
// dashboard. Jira writes need JIRA_WRITE=true (adds write:jira-work to the consent);
// without it the write routes answer 403 { needsWriteScope } and the dashboard offers
// to copy the text instead.

import { callJira, adfToText } from './jira.js';

const enc = encodeURIComponent;
const BB_API = 'https://api.bitbucket.org/2.0';

export function registerGrowthRoutes(app, d) {
  const {
    requireAuth, whoAmI, upsertUser, getJiraConnection, updateJiraTokens, getBitbucketConnection, clockFromRequest,
  } = d;

  async function ctx(req, res) {
    const auth = await requireAuth(req, res);
    if (!auth) return null;
    const user = auth.user || await (async () => { const me = await whoAmI(auth.client); return upsertUser(me.userId, me.user); })();
    return { client: auth.client, user };
  }
  async function jiraCtx(req, res) {
    const c = await ctx(req, res);
    if (!c) return null;
    const conn = await getJiraConnection(c.user.id);
    if (!conn) { res.status(409).json({ error: 'Jira isn’t connected. Settings › Account.', connect: true }); return null; }
    return { ...c, conn, opts: { onTokens: (t) => updateJiraTokens(c.user.id, t) } };
  }
  const fail = (res, e) => {
    if (e?.message === 'JIRA_UNAUTHORISED') return res.status(409).json({ error: 'Jira access expired — reconnect Jira in Settings.', reconnect: true });
    if (/\((403)\)/.test(e?.message || '')) return res.status(403).json({ error: 'Jira refused the change. Writing needs JIRA_WRITE=true on the backend and Jira reconnected.', needsWriteScope: true });
    if (e?.data?.error) return res.status(400).json({ error: `Slack: ${e.data.error}`, slack: e.data.error });
    console.error(e);
    return res.status(500).json({ error: e?.message || 'Failed' });
  };
  const wrap = (fn) => async (req, res) => { try { await fn(req, res); } catch (e) { if (!res.headersSent) fail(res, e); } };

  // ───────── Jira ─────────
  const FIELDS = ['summary', 'status', 'issuetype', 'parent', 'created', 'updated', 'resolutiondate',
    'statuscategorychangedate', 'timespent', 'timeoriginalestimate', 'priority', 'labels', 'project', 'subtasks'];

  async function search(conn, opts, jql, max = 200) {
    const out = [];
    let nextPageToken;
    while (out.length < max) {
      const body = { jql, fields: FIELDS, maxResults: Math.min(100, max - out.length), ...(nextPageToken ? { nextPageToken } : {}) };
      const r = await callJira(conn, '/rest/api/3/search/jql', { method: 'POST', body, ...opts });
      out.push(...(r?.issues || []));
      if (r?.isLast !== false || !r?.nextPageToken) break;
      nextPageToken = r.nextPageToken;
    }
    return out;
  }

  // When did it enter its current status? Needs the changelog (category dates miss
  // In Progress → Review, which are the same category on most boards).
  async function enteredStatusAt(conn, opts, key, status) {
    try {
      const r = await callJira(conn, `/rest/api/3/issue/${enc(key)}/changelog?maxResults=100`, opts);
      const vals = r?.values || [];
      // Changelog pages oldest first; walk back from the end.
      let moves = [];
      for (const h of vals) for (const it of h.items || []) {
        if (it.field === 'status') moves.push({ at: h.created, from: it.fromString, to: it.toString });
      }
      const last = [...moves].reverse().find((m) => (m.to || '').toLowerCase() === (status || '').toLowerCase());
      return { at: last?.at || null, moves };
    } catch { return { at: null, moves: [] }; }
  }

  function shape(i, site) {
    const f = i.fields || {};
    const type = f.issuetype?.name || '';
    return {
      key: i.key,
      url: site ? `${site.replace(/\/$/, '')}/browse/${i.key}` : null,
      summary: f.summary,
      type,
      isSubtask: f.issuetype?.subtask === true,
      isBug: /bug/i.test(type),
      status: f.status?.name,
      category: f.status?.statusCategory?.key,   // new | indeterminate | done
      parent: f.parent ? { key: f.parent.key, summary: f.parent.fields?.summary } : null,
      project: f.project?.key,
      created: f.created,
      updated: f.updated,
      resolved: f.resolutiondate || null,
      categoryChangedAt: f.statuscategorychangedate || null,
      spentSeconds: f.timespent ?? null,
      estimateSeconds: f.timeoriginalestimate ?? null,
      labels: f.labels || [],
      priority: f.priority?.name || null,
      subtaskCount: (f.subtasks || []).length,
    };
  }

  app.get('/growth/jira/issues', wrap(async (req, res) => {
    const c = await jiraCtx(req, res); if (!c) return;
    const days = Math.min(120, Math.max(7, Number(req.query.days) || 60));
    const raw = await search(c.conn, c.opts,
      `assignee = currentUser() AND (statusCategory != Done OR updated >= -${days}d OR created >= -${days}d) ORDER BY updated DESC`, 250);
    const issues = raw.map((i) => shape(i, c.conn.site_url));
    // Status-entry times for everything still open (bounded).
    const open = issues.filter((i) => i.category !== 'done').slice(0, 40);
    const logs = await Promise.all(open.map((i) => enteredStatusAt(c.conn, c.opts, i.key, i.status)));
    open.forEach((i, n) => { i.statusSince = logs[n].at || i.categoryChangedAt; i.moves = logs[n].moves.slice(-12); });
    res.json({ site: c.conn.site_url, accountId: c.conn.account_id, displayName: c.conn.display_name, issues });
  }));

  app.get('/growth/jira/transitions', wrap(async (req, res) => {
    const c = await jiraCtx(req, res); if (!c) return;
    const r = await callJira(c.conn, `/rest/api/3/issue/${enc(String(req.query.key))}/transitions`, c.opts);
    res.json({ transitions: (r?.transitions || []).map((t) => ({ id: t.id, name: t.name, to: t.to?.name })) });
  }));

  // Plain text → Atlassian Document Format: "- " lines become bullets, "## " headings,
  // "[ ] " / "[x] " task lines become ✅/⬜ bullets, the rest paragraphs.
  function adf(text) {
    const content = [];
    let list = null;
    const para = (t) => ({ type: 'paragraph', content: t ? [{ type: 'text', text: t }] : [] });
    for (const line of String(text || '').split('\n')) {
      const m = /^\s*[-*]\s+(.*)$/.exec(line);
      if (m) {
        if (!list) { list = { type: 'bulletList', content: [] }; content.push(list); }
        list.content.push({ type: 'listItem', content: [para(m[1])] });
        continue;
      }
      list = null;
      const h = /^#{1,3}\s+(.*)$/.exec(line);
      if (h) content.push({ type: 'heading', attrs: { level: 3 }, content: [{ type: 'text', text: h[1] }] });
      else if (line.trim()) content.push(para(line));
    }
    return { type: 'doc', version: 1, content: content.length ? content : [para('')] };
  }

  async function comment(c, key, text) {
    return callJira(c.conn, `/rest/api/3/issue/${enc(key)}/comment`, { method: 'POST', body: { body: adf(text) }, ...c.opts });
  }

  async function transition(c, key, target) {
    const r = await callJira(c.conn, `/rest/api/3/issue/${enc(key)}/transitions`, c.opts);
    const want = String(target || '').toLowerCase();
    const t = (r?.transitions || []).find((x) => (x.to?.name || '').toLowerCase() === want)
      || (r?.transitions || []).find((x) => (x.name || '').toLowerCase() === want)
      || (r?.transitions || []).find((x) => (x.to?.name || '').toLowerCase().includes(want));
    if (!t) throw new Error(`No transition to "${target}" from here. Available: ${(r?.transitions || []).map((x) => x.to?.name).join(', ')}`);
    await callJira(c.conn, `/rest/api/3/issue/${enc(key)}/transitions`, { method: 'POST', body: { transition: { id: t.id } }, ...c.opts });
    return t.to?.name;
  }

  // Run steps in order, keep going past a failed one, report each.
  async function steps(list) {
    const out = [];
    for (const [name, fn] of list) {
      try { out.push({ step: name, ok: true, detail: (await fn()) ?? null }); }
      catch (e) {
        const msg = e?.message === 'JIRA_UNAUTHORISED' ? 'Jira access expired — reconnect Jira.'
          : /\(403\)/.test(e?.message || '') ? 'Jira refused (needs write access: JIRA_WRITE=true + reconnect Jira).'
            : String(e?.message || e).slice(0, 300);
        out.push({ step: name, ok: false, error: msg });
      }
    }
    return out;
  }

  app.post('/growth/jira/start', wrap(async (req, res) => {
    const c = await jiraCtx(req, res); if (!c) return;
    const { key, subtasks = [], comment: text, estimateHours, moveTo = 'In Progress' } = req.body || {};
    if (!/^[A-Z][A-Z0-9]+-\d+$/.test(String(key))) return res.status(400).json({ error: 'key must look like JBV1-1234' });

    const issue = await callJira(c.conn, `/rest/api/3/issue/${enc(key)}?fields=project,issuetype,parent`, c.opts);
    const isSub = issue?.fields?.issuetype?.subtask === true;
    const list = [];

    const wanted = subtasks.map((s) => String(s).trim()).filter(Boolean).slice(0, 15);
    if (wanted.length && !isSub) {
      list.push(['Create subtasks', async () => {
        const proj = await callJira(c.conn, `/rest/api/3/project/${enc(issue.fields.project.key)}`, c.opts);
        const subType = (proj.issueTypes || []).filter((t) => t.subtask)
          .sort((a, b) => (/bug/i.test(a.name) ? 1 : 0) - (/bug/i.test(b.name) ? 1 : 0))[0];
        if (!subType) throw new Error('This project has no sub-task type.');
        const r = await callJira(c.conn, '/rest/api/3/issue/bulk', {
          method: 'POST', ...c.opts,
          body: { issueUpdates: wanted.map((summary) => ({ fields: { project: { key: issue.fields.project.key }, parent: { key }, summary, issuetype: { id: subType.id } } })) },
        });
        if (r?.errors?.length) throw new Error(r.errors.map((e) => JSON.stringify(e.elementErrors?.errors || e)).join('; ').slice(0, 300));
        return (r?.issues || []).map((i) => i.key).join(', ');
      }]);
    } else if (wanted.length) {
      list.push(['Create subtasks', async () => 'Skipped: this ticket is itself a sub-task, so the breakdown is in the kickoff comment instead.']);
    }
    if (text) list.push(['Post kickoff comment', async () => { await comment(c, key, text); return 'posted'; }]);
    if (Number(estimateHours) > 0) {
      list.push(['Set estimate', async () => {
        const h = Math.round(Number(estimateHours) * 4) / 4;
        await callJira(c.conn, `/rest/api/3/issue/${enc(key)}`, { method: 'PUT', body: { fields: { timetracking: { originalEstimate: `${h}h` } } }, ...c.opts });
        return `${h}h`;
      }]);
    }
    if (moveTo) list.push([`Move to ${moveTo}`, () => transition(c, key, moveTo)]);
    res.json({ key, results: await steps(list) });
  }));

  app.post('/growth/jira/review', wrap(async (req, res) => {
    const c = await jiraCtx(req, res); if (!c) return;
    const { key, comment: text, moveTo = 'Review' } = req.body || {};
    if (!/^[A-Z][A-Z0-9]+-\d+$/.test(String(key))) return res.status(400).json({ error: 'key must look like JBV1-1234' });
    const list = [];
    if (text) list.push(['Post checklist comment', async () => { await comment(c, key, text); return 'posted'; }]);
    if (moveTo) list.push([`Move to ${moveTo}`, () => transition(c, key, moveTo)]);
    res.json({ key, results: await steps(list) });
  }));

  app.post('/growth/jira/comment', wrap(async (req, res) => {
    const c = await jiraCtx(req, res); if (!c) return;
    const { key, comment: text } = req.body || {};
    if (!/^[A-Z][A-Z0-9]+-\d+$/.test(String(key)) || !text) return res.status(400).json({ error: 'key and comment needed' });
    res.json({ key, results: await steps([['Post comment', async () => { await comment(c, key, text); return 'posted'; }]]) });
  }));

  // ───────── Slack ─────────
  const plain = (t) => String(t || '').replace(/<@([A-Z0-9]+)(\|[^>]+)?>/g, '@$1').replace(/<([^|>]+)\|([^>]+)>/g, '$2').replace(/<([^>]+)>/g, '$1');

  async function threadOf(client, channel, ts) {
    try {
      const r = await client.conversations.replies({ channel, ts, limit: 100 });
      return r.messages || [];
    } catch (e) { return null; }   // DM / no access
  }

  app.get('/growth/slack/mentions', wrap(async (req, res) => {
    const c = await ctx(req, res); if (!c) return;
    const me = c.user.slack_user_id;
    const days = Math.min(14, Math.max(1, Number(req.query.days) || 3));
    const after = new Date(Date.now() - (days + 1) * 864e5).toISOString().slice(0, 10);
    const r = await c.client.search.messages({ query: `<@${me}> after:${after}`, sort: 'timestamp', sort_dir: 'desc', count: 40 });
    const matches = (r?.messages?.matches || []).filter((m) => m.user !== me && m.channel?.id);
    const out = [];
    for (let i = 0; i < matches.length; i += 6) {
      const batch = await Promise.all(matches.slice(i, i + 6).map(async (m) => {
        const threadTs = (() => { try { return new URL(m.permalink).searchParams.get('thread_ts'); } catch { return null; } })() || m.ts;
        const msgs = await threadOf(c.client, m.channel.id, threadTs);
        let state = 'unknown', repliedAt = null, reacted = false;
        if (msgs) {
          const self = msgs.find((x) => x.ts === m.ts) || (threadTs === m.ts ? msgs[0] : null);
          reacted = !!self?.reactions?.some((rx) => (rx.users || []).includes(me));
          const reply = msgs.find((x) => x.user === me && Number(x.ts) > Number(m.ts));
          if (reply) { state = 'replied'; repliedAt = new Date(Number(reply.ts) * 1000).toISOString(); }
          else state = reacted ? 'reacted' : 'none';
        }
        return {
          ts: m.ts, threadTs, channelId: m.channel.id, channel: m.channel.name || (m.channel.is_im ? 'DM' : ''),
          from: m.username || m.user, fromId: m.user,
          at: new Date(Number(m.ts) * 1000).toISOString(),
          text: plain(m.text).slice(0, 400), permalink: m.permalink,
          state, reacted, repliedAt,
          replyMinutes: repliedAt ? Math.round((new Date(repliedAt) - Number(m.ts) * 1000) / 60000) : null,
        };
      }));
      out.push(...batch);
    }
    res.json({ me, mentions: out });
  }));

  let usersCache = { at: 0, list: [] };
  app.get('/growth/slack/users', wrap(async (req, res) => {
    const c = await ctx(req, res); if (!c) return;
    if (Date.now() - usersCache.at > 6 * 3600e3 || !usersCache.list.length) {
      const list = [];
      let cursor;
      for (let i = 0; i < 5; i++) {
        const r = await c.client.users.list({ limit: 500, cursor });
        for (const u of r.members || []) {
          if (u.deleted || u.is_bot || u.id === 'USLACKBOT') continue;
          list.push({ id: u.id, name: u.profile?.display_name || u.real_name || u.name, realName: u.real_name, title: u.profile?.title || '', avatar: u.profile?.image_48 });
        }
        cursor = r.response_metadata?.next_cursor;
        if (!cursor) break;
      }
      usersCache = { at: Date.now(), list };
    }
    res.json({ users: usersCache.list });
  }));

  app.get('/growth/slack/my-posts', wrap(async (req, res) => {
    const c = await ctx(req, res); if (!c) return;
    const days = Math.min(60, Math.max(1, Number(req.query.days) || 30));
    const after = new Date(Date.now() - (days + 1) * 864e5).toISOString().slice(0, 10);
    const posts = [];
    for (let page = 1; page <= 3; page++) {
      const r = await c.client.search.messages({ query: `from:me after:${after}`, sort: 'timestamp', sort_dir: 'desc', count: 100, page });
      for (const m of r?.messages?.matches || []) posts.push({ at: new Date(Number(m.ts) * 1000).toISOString(), channel: m.channel?.name || '', text: plain(m.text).slice(0, 140), permalink: m.permalink });
      if (page >= (r?.messages?.paging?.pages || 1)) break;
    }
    res.json({ posts });
  }));

  app.get('/growth/slack/unanswered', wrap(async (req, res) => {
    const c = await ctx(req, res); if (!c) return;
    const me = c.user.slack_user_id;
    const channels = String(req.query.channels || '').split(',').map((s) => s.trim().replace(/^#/, '')).filter(Boolean).slice(0, 6);
    if (!channels.length) return res.json({ questions: [] });
    const after = new Date(Date.now() - 3 * 864e5).toISOString().slice(0, 10);
    const r = await c.client.search.messages({ query: `${channels.map((ch) => `in:#${ch}`).join(' ')} after:${after}`, sort: 'timestamp', sort_dir: 'desc', count: 60 });
    const twoH = Date.now() - 2 * 3600e3;
    const cands = (r?.messages?.matches || []).filter((m) => m.user !== me && /\?|？|help|anyone|わかる|どう/i.test(m.text || '') && Number(m.ts) * 1000 < twoH
      && !(m.permalink || '').includes('thread_ts=')).slice(0, 15);
    const out = [];
    await Promise.all(cands.map(async (m) => {
      const msgs = await threadOf(c.client, m.channel.id, m.ts);
      const replies = msgs ? msgs.filter((x) => x.ts !== m.ts).length : 0;
      if (msgs && replies === 0) out.push({ ts: m.ts, channelId: m.channel.id, channel: m.channel.name, from: m.username || m.user, fromId: m.user, at: new Date(Number(m.ts) * 1000).toISOString(), text: plain(m.text).slice(0, 400), permalink: m.permalink });
    }));
    out.sort((a, b) => b.ts.localeCompare(a.ts));
    res.json({ questions: out });
  }));

  // channel: a channel id, or a user id for a DM. Only ever called after Confirm.
  app.post('/growth/slack/send', wrap(async (req, res) => {
    const c = await ctx(req, res); if (!c) return;
    const { channel, text, threadTs } = req.body || {};
    if (!channel || !String(text || '').trim()) return res.status(400).json({ error: 'channel and text needed' });
    let target = channel;
    if (/^U[A-Z0-9]+$/.test(channel)) {
      try { target = (await c.client.conversations.open({ users: channel })).channel.id; }
      catch { target = channel; }   // no im:write: Slack still accepts a user id for a user token
    }
    const r = await c.client.chat.postMessage({ channel: target, text, ...(threadTs ? { thread_ts: threadTs } : {}) });
    let permalink = null;
    try { permalink = (await c.client.chat.getPermalink({ channel: r.channel, message_ts: r.ts })).permalink; } catch { /* fine */ }
    res.json({ ok: true, ts: r.ts, channel: r.channel, permalink });
  }));

  // ───────── Bitbucket extras ─────────
  async function bb(conn, path) {
    const r = await fetch(path.startsWith('http') ? path : `${BB_API}${path}`, {
      headers: { Authorization: 'Basic ' + Buffer.from(`${conn.email}:${conn.api_token}`).toString('base64'), Accept: 'application/json' },
    });
    if (r.status === 401) { const e = new Error('Bitbucket rejected the stored token — reconnect Bitbucket.'); e.status = 409; throw e; }
    if (!r.ok) throw new Error(`Bitbucket ${r.status}`);
    return r.json();
  }
  async function bbConn(req, res) {
    const c = await ctx(req, res); if (!c) return null;
    const conn = await getBitbucketConnection(c.user.id);
    if (!conn) { res.status(409).json({ error: 'Bitbucket isn’t connected.', connect: true }); return null; }
    return conn;
  }
  const bbFail = (res, e) => res.status(e.status === 409 ? 409 : 502).json({ error: e.message, reconnect: e.status === 409 });
  const pool = async (items, n, fn) => {
    const out = new Array(items.length);
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) { const k = i++; out[k] = await fn(items[k]).catch(() => null); }
    }));
    return out;
  };

  app.get('/growth/bitbucket/reviews', async (req, res) => {
    try {
      const conn = await bbConn(req, res); if (!conn) return;
      const days = Math.min(60, Math.max(7, Number(req.query.days) || 30));
      const since = new Date(Date.now() - days * 864e5).toISOString();
      const q = enc(`reviewers.uuid="${conn.bb_uuid}" AND updated_on > ${since.slice(0, 19)}`);
      const prs = [];
      for (const repo of conn.repos || []) {
        try {
          const r = await bb(conn, `/repositories/${enc(conn.workspace)}/${enc(repo)}/pullrequests?q=${q}&state=OPEN&state=MERGED&state=DECLINED&fields=${enc('+values.participants')}&pagelen=50`);
          prs.push(...(r.values || []));
        } catch (e) { if (e.status === 409) throw e; }
      }
      const rows = await pool(prs.slice(0, 40), 6, async (pr) => {
        const repo = pr.destination?.repository?.name;
        const cm = await bb(conn, `/repositories/${enc(conn.workspace)}/${enc(repo)}/pullrequests/${pr.id}/comments?q=${enc(`user.uuid="${conn.bb_uuid}"`)}&pagelen=100`).catch(() => ({ values: [] }));
        const mine = (pr.participants || []).find((p) => p.user?.uuid === conn.bb_uuid);
        const comments = (cm.values || []).filter((x) => !x.deleted);
        const firstAt = [mine?.participated_on, ...comments.map((x) => x.created_on)].filter(Boolean).sort()[0] || null;
        return {
          key: `${pr.destination?.repository?.full_name}#${pr.id}`, repo, id: pr.id, title: pr.title, url: pr.links?.html?.href,
          author: pr.author?.display_name, createdOn: pr.created_on, state: pr.state,
          approved: !!mine?.approved, myComments: comments.length,
          substantive: comments.filter((x) => (x.content?.raw || '').trim().length >= 25).length,
          firstActionAt: firstAt,
          hoursToReview: firstAt ? Math.max(0, (new Date(firstAt) - new Date(pr.created_on)) / 36e5) : null,
        };
      });
      res.json({ reviews: rows.filter(Boolean) });
    } catch (e) { bbFail(res, e); }
  });

  app.get('/growth/bitbucket/pr-sizes', async (req, res) => {
    try {
      const conn = await bbConn(req, res); if (!conn) return;
      const days = Math.min(90, Math.max(7, Number(req.query.days) || 45));
      const since = new Date(Date.now() - days * 864e5).toISOString().slice(0, 19);
      const q = enc(`author.uuid="${conn.bb_uuid}" AND created_on > ${since}`);
      const prs = [];
      for (const repo of conn.repos || []) {
        try {
          const r = await bb(conn, `/repositories/${enc(conn.workspace)}/${enc(repo)}/pullrequests?q=${q}&state=OPEN&state=MERGED&state=DECLINED&pagelen=50`);
          prs.push(...(r.values || []));
        } catch (e) { if (e.status === 409) throw e; }
      }
      const rows = await pool(prs.slice(0, 40), 6, async (pr) => {
        const repo = pr.destination?.repository?.name;
        let files = 0, lines = 0, next = `/repositories/${enc(conn.workspace)}/${enc(repo)}/pullrequests/${pr.id}/diffstat?pagelen=100`;
        for (let i = 0; next && i < 5; i++) {
          const d = await bb(conn, next);
          for (const f of d.values || []) { files++; lines += (f.lines_added || 0) + (f.lines_removed || 0); }
          next = d.next;
        }
        const title = pr.title || '';
        const tickets = [...new Set(`${title} ${pr.source?.branch?.name || ''}`.match(/\b[A-Z][A-Z0-9]+-\d+\b/g) || [])];
        return { key: `${pr.destination?.repository?.full_name}#${pr.id}`, repo, id: pr.id, title, url: pr.links?.html?.href, state: pr.state, createdOn: pr.created_on, files, lines, tickets };
      });
      res.json({ prs: rows.filter(Boolean) });
    } catch (e) { bbFail(res, e); }
  });

  // F13: teammates' open PRs with no reviewers.
  app.get('/growth/bitbucket/unreviewed', async (req, res) => {
    try {
      const conn = await bbConn(req, res); if (!conn) return;
      const out = [];
      for (const repo of conn.repos || []) {
        try {
          const r = await bb(conn, `/repositories/${enc(conn.workspace)}/${enc(repo)}/pullrequests?state=OPEN&fields=${enc('+values.reviewers')}&pagelen=50`);
          for (const pr of r.values || []) {
            if (pr.author?.uuid === conn.bb_uuid || (pr.reviewers || []).length) continue;
            out.push({ key: `${pr.destination?.repository?.full_name}#${pr.id}`, repo, id: pr.id, title: pr.title, url: pr.links?.html?.href, author: pr.author?.display_name, createdOn: pr.created_on });
          }
        } catch (e) { if (e.status === 409) throw e; }
      }
      res.json({ prs: out });
    } catch (e) { bbFail(res, e); }
  });

  app.get('/growth/bitbucket/commit-files', async (req, res) => {
    try {
      const conn = await bbConn(req, res); if (!conn) return;
      const repo = String(req.query.repo || '');
      if (!(conn.repos || []).includes(repo)) return res.status(400).json({ error: 'unknown repo' });
      const sinceMs = Date.parse(req.query.since || '') || Date.now() - 45 * 864e5;
      const mine = [];
      let next = `/repositories/${enc(conn.workspace)}/${enc(repo)}/commits?pagelen=100`;
      for (let i = 0; next && i < 8 && mine.length < 80; i++) {
        const page = await bb(conn, next);
        let older = false;
        for (const cm of page.values || []) {
          if (Date.parse(cm.date) < sinceMs) { older = true; continue; }
          if (cm.author?.user?.uuid !== conn.bb_uuid && !String(cm.author?.raw || '').includes(conn.email)) continue;
          mine.push(cm);
        }
        next = older ? null : page.next;
      }
      const rows = await pool(mine.slice(0, 80), 8, async (cm) => {
        const d = await bb(conn, `/repositories/${enc(conn.workspace)}/${enc(repo)}/diffstat/${cm.hash}?pagelen=100`).catch(() => ({ values: [] }));
        const paths = (d.values || []).map((f) => f.new?.path || f.old?.path || '');
        const msg = (cm.message || '').trim();
        return {
          hash: cm.hash, short: cm.hash.slice(0, 7), date: cm.date, repo, message: msg, subject: msg.split('\n')[0],
          email: /<([^>]+)>/.exec(cm.author?.raw || '')?.[1] || '', isMerge: (cm.parents || []).length > 1,
          tickets: [...new Set(msg.match(/\b[A-Z][A-Z0-9]+-\d+\b/g) || [])],
          files: paths.length,
          touchesTests: paths.some((p) => /(^|\/)(__tests__|tests?|spec)\/|\.(test|spec)\.[jt]sx?$|\.(test|spec)\.vue$/i.test(p)),
          touchesI18n: paths.some((p) => /(i18n|locales?|lang)\/|\b(en|ja)\.(json|ts|js)$/i.test(p)),
          url: cm.links?.html?.href,
        };
      });
      res.json({ commits: rows.filter(Boolean) });
    } catch (e) { bbFail(res, e); }
  });
}
