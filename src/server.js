// server.js — the WorkLog AI backend.
//
// Auth:  each teammate signs in with Slack (per-user OAuth). The extension holds an
//        opaque session id and sends it as `X-Session`. The backend looks up that
//        user's stored token and acts as them. No shared/fallback token exists —
//        an unauthenticated request is rejected, never silently attributed to someone.
//
// Endpoints:
//   GET  /privacy, /terms      -> public policy pages (Atlassian requires these)
//   GET  /auth/slack/callback  -> Slack redirects here; finishes the OAuth exchange
//   GET  /auth/slack/session   -> extension collects the session for its `state`
//   POST /auth/jira/start      -> begin the Jira OAuth round trip (returns authUrl)
//   GET  /auth/jira/callback   -> Atlassian redirects here; stores the connection
//   GET  /auth/jira/session    -> extension polls for the result of its `state`
//   GET  /jira/status          -> is Jira linked for me?
//   POST /jira/disconnect      -> unlink Jira
//   GET  /jira/today           -> my sprint sub-tasks (?mode=checkin|checkout)
//   GET  /jira/open            -> open sprint tickets + priority (Pip's dock)
//   GET  /jira/changes         -> when my tickets last changed (cheap; polled)
//   POST /jira/webhook         -> Jira calls this when a watched ticket changes
//   GET  /jira/sites           -> which Jira sites this account granted us
//   POST /jira/site            -> switch which granted site we query
//   GET  /jira/probe           -> diagnose an empty panel (names + per-clause counts)
//   GET  /day/checkin          -> items still open on the last day worked (carry-over)
//   POST /day/start            -> post the "start work" message + store the record
//   GET  /day/today            -> find my morning post, return parsed items + thread
//   POST /day/post             -> post the "finish work" reply + store the record
//   POST /me/delete            -> erase everything stored for the caller

import 'dotenv/config';
import { randomUUID, createHmac, timingSafeEqual } from 'node:crypto';
import express from 'express';
import cors from 'cors';
import webpush from 'web-push';

import {
  pool, upsertUser, saveUserToken, createSession, getUserBySession,
  saveDailyLog, saveStartLog, getDayLog, savePendingAuth, takePendingAuth,
  saveJiraConnection, getJiraConnection, deleteJiraConnection, updateJiraTokens,
  setJiraStoryPointsField, setJiraIssueTypes, getTaskWeight, setTaskWeight, getPrefs, setPrefs, saveDailyStats, createJiraAuthState, getJiraAuthState,
  finishJiraAuthState, takeJiraAuthResult, deleteUserData,
  getJiraWatch, saveJiraWatch, deleteJiraWatch, markJiraChanged,
  savePushSub, deletePushSub, pushSubsFor, REMIND_EVERY, getPostChannel, setPostChannel, rememberPostChannelId, normChannel,
  saveBitbucketConnection, getBitbucketConnection, deleteBitbucketConnection } from './db.js';
import {
  makeClient, exchangeCode, whoAmI, findMorningPost, findLastPost,
  findTodayThreadAnchor, findMyReplyInThread, postMessage, todayISO,
} from './slack.js';
import {
  parseItems, parseFinishItems, carryOverItems, composeFinishMessage, composeFinishBlocks,
} from './parse.js';
import {
  jiraConfigured, jiraAuthUrl, exchangeJiraCode, accessibleResources,
  jiraMyself, findStoryPointsField, findSubtaskIssueTypes, monthWeight, listIssueTypes, issuesForMode,
  buildJql, statusesFor, countFor, sampleMine, runJql,
  registerMyWebhook, refreshMyWebhook, deleteMyWebhook, affectedAccounts,
} from './jira.js';
import {
  verifyBitbucket, myPRs, prsForTicket, prDiffstat, prDiff, prActivity, myCommits, DEFAULT_REPOS,
} from './bitbucket.js';
import { clockFromRequest } from './clock.js';
import { registerGrowthRoutes } from './growth.js';

const app = express();
app.use(cors());              // dev-friendly; tighten origins for production
app.use(express.json({ limit: '5mb' }));   // Jira webhook bodies carry whole issues

const MARKER = process.env.START_MARKER || 'before you start work';
const FINISH_HEADER = process.env.FINISH_HEADER || 'Before you finish work';
const START_HEADER = process.env.START_HEADER || 'Before you start work';
// Phrase that identifies the daily workflow post everyone replies under.
// Every line must be in the message (lines separated by | in the env var). The
// frontend team's workflow post says "Today’s task here" then "Please report in this
// thread." An old single-phrase setting is upgraded, since that phrase alone also
// turns up in ordinary messages.
const ANCHOR_DEFAULT = ['Today’s task here', 'Please report in this thread'];
const THREAD_ANCHOR = (() => {
  const v = (process.env.THREAD_ANCHOR || '').split('|').map((s) => s.trim()).filter(Boolean);
  if (!v.length || (v.length === 1 && /^please report in this thread\.?$/i.test(v[0]))) return ANCHOR_DEFAULT;
  return v;
})();

// The check-in post has to be findable by the check-out search, which looks for
// START_MARKER. If the header doesn't contain the marker, that loop silently breaks.
if (!START_HEADER.toLowerCase().includes(MARKER.toLowerCase())) {
  console.warn(
    `WARNING: START_HEADER ("${START_HEADER}") does not contain START_MARKER ("${MARKER}").\n` +
    `         Check-out will not find the post that check-in creates.`
  );
}

// Schema creation is a deploy step (`npm run init-db`), not something the server does
// at boot. Doing it here ran DDL on every serverless cold start, and — worse — a
// top-level await that rejects stops the module loading at all, so an unreachable
// database took down every route including /health.

// Deliberately dependency-free so it answers even when the database is down; `db`
// tells you whether that's the problem.
app.get('/health', async (_req, res) => {
  const out = { ok: true };
  try {
    await pool.query('SELECT 1');
    out.db = 'connected';
  } catch (e) {
    out.db = 'error';
    out.dbError = e.message;
  }
  res.json(out);
});

// --- Public policy pages ---
//
// Atlassian requires a privacy policy URL before an OAuth app can be shared beyond its
// owner. Served from here because this backend is already deployed on a domain you
// control — no extra hosting, and the URL never goes stale.
//
// The contents describe what this app ACTUALLY does. Set VENDOR_NAME and
// PRIVACY_CONTACT_EMAIL; review the wording before pointing Atlassian at it.
const VENDOR_NAME = process.env.VENDOR_NAME || 'the WorkLog AI operator';
const PRIVACY_CONTACT = process.env.PRIVACY_CONTACT_EMAIL || 'SET_PRIVACY_CONTACT_EMAIL';

function policyPage(title, bodyHtml) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} — WorkLog AI</title>
<style>
  :root{color-scheme:light dark;--bg:#fff;--fg:#16181d;--muted:#5b6472;--line:#e5e7eb}
  @media (prefers-color-scheme:dark){:root{--bg:#14161b;--fg:#e6e8ee;--muted:#98a2b3;--line:#2a2e38}}
  body{margin:0;background:var(--bg);color:var(--fg);
       font:16px/1.65 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,system-ui,sans-serif}
  main{max-width:720px;margin:0 auto;padding:48px 22px 80px}
  h1{font-size:26px;margin:0 0 6px}
  h2{font-size:17px;margin:32px 0 8px}
  .updated{color:var(--muted);font-size:13px;margin-bottom:28px}
  ul{padding-left:20px}li{margin:5px 0}
  code{background:rgba(127,127,127,.14);padding:1px 5px;border-radius:4px;font-size:14px}
  hr{border:none;border-top:1px solid var(--line);margin:34px 0}
  a{color:inherit}
</style></head><body><main>${bodyHtml}</main></body></html>`;
}

app.get('/privacy', (_req, res) => {
  res.type('html').send(policyPage('Privacy Policy', `
  <h1>WorkLog AI — Privacy Policy</h1>
  <div class="updated">Operated by ${VENDOR_NAME}. Last updated ${new Date().toISOString().slice(0, 10)}.</div>

  <p>WorkLog AI is an internal tool that turns a person's daily Slack stand-up update into
  a guided form, and optionally shows their Jira issues alongside it. It is used by
  members of the operator's organisation. This page describes exactly what it stores.</p>

  <h2>What is stored</h2>
  <ul>
    <li><b>Slack access token</b> issued to you when you sign in, plus your Slack user id and display name.</li>
    <li><b>Jira access and refresh tokens</b> if you choose to connect Jira, plus your Atlassian account id, display name, and which Jira site you connected.</li>
    <li><b>A Bitbucket API token</b> if you choose to connect Bitbucket, with your Atlassian email, Bitbucket account id, display name, workspace and the repos you picked. It is used only to read your pull requests and commits.</li>
    <li><b>Your daily log</b>: the items in your start-work and finish-work posts, their status, an optional 1–5 mood rating, and optional achievements text.</li>
    <li><b>References to your Slack messages</b>: channel id, thread and message timestamps — not a copy of your conversations.</li>
  </ul>

  <h2>What it does with them</h2>
  <ul>
    <li>Reads your own Slack messages to find your stand-up thread, and posts your update <b>as you</b>.</li>
    <li>Reads your assigned Jira issues. The Jira permissions requested are <b>read-only</b>
        (<code>read:jira-work</code>, <code>read:jira-user</code>) — it cannot modify anything in Jira.</li>
    <li>Stores your daily log so it can carry unfinished items into the next day.</li>
  </ul>

  <h2>Where it is stored, and who sees it</h2>
  <p>In a Postgres database operated by ${VENDOR_NAME}. Data is not sold, and is not shared
  with third parties. The only external services contacted are Slack and Atlassian, on
  your behalf, using your own tokens.</p>

  <h2>Retention and removal</h2>
  <ul>
    <li><b>Disconnecting Jira</b> in the extension's settings deletes your Jira tokens immediately.</li>
    <li><b>Disconnecting Bitbucket</b> deletes your Bitbucket token immediately.</li>
    <li><b>Delete my data</b>, in the extension's settings, erases everything listed above
        — tokens, sessions and your whole daily-log history — and revokes the Slack token.
        This is immediate and cannot be undone.</li>
    <li><b>Signing out</b> only removes the session from your browser; it does not delete
        server-side data. Use <b>Delete my data</b> for that.</li>
    <li>You can also revoke access at any time from Slack and from your Atlassian account settings.</li>
  </ul>

  <h2>Contact</h2>
  <p>${PRIVACY_CONTACT}</p>
  <hr>
  <p class="updated">See also the <a href="/terms">terms of use</a>.</p>`));
});

app.get('/terms', (_req, res) => {
  res.type('html').send(policyPage('Terms of Use', `
  <h1>WorkLog AI — Terms of Use</h1>
  <div class="updated">Operated by ${VENDOR_NAME}. Last updated ${new Date().toISOString().slice(0, 10)}.</div>

  <p>WorkLog AI is an internal tool provided by ${VENDOR_NAME} to members of its
  organisation, at no charge and without warranty.</p>

  <h2>Use</h2>
  <ul>
    <li>Sign in with your own Slack and Atlassian accounts. Posts are made as you, so you
        are responsible for what you publish through it.</li>
    <li>Access to the tool follows access to the underlying Slack workspace and Jira site.</li>
  </ul>

  <h2>Availability</h2>
  <p>The service may change or stop at any time. It depends on Slack and Atlassian, and
  will not work when those are unavailable.</p>

  <h2>Liability</h2>
  <p>Provided "as is". ${VENDOR_NAME} is not liable for lost or incorrect updates, or for
  anything arising from use of the tool, to the extent permitted by law.</p>

  <h2>Contact</h2>
  <p>${PRIVACY_CONTACT}</p>
  <hr>
  <p class="updated">See also the <a href="/privacy">privacy policy</a>.</p>`));
});

// --- Auth (tab-based OAuth) ---
//
// The extension opens Slack's authorize page in a normal tab and Slack redirects the
// browser here. We finish the exchange, park the session under the random `state`, and
// the extension collects it from /auth/slack/session. Replaces the old
// chrome.identity.launchWebAuthFlow popup, which Chrome renders at a fixed tiny size.
const REDIRECT_URI = `${(process.env.PUBLIC_URL || `http://localhost:${process.env.PORT || 8787}`).replace(/\/$/, '')}/auth/slack/callback`;

// A finished-signing-in page. Self-contained; the extension closes the tab anyway.
function authResultPage({ ok, message }) {
  return `<!doctype html><meta charset="utf-8"><title>WorkLog AI</title>
<style>
  :root{color-scheme:light dark;--bg:#fff;--fg:#111;--muted:#666}
  @media (prefers-color-scheme:dark){:root{--bg:#181a20;--fg:#e6e8ee;--muted:#98a2b3}}
  body{margin:0;height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);
       font:15px/1.5 system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;text-align:center}
  .icon{font-size:44px}.msg{margin-top:14px;font-weight:600}.sub{margin-top:6px;color:var(--muted);font-size:13px}
</style>
<div>
  <div class="icon">${ok ? '✅' : '⚠️'}</div>
  <div class="msg">${message}</div>
  <div class="sub">${ok ? 'You can close this tab — WorkLog AI is signed in.' : 'Close this tab and try again from the extension.'}</div>
</div>`;
}

app.get('/auth/slack/callback', async (req, res) => {
  const { code, state, error } = req.query;
  try {
    if (error) {
      if (state) await savePendingAuth(state, { error: `Slack sign-in was cancelled (${error}).` });
      return res.status(400).send(authResultPage({ ok: false, message: 'Sign-in cancelled' }));
    }
    if (!code || !state) {
      return res.status(400).send(authResultPage({ ok: false, message: 'Missing code or state' }));
    }

    const { accessToken, slackUserId } = await exchangeCode({ code, redirectUri: REDIRECT_URI });
    const client = makeClient(accessToken);
    const me = await whoAmI(client);
    const user = await saveUserToken(slackUserId || me.userId, me.user, accessToken);
    const sessionId = await createSession(user.id);

    await savePendingAuth(state, {
      sessionId, displayName: user.display_name, slackUserId: user.slack_user_id,
    });
    res.send(authResultPage({ ok: true, message: `Signed in as ${user.display_name || 'you'}` }));
  } catch (e) {
    console.error(e);
    if (state) await savePendingAuth(state, { error: e.message });
    res.status(500).send(authResultPage({ ok: false, message: 'Sign-in failed' }));
  }
});

// The extension polls this until the callback above has run. One-shot per state.
app.get('/auth/slack/session', async (req, res) => {
  try {
    const row = await takePendingAuth(req.query.state);
    if (!row) return res.status(204).end();          // not finished yet
    if (row.error) return res.status(400).json({ error: row.error });
    res.json({
      sessionId: row.session_id,
      displayName: row.display_name,
      slackUserId: row.slack_user_id,
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// --- Jira (Atlassian OAuth 3LO) ---
//
// The callback arrives straight from Atlassian with none of our headers, so the random
// `state` — registered against the caller's session before the tab opens — is what ties
// the round trip back to a user.
const JIRA_REDIRECT_URI = `${(process.env.PUBLIC_URL || `http://localhost:${process.env.PORT || 8787}`).replace(/\/$/, '')}/auth/jira/callback`;

// Begin the flow: returns the URL for the extension to open in a tab.
app.post('/auth/jira/start', async (req, res) => {
  const auth = await requireAuth(req, res);
  if (!auth) return;
  try {
    if (!jiraConfigured()) {
      return res.status(503).json({ error: 'Jira is not configured on this server (JIRA_CLIENT_ID / JIRA_CLIENT_SECRET).' });
    }
    // Who: the session already says; ask Slack only for a session without a user row.
    const user = auth.user || await (async () => { const me = await whoAmI(auth.client); return upsertUser(me.userId, me.user); })();
    const state = 'jira_' + randomUUID().replace(/-/g, '');
    await createJiraAuthState(state, user.id);
    res.json({ state, authUrl: jiraAuthUrl({ redirectUri: JIRA_REDIRECT_URI, state }) });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.get('/auth/jira/callback', async (req, res) => {
  const { code, state, error, error_description: errDesc } = req.query;
  try {
    if (error) {
      if (state) await finishJiraAuthState(state, errDesc || `Jira authorisation was cancelled (${error}).`);
      return res.status(400).send(authResultPage({ ok: false, message: 'Jira connection cancelled' }));
    }
    if (!code || !state) {
      return res.status(400).send(authResultPage({ ok: false, message: 'Missing code or state' }));
    }
    const pending = await getJiraAuthState(state);
    if (!pending) {
      return res.status(400).send(authResultPage({ ok: false, message: 'This link has expired — try again' }));
    }

    const tok = await exchangeJiraCode({ code, redirectUri: JIRA_REDIRECT_URI });
    const sites = await accessibleResources(tok.access_token);
    if (!sites?.length) throw new Error('No Jira sites were granted to this app.');
    // An Atlassian account can have SEVERAL sites (jobinsv1, jobinsv2 …). Taking the
    // first silently queries the wrong Jira: valid JQL, correct token, zero results.
    // JIRA_SITE picks by name or URL substring; otherwise fall back to the first.
    const want = (process.env.JIRA_SITE || '').trim().toLowerCase();
    const site = (want && sites.find((s) =>
      (s.name || '').toLowerCase().includes(want) || (s.url || '').toLowerCase().includes(want)
    )) || sites[0];
    if (sites.length > 1 && !want) {
      console.warn(`Multiple Jira sites granted (${sites.map((s) => s.name).join(', ')}); ` +
                   `defaulting to "${site.name}". Set JIRA_SITE to choose.`);
    }

    const conn = {
      cloudId: site.id,
      siteUrl: site.url,
      siteName: site.name,
      accessToken: tok.access_token,
      refreshToken: tok.refresh_token,
      expiresAt: new Date(Date.now() + (tok.expires_in || 3600) * 1000).toISOString(),
    };

    // Best-effort enrichment — a failure here shouldn't lose the connection.
    const provisional = { ...conn, cloud_id: conn.cloudId, access_token: conn.accessToken };
    try {
      const me = await jiraMyself(provisional);
      conn.accountId = me.accountId;
      conn.displayName = me.displayName;
    } catch { /* non-fatal */ }
    try { conn.storyPointsField = await findStoryPointsField(provisional); } catch { /* non-fatal */ }

    await saveJiraConnection(pending.user_id, conn);
    // New grant (maybe with new scopes): let Pip's live updates set up afresh.
    await deleteJiraWatch(pending.user_id).catch(() => {});
    await finishJiraAuthState(state, null);
    res.send(authResultPage({ ok: true, message: `Jira connected — ${site.name}` }));
  } catch (e) {
    console.error(e);
    if (state) await finishJiraAuthState(state, e.message);
    res.status(500).send(authResultPage({ ok: false, message: 'Jira connection failed' }));
  }
});

// Polled by the extension while the tab is open.
app.get('/auth/jira/session', async (req, res) => {
  try {
    const row = await takeJiraAuthResult(req.query.state);
    if (!row) return res.status(204).end();
    if (row.error) return res.status(400).json({ error: row.error });
    const conn = await getJiraConnection(row.user_id);
    res.json({ connected: true, siteName: conn?.site_name, siteUrl: conn?.site_url, displayName: conn?.display_name });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// Is Jira linked for the caller?
app.get('/jira/status', async (req, res) => {
  const auth = await requireAuth(req, res);
  if (!auth) return;
  try {
    // Who: the session already says; ask Slack only for a session without a user row.
    const user = auth.user || await (async () => { const me = await whoAmI(auth.client); return upsertUser(me.userId, me.user); })();
    const conn = await getJiraConnection(user.id);
    res.json({
      configured: jiraConfigured(),
      connected: !!conn,
      siteName: conn?.site_name || null,
      siteUrl: conn?.site_url || null,
      displayName: conn?.display_name || null,
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/jira/disconnect', async (req, res) => {
  const auth = await requireAuth(req, res);
  if (!auth) return;
  try {
    const user = auth.user || await (async () => { const me = await whoAmI(auth.client); return upsertUser(me.userId, me.user); })();
    const conn = await getJiraConnection(user.id);
    const watch = await getJiraWatch(user.id).catch(() => null);
    if (conn && watch?.webhook_id) await deleteMyWebhook(conn, Number(watch.webhook_id)).catch(() => {});
    await deleteJiraWatch(user.id).catch(() => {});
    await deleteJiraConnection(user.id);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// Sprint sub-tasks assigned to me. ?mode=checkin returns what's still ahead;
// ?mode=checkout returns what moved. Defaults to checkout.
app.get('/jira/today', async (req, res) => {
  const auth = await requireAuth(req, res);
  if (!auth) return;
  try {
    // Who: the session already says; ask Slack only for a session without a user row.
    const user = auth.user || await (async () => { const me = await whoAmI(auth.client); return upsertUser(me.userId, me.user); })();
    const conn = await getJiraConnection(user.id);
    if (!conn) return res.json({ connected: false, issues: [] });

    const onTokens = (t) => updateJiraTokens(user.id, t);

    // Older connections predate story-point discovery; fill it in once.
    let spField = conn.story_points_field;
    if (!spField) {
      try {
        spField = await findStoryPointsField(conn, { onTokens });
        if (spField) await setJiraStoryPointsField(user.id, spField);
      } catch { /* non-fatal */ }
    }

    // Which issue types count as sub-task-ish here. Discovered once per connection
    // because subTaskIssueTypes() misses types that merely LOOK like sub-tasks.
    let issueTypes = (conn.issue_types || '').split(',').map((x) => x.trim()).filter(Boolean);
    if (!issueTypes.length) {
      try {
        issueTypes = await findSubtaskIssueTypes(conn, { onTokens });
        if (issueTypes.length) await setJiraIssueTypes(user.id, issueTypes);
      } catch { /* fall back to subTaskIssueTypes() in the JQL */ }
    }

    const mode = req.query.mode === 'checkin' ? 'checkin' : 'checkout';
    const issues = await issuesForMode(conn, {
      mode, storyPointsField: spField, issueTypes, onTokens, clock: clockFromRequest(req),
    });
    res.json({ connected: true, siteName: conn.site_name, mode, issueTypes, issues });
  } catch (e) {
    if (e.message === 'JIRA_UNAUTHORISED') {
      return res.status(409).json({ error: 'Jira access expired — reconnect Jira in Settings.' });
    }
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// Both ticket lists for the modal in one round trip:
//   today — sprint sub-tasks that moved today (doneToday marks points earned today)
//   next  — sprint sub-tasks still To Do / In Progress, minus any already in `today`
// Same scoping and field discovery as /jira/today; that endpoint stays for older
// extension builds.
app.get('/jira/board', async (req, res) => {
  const auth = await requireAuth(req, res);
  if (!auth) return;
  try {
    const user = auth.user || await (async () => { const me = await whoAmI(auth.client); return upsertUser(me.userId, me.user); })();
    const conn = await getJiraConnection(user.id);
    if (!conn) return res.json({ connected: false, today: [], next: [] });

    const onTokens = (t) => updateJiraTokens(user.id, t);
    let spField = conn.story_points_field;
    if (!spField) {
      try {
        spField = await findStoryPointsField(conn, { onTokens });
        if (spField) await setJiraStoryPointsField(user.id, spField);
      } catch { /* non-fatal */ }
    }
    let issueTypes = (conn.issue_types || '').split(',').map((x) => x.trim()).filter(Boolean);
    if (!issueTypes.length) {
      try {
        issueTypes = await findSubtaskIssueTypes(conn, { onTokens });
        if (issueTypes.length) await setJiraIssueTypes(user.id, issueTypes);
      } catch { /* fall back to subTaskIssueTypes() in the JQL */ }
    }

    const clock = clockFromRequest(req);
    const common = { storyPointsField: spField, issueTypes, onTokens, clock };
    const [today, open] = await Promise.all([
      issuesForMode(conn, { mode: 'checkout', ...common }),
      issuesForMode(conn, { mode: 'checkin', ...common }),
    ]);
    const seen = new Set(today.map((i) => i.key));
    res.json({ connected: true, siteName: conn.site_name, today, next: open.filter((i) => !seen.has(i.key)) });
  } catch (e) {
    if (e.message === 'JIRA_UNAUTHORISED') {
      return res.status(409).json({ error: 'Jira access expired — reconnect Jira in Settings.' });
    }
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// Everything assigned to me in the open sprint that isn't done, with priority, for
// Pip's dock on every tab. The extension sorts and groups; this just fetches.
app.get('/jira/open', async (req, res) => {
  const auth = await requireAuth(req, res);
  if (!auth) return;
  try {
    // Who: the session already says; ask Slack only for a session without a user row.
    const user = auth.user || await (async () => { const me = await whoAmI(auth.client); return upsertUser(me.userId, me.user); })();
    const conn = await getJiraConnection(user.id);
    if (!conn) return res.json({ connected: false, issues: [] });

    const onTokens = (t) => updateJiraTokens(user.id, t);
    let spField = conn.story_points_field;
    if (!spField) {
      try {
        spField = await findStoryPointsField(conn, { onTokens });
        if (spField) await setJiraStoryPointsField(user.id, spField);
      } catch { /* non-fatal */ }
    }
    let issueTypes = (conn.issue_types || '').split(',').map((x) => x.trim()).filter(Boolean);
    if (!issueTypes.length) {
      try {
        issueTypes = await findSubtaskIssueTypes(conn, { onTokens });
        if (issueTypes.length) await setJiraIssueTypes(user.id, issueTypes);
      } catch { /* fall back to subTaskIssueTypes() in the JQL */ }
    }
    const [issues, watch] = await Promise.all([
      issuesForMode(conn, { mode: 'open', storyPointsField: spField, issueTypes, onTokens, clock: clockFromRequest(req) }),
      ensureWatch(user, conn, onTokens),
    ]);
    res.json({
      connected: true, siteName: conn.site_name, issues: issues.map(({ descriptionText, ...i }) => i),
      live: watch.live, liveReason: watch.reason || null, changedAt: watch.changedAt || null,
    });
  } catch (e) {
    if (e.message === 'JIRA_UNAUTHORISED') {
      return res.status(409).json({ error: 'Jira access expired — reconnect Jira in Settings.' });
    }
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// ---- Live updates for Pip's dock ----
//
// Each person gets one Jira webhook on their own tickets (registered the first time
// their extension asks, renewed well before its 30 days run out). When Jira calls,
// we just note the time against whoever was affected; the extension polls
// /jira/changes (a single row read, no Jira or Slack call) and refetches only then.
const PUBLIC_BASE = (process.env.PUBLIC_URL || '').replace(/\/$/, '');
const WEBHOOK_KEY = process.env.JIRA_CLIENT_SECRET
  ? createHmac('sha256', process.env.JIRA_CLIENT_SECRET).update('worklog-jira-webhook').digest('hex').slice(0, 32)
  : null;
const DAY_MS = 86400000;

async function ensureWatch(user, conn, onTokens) {
  const accountId = conn.account_id;
  if (!PUBLIC_BASE.startsWith('https://') || !WEBHOOK_KEY || !accountId) return { live: false, reason: 'unavailable' };
  const now = Date.now();
  const w = await getJiraWatch(user.id).catch(() => null);
  if (w?.status === 'ok' && w.webhook_id && w.account_id === accountId && new Date(w.expires_at) - now > 10 * DAY_MS) {
    return { live: true, changedAt: w.changed_at };
  }
  // A failed attempt isn't retried on every request; reconnecting Jira clears it.
  if (w && w.status !== 'ok' && w.checked_at && now - new Date(w.checked_at) < 6 * 3600000) return { live: false, reason: w.status };

  const opts = { onTokens };
  try {
    let id = w?.status === 'ok' && w.account_id === accountId && w.webhook_id ? Number(w.webhook_id) : null;
    let expiresAt = null;
    if (id) {
      try { expiresAt = await refreshMyWebhook(conn, id, opts); } catch { id = null; }
    }
    if (!id) {
      if (w?.webhook_id) await deleteMyWebhook(conn, Number(w.webhook_id), opts).catch(() => {});
      id = await registerMyWebhook(conn, { url: `${PUBLIC_BASE}/jira/webhook?k=${WEBHOOK_KEY}`, accountId, opts });
      expiresAt = await refreshMyWebhook(conn, id, opts).catch(() => null);
    }
    await saveJiraWatch(user.id, { accountId, webhookId: id, expiresAt: expiresAt || new Date(now + 30 * DAY_MS).toISOString(), status: 'ok' });
    return { live: true, changedAt: w?.changed_at || new Date().toISOString() };
  } catch (e) {
    const noScope = e.message === 'JIRA_UNAUTHORISED' || /\((401|403)\)/.test(e.message);
    console.warn('Jira webhook setup failed:', e.message);
    await saveJiraWatch(user.id, { accountId, status: noScope ? 'no_scope' : 'error', detail: e.message.slice(0, 300) }).catch(() => {});
    return { live: false, reason: noScope ? 'no_scope' : 'error' };
  }
}

app.get('/jira/changes', async (req, res) => {
  const auth = await requireAuth(req, res);
  if (!auth) return;
  try {
    const w = auth.user ? await getJiraWatch(auth.user.id) : null;
    res.json({ live: w?.status === 'ok', changedAt: w?.changed_at || null });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Jira calls this. OAuth 2.0 app webhooks carry a token signed with our client secret;
// the URL also carries a key only Jira (and we) know. Either is enough.
function sameText(a, b) {
  const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''));
  return x.length === y.length && timingSafeEqual(x, y);
}
function jiraJwtOk(header) {
  try {
    const m = /^(?:Bearer|JWT)\s+(.+)$/i.exec(header || '');
    if (!m || !process.env.JIRA_CLIENT_SECRET) return false;
    const [h, p, sig] = m[1].split('.');
    if (!sig) return false;
    const head = JSON.parse(Buffer.from(h, 'base64url').toString());
    if (head.alg !== 'HS256') return false;
    const expect = createHmac('sha256', process.env.JIRA_CLIENT_SECRET).update(`${h}.${p}`).digest('base64url');
    if (!sameText(sig, expect)) return false;
    const claims = JSON.parse(Buffer.from(p, 'base64url').toString());
    return !claims.exp || claims.exp * 1000 > Date.now() - 60000;
  } catch { return false; }
}
app.post('/jira/webhook', async (req, res) => {
  if (!jiraJwtOk(req.get('Authorization')) && !(WEBHOOK_KEY && sameText(req.query.k, WEBHOOK_KEY))) {
    return res.status(401).json({ error: 'unauthorised' });
  }
  try {
    const userIds = await markJiraChanged(affectedAccounts(req.body));
    await pushTo(userIds, { type: 'jira-changed', at: Date.now() });
  } catch (e) {
    console.error('Jira webhook:', e.message);
  }
  res.status(204).end();
});

// ---- Web Push: the backend wakes the extension instead of the extension asking ----
// When Jira reports a change, every browser of the people affected gets a silent
// push; the extension refetches and updates Pip. No polling in between. Keys come
// from VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY / VAPID_SUBJECT (see .env.example).
const pushReady = !!(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY);
if (pushReady) {
  webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:admin@example.com', process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);
}
async function pushTo(userIds, payload) {
  if (!pushReady || !userIds?.length) return;
  const subs = await pushSubsFor(userIds).catch(() => []);
  await Promise.all(subs.map(async (row) => {
    try {
      await webpush.sendNotification(row.sub, JSON.stringify(payload), { TTL: 120, urgency: 'high' });
    } catch (e) {
      // Gone (uninstalled, cleared): forget it. Anything else: try again next time.
      if (e.statusCode === 404 || e.statusCode === 410) await deletePushSub(row.endpoint).catch(() => {});
      else console.warn('push failed', e.statusCode || e.message);
    }
  }));
}

// The public key the extension subscribes with (not a secret).
app.get('/push/key', (_req, res) => res.json({ key: pushReady ? process.env.VAPID_PUBLIC_KEY : null }));

app.post('/me/push', async (req, res) => {
  const auth = await requireAuth(req, res);
  if (!auth) return;
  const sub = req.body?.subscription;
  if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) return res.status(400).json({ error: 'Bad subscription' });
  try {
    await savePushSub(auth.user.id, { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/me/push/remove', async (req, res) => {
  const auth = await requireAuth(req, res);
  if (!auth) return;
  try {
    if (req.body?.endpoint) await deletePushSub(String(req.body.endpoint));
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// The tickets behind this month's total, for the modal's side panel. Same query as
// /jira/month plus descriptions; only called when the panel is opened.
app.get('/jira/month/tasks', async (req, res) => {
  const auth = await requireAuth(req, res);
  if (!auth) return;
  try {
    // Who: the session already says; ask Slack only for a session without a user row.
    const user = auth.user || await (async () => { const me = await whoAmI(auth.client); return upsertUser(me.userId, me.user); })();
    const conn = await getJiraConnection(user.id);
    if (!conn) return res.json({ connected: false, issues: [] });
    const onTokens = (t) => updateJiraTokens(user.id, t);
    const out = await monthWeight(conn, {
      storyPointsField: conn.story_points_field, onTokens, clock: clockFromRequest(req), includeIssues: true,
    });
    res.json({ connected: true, found: out.found, field: out.field, month: out.month, points: out.points, issues: out.issues || [] });
  } catch (e) {
    if (e.message === 'JIRA_UNAUTHORISED') {
      return res.status(409).json({ error: 'Jira access expired — reconnect Jira in Settings.' });
    }
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// This month's task weight: story points on my issues whose "Task Weight Counted As"
// falls in the current month. Independent of sprint and of the page the modal is on.
// "This month" is the user's month (X-TZ-Offset header, or ?tz= — see clock.js).
app.get('/jira/month', async (req, res) => {
  const auth = await requireAuth(req, res);
  if (!auth) return;
  try {
    // Who: the session already says; ask Slack only for a session without a user row.
    const user = auth.user || await (async () => { const me = await whoAmI(auth.client); return upsertUser(me.userId, me.user); })();
    const conn = await getJiraConnection(user.id);
    if (!conn) return res.json({ connected: false });

    const onTokens = (t) => updateJiraTokens(user.id, t);
    let spField = conn.story_points_field;
    if (!spField) {
      try {
        spField = await findStoryPointsField(conn, { onTokens });
        if (spField) await setJiraStoryPointsField(user.id, spField);
      } catch { /* non-fatal */ }
    }
    // The active position's weight is the 100% mark for the percentage and the pace.
    let target = null;
    try {
      const p = activePosition(await getTaskWeight(user.id));
      if (p) target = { id: p.id, name: p.name, weight: p.weight };
    } catch { /* non-fatal: no percentage, no required rate */ }
    const out = await monthWeight(conn, {
      storyPointsField: spField, onTokens, clock: clockFromRequest(req), target: target?.weight ?? null,
    });
    if (out.storyPointsFieldUsed && out.storyPointsFieldUsed !== spField) {
      try { await setJiraStoryPointsField(user.id, out.storyPointsFieldUsed); } catch { /* non-fatal */ }
    }
    res.json({ connected: true, ...out, target });
  } catch (e) {
    if (e.message === 'JIRA_UNAUTHORISED') {
      return res.status(409).json({ error: 'Jira access expired — reconnect Jira in Settings.' });
    }
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// ---- Task weight positions ----
// A position ("J1 Frontend") carries the month's 100% story-point target; the active
// one is what the month strip's percentage is measured against.
//
// Defaults everyone can pick from; people add their own beside them. Fixed ids, so a
// saved activeId keeps pointing at the same default if the list is edited here later.
const DEFAULT_POSITIONS = [
  { id: 'default-j1-frontend', name: 'J1 Frontend', weight: 54 },
  { id: 'default-j2-frontend', name: 'J2 Frontend', weight: 62 },
  { id: 'default-j3-frontend', name: 'J3 Frontend', weight: 71 },
];
const DEFAULT_IDS = new Set(DEFAULT_POSITIONS.map((p) => p.id));

// What the client sees: defaults + the user's own, and which one is current.
function withDefaults(tw) {
  const all = [...DEFAULT_POSITIONS, ...(tw?.positions || [])];
  const activeId = all.some((p) => p.id === tw?.activeId) ? tw.activeId : null;
  return { defaults: DEFAULT_POSITIONS, positions: tw?.positions || [], activeId };
}

function activePosition(tw) {
  return [...DEFAULT_POSITIONS, ...(tw?.positions || [])].find((p) => p.id === tw?.activeId) || null;
}

function cleanTaskWeight(body) {
  const positions = (Array.isArray(body?.positions) ? body.positions : [])
    .slice(0, 50)
    .map((p) => ({
      id: String(p?.id ?? '').slice(0, 40) || randomUUID(),
      name: String(p?.name ?? '').trim().slice(0, 60),
      weight: Number(p?.weight),
    }))
    // Defaults aren't stored per user — only the user's own positions are.
    .filter((p) => p.name && Number.isFinite(p.weight) && p.weight > 0 && !DEFAULT_IDS.has(p.id));
  const ids = new Set([...DEFAULT_IDS, ...positions.map((p) => p.id)]);
  const activeId = ids.has(String(body?.activeId)) ? String(body.activeId) : null;
  return { positions, activeId };
}

// ---- Per-user prefs ----
// slackPosting: false turns the modal into a read-only Jira view (no Slack reads or
// posts); startReminder / finishReminder: false silence Pip's start- and finish-work nudges;
// punchInModal / punchOutModal: false stop punching in / out from opening the modal.
app.get('/me/prefs', async (req, res) => {
  const auth = await requireAuth(req, res);
  if (!auth) return;
  try {
    const [prefs, ch] = await Promise.all([getPrefs(auth.user.id), getPostChannel(auth.user.id)]);
    res.json({ ...prefs, postChannel: ch.name });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/me/prefs', async (req, res) => {
  const auth = await requireAuth(req, res);
  if (!auth) return;
  try {
    const patch = {};
    for (const k of ['slackPosting', 'startReminder', 'finishReminder', 'punchInModal', 'punchOutModal']) {
      if (typeof req.body?.[k] === 'boolean') patch[k] = req.body[k];
    }
    if (req.body?.remindEvery != null) {
      const n = Number(req.body.remindEvery);
      if (!REMIND_EVERY.includes(n)) return res.status(400).json({ error: `Reminders can be every ${REMIND_EVERY.join(', ')} minutes.` });
      patch.remindEvery = n;
    }
    // The Slack channel daily updates go to (empty clears it, which stops posting).
    if (typeof req.body?.postChannel === 'string') {
      const name = normChannel(req.body.postChannel);
      if (name && !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(name)) {
        return res.status(400).json({ error: 'That doesn’t look like a Slack channel name. Use the name as it appears in Slack, like frontend-daily-collaboration.' });
      }
      await setPostChannel(auth.user.id, name);
    }
    const [prefs, ch] = await Promise.all(
      Object.keys(patch).length ? [setPrefs(auth.user.id, patch), getPostChannel(auth.user.id)] : [getPrefs(auth.user.id), getPostChannel(auth.user.id)]);
    res.json({ ...prefs, postChannel: ch.name });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// ---- Daily history ----
// The extension sends the month numbers it showed when the user posted or tapped Done;
// one row per user per day, latest wins.
app.post('/me/snapshot', async (req, res) => {
  const auth = await requireAuth(req, res);
  if (!auth) return;
  try {
    const b = req.body || {};
    const num = (v) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : null);
    const int = (v) => (num(v) == null ? null : Math.round(num(v)));
    const p = b.pace || {};
    await saveDailyStats(auth.user.id, todayISO(clockFromRequest(req)), {
      month: typeof b.month === 'string' ? b.month.slice(0, 7) : null,
      monthPoints: num(b.points),
      earnedToday: num(p.today?.points),
      runRate: num(p.runRate),
      neededPerDay: num(p.neededAfterToday),
      projected: num(p.projected),
      target: num(b.target?.weight),
      position: typeof b.target?.name === 'string' ? b.target.name.slice(0, 60) : null,
      onPace: typeof p.onPace === 'boolean' ? p.onPace : null,
      tasks: int(b.issueCount),
      bugs: int(b.bugCount),
      timeSpentSeconds: int(b.timeSpentSeconds),
      estimateSeconds: int(b.estimateSeconds),
      snapshot: {
        points: num(b.points), issueCount: int(b.issueCount), bugCount: int(b.bugCount),
        target: b.target ? { name: b.target.name, weight: num(b.target.weight) } : null,
        pace: { ...p, today: p.today ? { ...p.today, tickets: undefined } : null, yesterday: undefined },
      },
    });
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.get('/me/task-weight', async (req, res) => {
  const auth = await requireAuth(req, res);
  if (!auth) return;
  try {
    res.json(withDefaults(await getTaskWeight(auth.user.id)));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/me/task-weight', async (req, res) => {
  const auth = await requireAuth(req, res);
  if (!auth) return;
  try {
    res.json(withDefaults(await setTaskWeight(auth.user.id, cleanTaskWeight(req.body))));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// Which Jira sites did this user grant us?
app.get('/jira/sites', async (req, res) => {
  const auth = await requireAuth(req, res);
  if (!auth) return;
  try {
    // Who: the session already says; ask Slack only for a session without a user row.
    const user = auth.user || await (async () => { const me = await whoAmI(auth.client); return upsertUser(me.userId, me.user); })();
    const conn = await getJiraConnection(user.id);
    if (!conn) return res.json({ connected: false, sites: [] });
    const sites = await accessibleResources(conn.access_token);
    res.json({
      connected: true,
      current: { cloudId: conn.cloud_id, name: conn.site_name, url: conn.site_url },
      sites: (sites || []).map((s) => ({ cloudId: s.id, name: s.name, url: s.url })),
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// Switch which granted site we query, without redoing the OAuth dance.
app.post('/jira/site', async (req, res) => {
  const auth = await requireAuth(req, res);
  if (!auth) return;
  try {
    const { cloudId } = req.body || {};
    if (!cloudId) return res.status(400).json({ error: 'cloudId is required' });
    // Who: the session already says; ask Slack only for a session without a user row.
    const user = auth.user || await (async () => { const me = await whoAmI(auth.client); return upsertUser(me.userId, me.user); })();
    const conn = await getJiraConnection(user.id);
    if (!conn) return res.status(400).json({ error: 'Jira is not connected.' });

    const sites = await accessibleResources(conn.access_token);
    const site = (sites || []).find((s) => s.id === cloudId);
    if (!site) return res.status(400).json({ error: 'That site was not granted to this app.' });

    await saveJiraConnection(user.id, {
      cloudId: site.id, siteUrl: site.url, siteName: site.name,
      accountId: conn.account_id, displayName: conn.display_name,
      accessToken: conn.access_token, refreshToken: conn.refresh_token,
      expiresAt: conn.expires_at,
      storyPointsField: null,   // these are per-site; rediscover for the new one
    });
    await setJiraIssueTypes(user.id, []);
    await setJiraStoryPointsField(user.id, null);
    res.json({ ok: true, siteName: site.name, siteUrl: site.url });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// Diagnose an empty panel: reports what this site actually calls things, and how many
// issues each clause of the query matches. Read-only; nothing is written to Jira.
app.get('/jira/probe', async (req, res) => {
  const auth = await requireAuth(req, res);
  if (!auth) return;
  try {
    // Who: the session already says; ask Slack only for a session without a user row.
    const user = auth.user || await (async () => { const me = await whoAmI(auth.client); return upsertUser(me.userId, me.user); })();
    const conn = await getJiraConnection(user.id);
    if (!conn) return res.json({ connected: false });
    const onTokens = (t) => updateJiraTokens(user.id, t);
    const opts = { onTokens };

    // ?jql=... runs exactly that query and returns nothing else, so a failing
    // clause can be bisected without a redeploy per attempt.
    if (req.query.jql) {
      return res.json({ jql: req.query.jql, ...(await runJql(conn, String(req.query.jql), opts)) });
    }

    const out = { connected: true, site: conn.site_name, siteUrl: conn.site_url, cloudId: conn.cloud_id };
    try {
      out.grantedSites = (await accessibleResources(conn.access_token))
        .map((s) => ({ cloudId: s.id, name: s.name, url: s.url, current: s.id === conn.cloud_id }));
    } catch (e) { out.grantedSites = 'error: ' + e.message; }
    try { out.jiraUser = (await jiraMyself(conn, opts))?.displayName; } catch (e) { out.jiraUser = 'error: ' + e.message; }
    try {
      out.allIssueTypes = await listIssueTypes(conn, opts);
    } catch (e) { out.allIssueTypes = 'error: ' + e.message; }
    try { out.discoveredSubtaskTypes = await findSubtaskIssueTypes(conn, opts); }
    catch (e) { out.discoveredSubtaskTypes = 'error: ' + e.message; }
    out.cachedIssueTypes = conn.issue_types || null;
    out.checkinStatuses = statusesFor('checkin');
    out.checkoutStatuses = statusesFor('checkout');

    const it = (out.discoveredSubtaskTypes instanceof Array) ? out.discoveredSubtaskTypes : null;
    // Narrow one clause at a time so the first zero tells you which clause is wrong.
    out.counts = {
      'assignee only': await countFor(conn, 'assignee = currentUser()', opts),
      'assignee + openSprints': await countFor(conn, 'assignee = currentUser() AND sprint IN openSprints()', opts),
      'assignee + subTaskIssueTypes()': await countFor(conn, 'assignee = currentUser() AND issuetype IN subTaskIssueTypes()', opts),
      'assignee + discovered types': it?.length
        ? await countFor(conn, `assignee = currentUser() AND issuetype IN (${it.map((n) => JSON.stringify(n)).join(', ')})`, opts)
        : 'n/a',
      'assignee + changed today': await countFor(conn, 'assignee = currentUser() AND status CHANGED AFTER startOfDay()', opts),
      'assignee + status To Do': await countFor(conn, 'assignee = currentUser() AND status = "To Do"', opts),
      'assignee + status IN checkin': await countFor(conn, `assignee = currentUser() AND status IN (${statusesFor('checkin').map((n) => JSON.stringify(n)).join(', ')})`, opts),
      'assignee + sprint + types': it?.length
        ? await countFor(conn, `assignee = currentUser() AND sprint IN openSprints() AND issuetype IN (${it.map((n) => JSON.stringify(n)).join(', ')})`, opts)
        : 'n/a',
      'full checkin jql': await countFor(conn, buildJql('checkin', { issueTypes: it }), opts),
      'full checkout jql': await countFor(conn, buildJql('checkout', { issueTypes: it }), opts),
    };
    out.jql = {
      checkin: buildJql('checkin', { issueTypes: it }),
      checkout: buildJql('checkout', { issueTypes: it }),
    };
    // The decisive bit: what your issues are ACTUALLY called.
    out.sample = await sampleMine(conn, opts);
    res.json(out);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// ───────── Bitbucket (read-only) ─────────
// The extension sends email + API token once; they stay here, like the Jira tokens.

async function bbUser(req, res) {
  const auth = await requireAuth(req, res);
  if (!auth) return null;
  return auth.user || (async () => { const me = await whoAmI(auth.client); return upsertUser(me.userId, me.user); })();
}

function bbFail(res, e) {
  const status = e?.status;
  if (status === 401) return res.status(409).json({ error: e.message, reconnect: true });  // 401 means "WorkLog session" to the extension
  if (status && status >= 400 && status < 500) return res.status(status === 403 ? 403 : 400).json({ error: e.message });
  console.error(e);
  return res.status(502).json({ error: e?.message || 'Bitbucket request failed' });
}

// The connection for this request, or a 409 saying to connect. Also checks a ?repo=
// against the connected list, so nothing else in the workspace can be reached.
async function bbConn(req, res, { needRepo = false, needId = false } = {}) {
  const user = await bbUser(req, res);
  if (!user) return null;
  const conn = await getBitbucketConnection(user.id);
  if (!conn) { res.status(409).json({ error: 'Bitbucket isn’t connected. Settings › Account › Bitbucket.', connect: true }); return null; }
  if (needRepo && !(conn.repos || []).includes(String(req.query.repo || ''))) {
    res.status(400).json({ error: `repo must be one of: ${(conn.repos || []).join(', ')}` }); return null;
  }
  if (needId && !/^\d+$/.test(String(req.query.id || ''))) { res.status(400).json({ error: 'id must be a PR number' }); return null; }
  return conn;
}

app.get('/bitbucket/status', async (req, res) => {
  try {
    const user = await bbUser(req, res);
    if (!user) return;
    const c = await getBitbucketConnection(user.id);
    res.json(c
      ? { connected: true, email: c.email, workspace: c.workspace, repos: c.repos, displayName: c.display_name, connectedAt: c.updated_at }
      : { connected: false, defaultRepos: DEFAULT_REPOS });
  } catch (e) { bbFail(res, e); }
});

app.post('/bitbucket/connect', async (req, res) => {
  try {
    const user = await bbUser(req, res);
    if (!user) return;
    const v = await verifyBitbucket(req.body || {});
    await saveBitbucketConnection(user.id, v);
    res.json({ ok: true, workspace: v.workspace, repos: v.repos, skipped: v.skipped, displayName: v.displayName });
  } catch (e) {
    // A bad token on connect is the person's input, not a lost session.
    if (e?.status === 401) return res.status(400).json({ error: e.message });
    bbFail(res, e);
  }
});

app.post('/bitbucket/disconnect', async (req, res) => {
  try {
    const user = await bbUser(req, res);
    if (!user) return;
    await deleteBitbucketConnection(user.id);
    res.json({ ok: true });
  } catch (e) { bbFail(res, e); }
});

// { mine, toPush, waiting } — Today dashboard (F3).
app.get('/bitbucket/prs', async (req, res) => {
  try {
    const conn = await bbConn(req, res);
    if (!conn) return;
    res.json(await myPRs(conn));
  } catch (e) { bbFail(res, e); }
});

// PRs for one ticket (F2 finds the PR to size from the ticket key).
app.get('/bitbucket/ticket-prs', async (req, res) => {
  try {
    const conn = await bbConn(req, res);
    if (!conn) return;
    const key = String(req.query.key || '');
    if (!/^[A-Z][A-Z0-9]+-\d+$/.test(key)) return res.status(400).json({ error: 'key must look like JBV1-1234' });
    res.json({ prs: await prsForTicket(conn, key) });
  } catch (e) { bbFail(res, e); }
});

app.get('/bitbucket/diffstat', async (req, res) => {
  try {
    const conn = await bbConn(req, res, { needRepo: true, needId: true });
    if (!conn) return;
    res.json(await prDiffstat(conn, req.query.repo, req.query.id));
  } catch (e) { bbFail(res, e); }
});

app.get('/bitbucket/diff', async (req, res) => {
  try {
    const conn = await bbConn(req, res, { needRepo: true, needId: true });
    if (!conn) return;
    res.type('text/plain').send(await prDiff(conn, req.query.repo, req.query.id));
  } catch (e) { bbFail(res, e); }
});

app.get('/bitbucket/activity', async (req, res) => {
  try {
    const conn = await bbConn(req, res, { needRepo: true, needId: true });
    if (!conn) return;
    res.json({ activity: await prActivity(conn, req.query.repo, req.query.id) });
  } catch (e) { bbFail(res, e); }
});

// ?repo=&since=ISO  — commit hygiene (F7) and "tickets needing 3+ commits".
app.get('/bitbucket/commits', async (req, res) => {
  try {
    const conn = await bbConn(req, res, { needRepo: true });
    if (!conn) return;
    const since = req.query.since && !Number.isNaN(Date.parse(req.query.since)) ? req.query.since : undefined;
    res.json({ commits: await myCommits(conn, req.query.repo, { since, branch: req.query.branch || undefined }) });
  } catch (e) { bbFail(res, e); }
});

// Delete everything this backend holds for the caller. Irreversible by design — the
// privacy policy promises it, so it has to actually do it rather than just log out.
app.post('/me/delete', async (req, res) => {
  const auth = await requireAuth(req, res);
  if (!auth) return;
  try {
    // Who: the session already says; ask Slack only for a session without a user row.
    const user = auth.user || await (async () => { const me = await whoAmI(auth.client); return upsertUser(me.userId, me.user); })();

    // Best effort: hand the Slack token back before dropping it, so it stops working
    // even if a copy leaked. A failure here must not block the deletion.
    try { await auth.client.auth.revoke(); } catch { /* revoking is a courtesy */ }

    const removed = await deleteUserData(user.id);
    res.json({ ok: true, removed });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// Resolve the acting user + a Slack client for this request, strictly from the
// signed-in session. There is no fallback token: no session -> no client.
async function resolveClient(req) {
  const session = req.get('X-Session');
  const user = await getUserBySession(session);
  if (user?.access_token) return { client: makeClient(user.access_token), user };
  return { client: null, user: null };
}

async function requireAuth(req, res) {
  const ctx = await resolveClient(req);
  if (!ctx.client) {
    res.status(401).json({ error: 'Not signed in. Sign in with Slack.' });
    return null;
  }
  return ctx;
}

// ---- Which channel this person may post to ----
// Posting is set up for the frontend team's daily thread. Anyone else with the
// extension can't post until they type their own team's channel in Settings.
const NO_CHANNEL_MSG = 'Posting to Slack is set up for the frontend team’s daily thread. ' +
  'To post from WorkLog, add your team’s channel in Settings › Modal.';
// Does this channel (id, and name when Slack gave one) match the person's? Learns the
// channel's id the first time its name matches, for the post check below.
async function channelAllowed(user, ch, channelId, channelName, client = null) {
  if (!ch.name || !channelId) return false;
  if (ch.id && ch.id === channelId) return true;
  // Search results usually carry the name; when they don't, ask Slack for it.
  if (!channelName && client) {
    try { channelName = (await client.conversations.info({ channel: channelId }))?.channel?.name || null; } catch { /* no channels:read */ }
  }
  if (channelName && normChannel(channelName) === ch.name) {
    if (ch.id !== channelId) { await rememberPostChannelId(user.id, channelId).catch(() => {}); ch.id = channelId; }
    return true;
  }
  return false;
}
// The last check before anything is posted.
function postGuard(ch, channelId) {
  if (!ch.name) return { status: 403, body: { error: NO_CHANNEL_MSG, code: 'no_channel' } };
  if (!ch.id || ch.id !== channelId) {
    return { status: 403, body: { code: 'wrong_channel',
      error: `This thread isn’t in #${ch.name}, the channel set in Settings › Modal, so WorkLog won’t post there.` } };
  }
  return null;
}

// --- Find today's morning post (any channel) + parsed checklist items ---
app.get('/day/today', async (req, res) => {
  const auth = await requireAuth(req, res);
  if (!auth) return;
  try {
    const clock = clockFromRequest(req);
    const user = auth.user || await (async () => { const m = await whoAmI(auth.client); return upsertUser(m.userId, m.user); })();
    const me = { userId: user.slack_user_id };
    // The Slack search and our own record of today, at the same time.
    const [found, local, ch] = await Promise.all([
      findMorningPost(auth.client, MARKER, { clock }),
      getDayLog(user.id, todayISO(clock)).catch(() => null),
      getPostChannel(user.id),
    ]);
    let post = found;
    // A morning post outside the person's channel isn't one to reply under.
    const blockedFor = async (channelId, channelName) =>
      (await channelAllowed(user, ch, channelId, channelName, auth.client)) ? null : (ch.name ? 'wrong_channel' : 'no_channel');

    // Slack's search index lags a few minutes, so a start-work post made moments ago
    // is invisible to it. Two search-free fallbacks before giving up:
    if (!post) {
      // 1. We posted it ourselves — the record (and its items) are already local.
      if (local?.start_post_ts && local.slack_thread_ts) {
        return res.json({
          found: true,
          postBlocked: await blockedFor(local.slack_channel_id, null),
          postChannel: ch.name,
          slackUserId: me.userId,
          channelId: local.slack_channel_id,
          threadTs: local.slack_thread_ts,
          startPostTs: local.start_post_ts,
          permalink: null,
          rawText: null,
          items: local.items.map((it, i) => ({
            text: it.text,
            depth: it.depth || 0,
            isHeader: it.isHeader,
            status: it.isHeader ? null : 'done',
            source: 'morning',
            order: i,
          })),
        });
      }

      // 2. Posted manually in Slack — read today's thread directly.
      const anchor = await findTodayThreadAnchor(auth.client, {
        startMarker: MARKER, finishMarker: FINISH_HEADER, anchorPhrase: THREAD_ANCHOR,
        preferredChannelId: ch.id || local?.slack_channel_id || null, channelName: ch.name, clock,
      });
      if (anchor) {
        post = await findMyReplyInThread(auth.client, {
          channelId: anchor.channelId, threadTs: anchor.ts, userId: me.userId, marker: MARKER,
        });
      }
    }

    if (!post) {
      return res.json({ found: false, marker: MARKER, slackUserId: me.userId, items: [] });
    }

    const parsed = await parseItems(post.text, MARKER);
    res.json({
      found: true,
      postBlocked: await blockedFor(post.channelId, post.channelName || null),
      postChannel: ch.name,
      slackUserId: me.userId,
      channelId: post.channelId,
      threadTs: post.threadTs,
      startPostTs: post.ts,
      permalink: post.permalink,
      rawText: post.text,
      // Leaf tasks default to "done" (most days everything's finished → single-click post).
      // Headers (category labels with children) get no status — they aren't tickable.
      items: parsed.map((it, i) => ({
        text: it.text,
        depth: it.depth,
        isHeader: it.isHeader,
        status: it.isHeader ? null : 'done',
        source: 'morning',
        order: i,
      })),
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// --- Has today's "before you finish work" gone up? (for Pip's finish reminder) ---
// Either we posted it (daily_logs has a finish ts for the user's today) or the user
// wrote it straight in Slack — their newest finish post is from after their midnight.
app.get('/day/finished', async (req, res) => {
  const auth = await requireAuth(req, res);
  if (!auth) return;
  try {
    const clock = clockFromRequest(req);
    // Who: the session already says; ask Slack only for a session without a user row.
    const user = auth.user || await (async () => { const me = await whoAmI(auth.client); return upsertUser(me.userId, me.user); })();
    const local = await getDayLog(user.id, todayISO(clock));
    if (local?.finish_post_ts) return res.json({ posted: true, via: 'worklog' });
    const last = await findLastPost(auth.client, FINISH_HEADER, { beforeToday: false, clock });
    res.json({ posted: !!last && Number(last.ts) >= clock.startOfDayEpoch, via: last ? 'slack' : null });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// --- Check-in: carry forward whatever was still open on the last day worked ---
app.get('/day/checkin', async (req, res) => {
  const auth = await requireAuth(req, res);
  if (!auth) return;
  try {
    const clock = clockFromRequest(req);
    const user = auth.user || await (async () => { const me = await whoAmI(auth.client); return upsertUser(me.userId, me.user); })();
    const [last, ch] = await Promise.all([
      findLastPost(auth.client, FINISH_HEADER, { clock }),
      getPostChannel(user.id),
    ]);

    // Today's post belongs INSIDE the daily-updates thread of the person's channel.
    // No channel set: still show the carried-over plan, but there's nowhere to post.
    const anchor = ch.name ? await findTodayThreadAnchor(auth.client, {
      startMarker: MARKER,
      finishMarker: FINISH_HEADER,
      anchorPhrase: THREAD_ANCHOR,
      preferredChannelId: ch.id,
      channelName: ch.name,
      clock,
    }) : null;
    if (anchor) await channelAllowed(user, ch, anchor.channelId, anchor.channelName || ch.name);

    const carried = last ? carryOverItems(parseFinishItems(last.text)) : [];
    res.json({
      found: !!last,
      postBlocked: ch.name ? null : 'no_channel',
      postChannel: ch.name,
      header: START_HEADER,
      channelId: anchor?.channelId || null,
      threadTs: anchor?.ts || null,
      threadPermalink: anchor?.permalink || null,
      sourceDate: last?.date || null,
      permalink: last?.permalink || null,
      items: carried.map((it, i) => ({
        text: it.text,
        depth: it.depth,
        isHeader: it.isHeader,
        status: null,            // a plan has no status icons
        source: 'carried_over',
        order: i,
      })),
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// --- Post the reviewed "start work" message (new top-level message) ---
app.post('/day/start', async (req, res) => {
  const auth = await requireAuth(req, res);
  if (!auth) return;
  try {
    const { channelId, threadTs, items = [] } = req.body;
    if (!channelId) return res.status(400).json({ error: 'channelId is required' });
    if (!items.length) return res.status(400).json({ error: 'Nothing to post — add at least one item.' });
    // Refuse rather than post top-level: a stray message in the channel instead of
    // a thread reply is worse than not posting at all.
    if (!threadTs) {
      return res.status(400).json({
        error: "Couldn't find today's daily-updates thread, so there's nowhere to reply. " +
               'Post in Slack manually this once.',
      });
    }

    // Who: the session already says; ask Slack only for a session without a user row.
    const user = auth.user || await (async () => { const me = await whoAmI(auth.client); return upsertUser(me.userId, me.user); })();
    const blocked = postGuard(await getPostChannel(user.id), channelId);
    if (blocked) return res.status(blocked.status).json(blocked.body);

    const plan = items.map((it) => ({ ...it, status: null })); // plans post without icons
    const text = composeFinishMessage({ header: START_HEADER, items: plan, achievements: '' });
    const blocks = composeFinishBlocks({ header: START_HEADER, items: plan, achievements: '' });
    const posted = await postMessage(auth.client, { channelId, threadTs, text, blocks });

    const logId = await saveStartLog({
      user_id: user.id,
      date: todayISO(clockFromRequest(req)),
      slack_channel_id: channelId,
      slack_thread_ts: threadTs,
      start_post_ts: posted.ts,
      items: plan,
    });

    res.json({ ok: true, dailyLogId: logId, slackPermalink: posted.permalink });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// --- Post the reviewed "finish work" message + store the record ---
app.post('/day/post', async (req, res) => {
  const auth = await requireAuth(req, res);
  if (!auth) return;
  try {
    const {
      channelId, threadTs, startPostTs, items = [], mood = null,
      achievements = '', postAchievements = false,
    } = req.body;
    if (!channelId || !threadTs) return res.status(400).json({ error: 'channelId and threadTs are required' });

    // Who: the session already says; ask Slack only for a session without a user row.
    const user = auth.user || await (async () => { const me = await whoAmI(auth.client); return upsertUser(me.userId, me.user); })();
    const blocked = postGuard(await getPostChannel(user.id), channelId);
    if (blocked) return res.status(blocked.status).json(blocked.body);

    // Achievements post only when the user toggled it on. Mood is never posted.
    // Either way, both are stored in the DB below.
    const ach = postAchievements ? achievements : '';
    const text = composeFinishMessage({ header: FINISH_HEADER, items, achievements: ach });
    const blocks = composeFinishBlocks({ header: FINISH_HEADER, items, achievements: ach });
    const posted = await postMessage(auth.client, { channelId, threadTs, text, blocks });

    const logId = await saveDailyLog({
      user_id: user.id,
      date: todayISO(clockFromRequest(req)),
      slack_channel_id: channelId,
      slack_thread_ts: threadTs,
      start_post_ts: startPostTs || null,
      finish_post_ts: posted.ts,
      mood,
      achievements_text: achievements,
      items,
    });

    res.json({ ok: true, dailyLogId: logId, slackPermalink: posted.permalink });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// Growth OS dashboard (extension): see growth.js.
registerGrowthRoutes(app, {
  requireAuth, whoAmI, upsertUser, getJiraConnection, updateJiraTokens, getBitbucketConnection, clockFromRequest,
});

// Anything unmatched should say so, not hang.
app.use((_req, res) => res.status(404).json({ error: 'Not found' }));

// Backstop. Express 4 does NOT forward rejected async handlers here — that's why every
// route try/catches — but this covers sync throws and anything passed to next(err).
// Without a response the client waits for the platform timeout instead of an error.
app.use((err, _req, res, _next) => {
  console.error(err);
  if (res.headersSent) return;
  res.status(500).json({ error: err?.message || 'Internal error' });
});

// On a serverless host (Vercel) the platform imports this module and drives the
// exported handler itself — calling listen() there binds a port nothing routes to.
// Locally we still want a real server, so only listen when not on Vercel.
if (!process.env.VERCEL) {
  const PORT = process.env.PORT || 8787;
  app.listen(PORT, () => console.log(`WorkLog AI backend on http://localhost:${PORT}`));
}

export default app;
