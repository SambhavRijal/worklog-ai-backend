// db.js — Postgres schema + data-access helpers.
//
// Every function here is ASYNC (the old better-sqlite3 layer was synchronous).
// AI columns are nullable so the tool works fully without any AI configured;
// ai_themes is JSONB so themes stay queryable rather than being an opaque string.

// Loaded here as well as in server.js: the pool is built at module load, so .env has
// to be read before this file is evaluated — including when run directly (init-db).
import 'dotenv/config';
import pg from 'pg';
import { randomUUID } from 'node:crypto';

const { Pool } = pg;

if (!process.env.DATABASE_URL) {
  console.warn('WARNING: DATABASE_URL is not set — every query will fail.');
}

// Managed Postgres (Supabase, Neon, Render, RDS…) requires TLS but usually presents
// a cert Node won't chain to a public root. PGSSL=disable for a local server.
const sslDisabled = process.env.PGSSL === 'disable' || /localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL || '');

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: sslDisabled ? false : { rejectUnauthorized: false },
  max: Number(process.env.PGPOOL_MAX || 10),
});

pool.on('error', (e) => console.error('Postgres pool error:', e.message));

// Small helpers so call sites read like the old ones.
const query = (text, params) => pool.query(text, params);
const one = async (text, params) => (await pool.query(text, params)).rows[0] || null;
const all = async (text, params) => (await pool.query(text, params)).rows;

// Run fn inside a transaction on a single dedicated connection.
async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { /* connection already gone */ }
    throw e;
  } finally {
    client.release();
  }
}

// One row per user per day: the month's numbers as they stood when the user posted
// (or tapped Done). Jira can be edited later; this is what the day actually looked like.
const DAILY_STATS_SQL = `
    CREATE TABLE IF NOT EXISTS daily_stats (
      user_id            INTEGER REFERENCES users(id) ON DELETE CASCADE,
      date               DATE NOT NULL,
      month              TEXT,              -- yyyy-mm
      month_points       NUMERIC,
      earned_today       NUMERIC,
      run_rate           NUMERIC,
      needed_per_day     NUMERIC,           -- required rate after today
      projected          NUMERIC,
      target             NUMERIC,
      position           TEXT,
      on_pace            BOOLEAN,
      tasks              INTEGER,
      bugs               INTEGER,
      time_spent_seconds INTEGER,
      estimate_seconds   INTEGER,
      snapshot           JSONB,             -- the full numbers, for anything not above
      updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, date)
    );`;

// Live updates for Pip's dock: one Jira webhook per user (assignee = them). Jira
// tells us when their tickets change; we only note the time, and the extension's
// cheap poll of that time decides when to refetch the list.
const JIRA_WATCH_SQL = `
    CREATE TABLE IF NOT EXISTS jira_watch (
      user_id     INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      account_id  TEXT,
      webhook_id  BIGINT,
      expires_at  TIMESTAMPTZ,
      status      TEXT,                 -- 'ok' | 'no_scope' | 'error'
      detail      TEXT,
      checked_at  TIMESTAMPTZ,
      changed_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS jira_watch_account ON jira_watch (account_id);`;

// The full schema, exported so it can be printed for pasting into a SQL console
// (Supabase's SQL Editor, psql) — one definition, no hand-copied drift.
export const SCHEMA_SQL = `
    CREATE TABLE IF NOT EXISTS users (
      id            INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      slack_user_id TEXT UNIQUE,
      display_name  TEXT,
      access_token  TEXT,        -- per-user Slack user token (xoxp), from OAuth
      created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- Opaque session ids the extension holds after signing in with Slack.
    CREATE TABLE IF NOT EXISTS sessions (
      id         TEXT PRIMARY KEY,
      user_id    INTEGER REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- Short-lived handoff for the tab-based OAuth flow: Slack redirects the browser
    -- to our callback, which parks the result here under the random state value until
    -- the extension polls for it. Rows are one-shot and expire.
    CREATE TABLE IF NOT EXISTS pending_auth (
      state         TEXT PRIMARY KEY,
      session_id    TEXT,
      display_name  TEXT,
      slack_user_id TEXT,
      error         TEXT,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- A user's linked Jira account. Atlassian access tokens expire in ~1 hour, so the
    -- refresh token is what actually keeps the connection alive; expires_at tells us
    -- when to use it. story_points_field is discovered per site (the custom field id
    -- differs between Jira instances).
    CREATE TABLE IF NOT EXISTS jira_connections (
      user_id            INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      cloud_id           TEXT NOT NULL,
      site_url           TEXT,
      site_name          TEXT,
      account_id         TEXT,
      display_name       TEXT,
      access_token       TEXT NOT NULL,
      refresh_token      TEXT,
      expires_at         TIMESTAMPTZ,
      story_points_field TEXT,
      created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- Ties an in-flight Jira OAuth round trip back to the user who started it: the
    -- callback arrives from Atlassian with no session of ours, so the random state is
    -- the only link. Rows are short-lived.
    CREATE TABLE IF NOT EXISTS jira_auth_pending (
      state      TEXT PRIMARY KEY,
      user_id    INTEGER REFERENCES users(id) ON DELETE CASCADE,
      done       BOOLEAN NOT NULL DEFAULT FALSE,
      error      TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS daily_logs (
      id                INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      user_id           INTEGER REFERENCES users(id) ON DELETE CASCADE,
      date              DATE NOT NULL,
      slack_channel_id  TEXT,
      slack_thread_ts   TEXT,
      start_post_ts     TEXT,
      finish_post_ts    TEXT,
      mood              INTEGER,      -- 1..5 from the smiley picker (nullable)
      achievements_text TEXT,
      ai_summary        TEXT,         -- nullable: only set if AI enabled
      ai_sentiment      TEXT,         -- nullable
      ai_themes         JSONB,        -- nullable, queryable
      created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
      -- One row per user per day; the upserts below depend on this.
      UNIQUE (user_id, date)
    );

    CREATE TABLE IF NOT EXISTS log_items (
      id                INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      daily_log_id      INTEGER REFERENCES daily_logs(id) ON DELETE CASCADE,
      text              TEXT NOT NULL,
      source            TEXT DEFAULT 'morning',   -- 'morning' | 'carried_over' | 'added_at_*'
      status            TEXT DEFAULT 'not_done',  -- 'done' | 'in_progress' | 'not_done' | NULL (headers)
      "order"           INTEGER DEFAULT 0,
      depth             INTEGER DEFAULT 0,        -- nesting level (0 = top bullet)
      is_header         BOOLEAN DEFAULT FALSE,    -- category label with children (not a task)
      ai_category       TEXT,                     -- nullable
      carried_over_from INTEGER
    );

    CREATE TABLE IF NOT EXISTS raw_slack_messages (
      id           INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      daily_log_id INTEGER REFERENCES daily_logs(id) ON DELETE CASCADE,
      kind         TEXT,        -- 'start' | 'finish'
      text         TEXT,
      slack_ts     TEXT,
      permalink    TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_daily_logs_user_date ON daily_logs (user_id, date DESC);
    CREATE INDEX IF NOT EXISTS idx_log_items_log ON log_items (daily_log_id, "order");
    CREATE INDEX IF NOT EXISTS idx_pending_auth_created ON pending_auth (created_at);

    -- Added after the table shipped, so it needs an explicit ALTER: CREATE TABLE
    -- IF NOT EXISTS won't add columns to a table that already exists.
    ALTER TABLE jira_connections ADD COLUMN IF NOT EXISTS issue_types TEXT;
    -- Task-weight positions ({ positions: [{ id, name, weight }], activeId }): each
    -- position's weight is the month's 100% story-point target.
    ALTER TABLE users ADD COLUMN IF NOT EXISTS task_weight JSONB;
    -- Per-user switches ({ slackPosting, startReminder, finishReminder, punchInModal, punchOutModal }); missing keys mean defaults.
    ALTER TABLE users ADD COLUMN IF NOT EXISTS prefs JSONB;
    -- The Slack channel this person's daily updates go to (name, as typed in
    -- Settings), and its id once we've seen the thread there. No channel, no posting.
    ALTER TABLE users ADD COLUMN IF NOT EXISTS post_channel TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS post_channel_id TEXT;
${DAILY_STATS_SQL}
${JIRA_WATCH_SQL}
    -- A user's Bitbucket link: Atlassian email + scoped API token (Basic auth; app
    -- passwords no longer work). Read-only use. See bitbucket.js.
    CREATE TABLE IF NOT EXISTS bitbucket_connections (
      user_id      INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      email        TEXT NOT NULL,
      api_token    TEXT NOT NULL,
      workspace    TEXT NOT NULL,
      repos        JSONB NOT NULL DEFAULT '[]'::jsonb,
      bb_uuid      TEXT NOT NULL,
      account_id   TEXT,
      display_name TEXT,
      created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
    );
`;

export async function initSchema() {
  await query(SCHEMA_SQL);
  console.log('Schema ready on Postgres');
}

export async function upsertUser(slackUserId, displayName) {
  return one(
    `INSERT INTO users (slack_user_id, display_name) VALUES ($1, $2)
     ON CONFLICT (slack_user_id) DO UPDATE SET display_name = EXCLUDED.display_name
     RETURNING *`,
    [slackUserId, displayName]
  );
}

// Store/refresh a user's OAuth token and return the user row.
export async function saveUserToken(slackUserId, displayName, accessToken) {
  return one(
    `INSERT INTO users (slack_user_id, display_name, access_token) VALUES ($1, $2, $3)
     ON CONFLICT (slack_user_id) DO UPDATE SET
       display_name = EXCLUDED.display_name,
       access_token = EXCLUDED.access_token
     RETURNING *`,
    [slackUserId, displayName, accessToken]
  );
}

// Create an opaque session for a user; the extension stores and replays this id.
export async function createSession(userId) {
  const id = 'sess_' + randomUUID().replace(/-/g, '');
  await query('INSERT INTO sessions (id, user_id) VALUES ($1, $2)', [id, userId]);
  return id;
}

// --- tab-based OAuth handoff ---

// Park a finished (or failed) sign-in under its state, for the extension to collect.
export async function savePendingAuth(state, payload) {
  await query(`DELETE FROM pending_auth WHERE created_at < now() - interval '10 minutes'`);
  await query(
    `INSERT INTO pending_auth (state, session_id, display_name, slack_user_id, error)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (state) DO UPDATE SET
       session_id = EXCLUDED.session_id, display_name = EXCLUDED.display_name,
       slack_user_id = EXCLUDED.slack_user_id, error = EXCLUDED.error`,
    [state, payload.sessionId || null, payload.displayName || null,
     payload.slackUserId || null, payload.error || null]
  );
}

// Read-and-delete in one statement: a state is good for exactly one collection.
export async function takePendingAuth(state) {
  if (!state) return null;
  return one(
    `DELETE FROM pending_auth
      WHERE state = $1 AND created_at >= now() - interval '10 minutes'
      RETURNING *`,
    [state]
  );
}

// Resolve the user (incl. their access_token) from a session id.
export async function getUserBySession(sessionId) {
  if (!sessionId) return null;
  return one(
    `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = $1`,
    [sessionId]
  );
}

// Remove everything belonging to a user. sessions, daily_logs, log_items and
// jira_connections are all ON DELETE CASCADE from users, so one delete clears the lot.
// Returns what was removed, so the caller can report it honestly.
export async function deleteUserData(userId) {
  const counts = {};
  await ensureBitbucketTable().catch(() => {});
  for (const t of ['jira_connections', 'bitbucket_connections', 'sessions', 'log_items', 'daily_logs']) {
    const sql = t === 'log_items'
      ? 'SELECT COUNT(*)::int AS n FROM log_items WHERE daily_log_id IN (SELECT id FROM daily_logs WHERE user_id = $1)'
      : `SELECT COUNT(*)::int AS n FROM ${t} WHERE user_id = $1`;
    counts[t] = (await one(sql, [userId]))?.n ?? 0;
  }
  await query('DELETE FROM users WHERE id = $1', [userId]);
  return counts;
}

// --- Task weight positions ---
//
// Schema changes here are applied by hand (init-db / SQL editor), so make sure the
// column exists before first use rather than 500ing on a deploy that skipped it.
let taskWeightColumn;
function ensureTaskWeightColumn() {
  taskWeightColumn ||= query('ALTER TABLE users ADD COLUMN IF NOT EXISTS task_weight JSONB')
    .catch((e) => { taskWeightColumn = null; throw e; });
  return taskWeightColumn;
}

const EMPTY_TASK_WEIGHT = { positions: [], activeId: null };

// --- Per-user prefs ---
// Everything is opt-in: a new person turns on what they want in Settings.
// remindEvery: minutes between Pip's posting reminders (and from punch-out to the first).
export const REMIND_EVERY = [5, 10, 15, 20, 30, 45, 60, 90, 120];
export const DEFAULT_PREFS = { slackPosting: false, startReminder: false, finishReminder: false, punchInModal: false, punchOutModal: false, remindEvery: 15 };

let prefsColumn;
function ensurePrefsColumn() {
  prefsColumn ||= query('ALTER TABLE users ADD COLUMN IF NOT EXISTS prefs JSONB')
    .catch((e) => { prefsColumn = null; throw e; });
  return prefsColumn;
}

export async function getPrefs(userId) {
  await ensurePrefsColumn();
  const row = await one('SELECT prefs FROM users WHERE id = $1', [userId]);
  return { ...DEFAULT_PREFS, ...(row?.prefs || {}) };
}

export async function setPrefs(userId, patch) {
  const next = { ...(await getPrefs(userId)), ...patch };
  await query('UPDATE users SET prefs = $2 WHERE id = $1', [userId, JSON.stringify(next)]);
  return next;
}

// --- Where daily updates are posted ---
// Posting is made for one team's daily thread (the frontend team's, in
// #frontend-daily-collaboration). Nobody posts until their channel is set, either
// by scripts/set-channel.js for the existing team or by typing it in Settings.
export const normChannel = (s) => String(s || '').trim().replace(/^#/, '').toLowerCase();

let channelColumns;
function ensureChannelColumns() {
  channelColumns ||= query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS post_channel TEXT;
                            ALTER TABLE users ADD COLUMN IF NOT EXISTS post_channel_id TEXT;`)
    .catch((e) => { channelColumns = null; throw e; });
  return channelColumns;
}

export async function getPostChannel(userId) {
  await ensureChannelColumns();
  const row = await one('SELECT post_channel, post_channel_id FROM users WHERE id = $1', [userId]);
  return { name: row?.post_channel || null, id: row?.post_channel_id || null };
}

// A new name forgets the old id: it's learned again from the new channel's thread.
export async function setPostChannel(userId, name) {
  await ensureChannelColumns();
  const n = normChannel(name) || null;
  await query(
    `UPDATE users SET post_channel = $2,
       post_channel_id = CASE WHEN post_channel IS NOT DISTINCT FROM $2 THEN post_channel_id ELSE NULL END
     WHERE id = $1`, [userId, n]);
  return getPostChannel(userId);
}

export async function rememberPostChannelId(userId, id) {
  await ensureChannelColumns();
  await query('UPDATE users SET post_channel_id = $2 WHERE id = $1 AND post_channel_id IS DISTINCT FROM $2', [userId, id]);
}

// --- Daily history ---
let statsTable;
function ensureStatsTable() {
  statsTable ||= query(DAILY_STATS_SQL).catch((e) => { statsTable = null; throw e; });
  return statsTable;
}

export async function saveDailyStats(userId, date, s) {
  await ensureStatsTable();
  await query(
    `INSERT INTO daily_stats
       (user_id, date, month, month_points, earned_today, run_rate, needed_per_day, projected,
        target, position, on_pace, tasks, bugs, time_spent_seconds, estimate_seconds, snapshot, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16, now())
     ON CONFLICT (user_id, date) DO UPDATE SET
       month = EXCLUDED.month, month_points = EXCLUDED.month_points, earned_today = EXCLUDED.earned_today,
       run_rate = EXCLUDED.run_rate, needed_per_day = EXCLUDED.needed_per_day, projected = EXCLUDED.projected,
       target = EXCLUDED.target, position = EXCLUDED.position, on_pace = EXCLUDED.on_pace,
       tasks = EXCLUDED.tasks, bugs = EXCLUDED.bugs, time_spent_seconds = EXCLUDED.time_spent_seconds,
       estimate_seconds = EXCLUDED.estimate_seconds, snapshot = EXCLUDED.snapshot, updated_at = now()`,
    [userId, date, s.month, s.monthPoints, s.earnedToday, s.runRate, s.neededPerDay, s.projected,
     s.target, s.position, s.onPace, s.tasks, s.bugs, s.timeSpentSeconds, s.estimateSeconds,
     JSON.stringify(s.snapshot || null)]
  );
}

export async function getTaskWeight(userId) {
  await ensureTaskWeightColumn();
  const row = await one('SELECT task_weight FROM users WHERE id = $1', [userId]);
  return row?.task_weight || EMPTY_TASK_WEIGHT;
}

export async function setTaskWeight(userId, value) {
  await ensureTaskWeightColumn();
  await query('UPDATE users SET task_weight = $2 WHERE id = $1', [userId, JSON.stringify(value)]);
  return value;
}

// --- Jira connection ---

export async function saveJiraConnection(userId, conn) {
  return one(
    `INSERT INTO jira_connections
       (user_id, cloud_id, site_url, site_name, account_id, display_name,
        access_token, refresh_token, expires_at, story_points_field)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT (user_id) DO UPDATE SET
       cloud_id = EXCLUDED.cloud_id, site_url = EXCLUDED.site_url,
       site_name = EXCLUDED.site_name, account_id = EXCLUDED.account_id,
       display_name = EXCLUDED.display_name, access_token = EXCLUDED.access_token,
       refresh_token = COALESCE(EXCLUDED.refresh_token, jira_connections.refresh_token),
       expires_at = EXCLUDED.expires_at,
       story_points_field = COALESCE(EXCLUDED.story_points_field, jira_connections.story_points_field),
       updated_at = now()
     RETURNING *`,
    [userId, conn.cloudId, conn.siteUrl || null, conn.siteName || null,
     conn.accountId || null, conn.displayName || null, conn.accessToken,
     conn.refreshToken || null, conn.expiresAt || null, conn.storyPointsField || null]
  );
}

export async function getJiraConnection(userId) {
  return one('SELECT * FROM jira_connections WHERE user_id = $1', [userId]);
}

export async function deleteJiraConnection(userId) {
  await query('DELETE FROM jira_connections WHERE user_id = $1', [userId]);
}

// Written after a token refresh — the refresh token itself may rotate.
export async function updateJiraTokens(userId, { accessToken, refreshToken, expiresAt }) {
  await query(
    `UPDATE jira_connections
        SET access_token = $2,
            refresh_token = COALESCE($3, refresh_token),
            expires_at = $4,
            updated_at = now()
      WHERE user_id = $1`,
    [userId, accessToken, refreshToken || null, expiresAt || null]
  );
}

// Cached comma-separated issue-type names that count as sub-task-ish on this site.
export async function setJiraIssueTypes(userId, names) {
  await query('UPDATE jira_connections SET issue_types = $2, updated_at = now() WHERE user_id = $1',
    [userId, (names || []).join(',') || null]);
}

export async function setJiraStoryPointsField(userId, fieldId) {
  await query('UPDATE jira_connections SET story_points_field = $2, updated_at = now() WHERE user_id = $1',
    [userId, fieldId]);
}

// --- Bitbucket connection ---
// Schema changes are applied by hand, so create the table on first use rather than
// 500ing on a deploy that skipped init-db.
let bitbucketTable;
function ensureBitbucketTable() {
  bitbucketTable ||= query(`CREATE TABLE IF NOT EXISTS bitbucket_connections (
      user_id      INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      email        TEXT NOT NULL,
      api_token    TEXT NOT NULL,
      workspace    TEXT NOT NULL,
      repos        JSONB NOT NULL DEFAULT '[]'::jsonb,
      bb_uuid      TEXT NOT NULL,
      account_id   TEXT,
      display_name TEXT,
      created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
    );`).catch((e) => { bitbucketTable = null; throw e; });
  return bitbucketTable;
}

export async function saveBitbucketConnection(userId, c) {
  await ensureBitbucketTable();
  return one(
    `INSERT INTO bitbucket_connections
       (user_id, email, api_token, workspace, repos, bb_uuid, account_id, display_name)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (user_id) DO UPDATE SET
       email = EXCLUDED.email, api_token = EXCLUDED.api_token, workspace = EXCLUDED.workspace,
       repos = EXCLUDED.repos, bb_uuid = EXCLUDED.bb_uuid, account_id = EXCLUDED.account_id,
       display_name = EXCLUDED.display_name, updated_at = now()
     RETURNING *`,
    [userId, c.email, c.token, c.workspace, JSON.stringify(c.repos || []), c.uuid, c.accountId || null, c.displayName || null]
  );
}

export async function getBitbucketConnection(userId) {
  await ensureBitbucketTable();
  return one('SELECT * FROM bitbucket_connections WHERE user_id = $1', [userId]);
}

export async function deleteBitbucketConnection(userId) {
  await ensureBitbucketTable();
  await query('DELETE FROM bitbucket_connections WHERE user_id = $1', [userId]);
}

// --- Jira OAuth handshake state ---

export async function createJiraAuthState(state, userId) {
  await query(`DELETE FROM jira_auth_pending WHERE created_at < now() - interval '15 minutes'`);
  await query('INSERT INTO jira_auth_pending (state, user_id) VALUES ($1, $2)', [state, userId]);
}

// Read without consuming — the callback needs to know whose connection this is.
export async function getJiraAuthState(state) {
  if (!state) return null;
  return one(
    `SELECT * FROM jira_auth_pending
      WHERE state = $1 AND created_at >= now() - interval '15 minutes'`,
    [state]
  );
}

export async function finishJiraAuthState(state, error = null) {
  await query('UPDATE jira_auth_pending SET done = TRUE, error = $2 WHERE state = $1', [state, error]);
}

// Polled by the extension; consumes the row once the callback has finished.
export async function takeJiraAuthResult(state) {
  if (!state) return null;
  const row = await getJiraAuthState(state);
  if (!row || !row.done) return null;
  await query('DELETE FROM jira_auth_pending WHERE state = $1', [state]);
  return row;
}

// Replace a day's items wholesale — the submitted list is always authoritative.
async function replaceItems(client, logId, items) {
  await client.query('DELETE FROM log_items WHERE daily_log_id = $1', [logId]);
  for (const [i, it] of items.entries()) {
    await client.query(
      `INSERT INTO log_items (daily_log_id, text, source, status, "order", depth, is_header)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        logId, it.text, it.source || 'morning',
        it.isHeader ? null : (it.status || 'not_done'),
        i, it.depth || 0, !!it.isHeader,
      ]
    );
  }
}

// Record the "before you start work" post at check-in. Returns the daily_log id.
// One row per user per day: check-in creates it, check-out fills it in.
export async function saveStartLog(payload) {
  const { user_id, date, slack_channel_id, slack_thread_ts = null, start_post_ts, items = [] } = payload;
  return tx(async (client) => {
    const { rows } = await client.query(
      `INSERT INTO daily_logs (user_id, date, slack_channel_id, slack_thread_ts, start_post_ts)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (user_id, date) DO UPDATE SET
         slack_channel_id = EXCLUDED.slack_channel_id,
         slack_thread_ts  = EXCLUDED.slack_thread_ts,
         start_post_ts    = EXCLUDED.start_post_ts
       RETURNING id`,
      [user_id, date, slack_channel_id, slack_thread_ts, start_post_ts]
    );
    const logId = rows[0].id;
    await replaceItems(client, logId, items);
    return logId;
  });
}

// A day's stored record plus its items — used to recognise a start-work post we
// made ourselves, without waiting for Slack's search index to catch up.
export async function getDayLog(user_id, date) {
  const log = await one('SELECT * FROM daily_logs WHERE user_id = $1 AND date = $2', [user_id, date]);
  if (!log) return null;
  const items = await all(
    `SELECT text, status, "order", depth, is_header, source
       FROM log_items WHERE daily_log_id = $1 ORDER BY "order"`,
    [log.id]
  );
  return { ...log, items: items.map((i) => ({ ...i, isHeader: !!i.is_header })) };
}

// Save a full day's record in one transaction. Returns the daily_log id.
export async function saveDailyLog(payload) {
  const {
    user_id, date, slack_channel_id, slack_thread_ts,
    start_post_ts, finish_post_ts, mood, achievements_text,
    ai_summary = null, ai_sentiment = null, ai_themes = null,
    items = [],
  } = payload;

  return tx(async (client) => {
    // Check-in may already have created today's row — update it rather than
    // inserting a second row for the same date. COALESCE keeps the start post ts
    // that check-in wrote when this call doesn't carry one.
    const { rows } = await client.query(
      `INSERT INTO daily_logs
         (user_id, date, slack_channel_id, slack_thread_ts, start_post_ts,
          finish_post_ts, mood, achievements_text, ai_summary, ai_sentiment, ai_themes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (user_id, date) DO UPDATE SET
         slack_channel_id  = EXCLUDED.slack_channel_id,
         slack_thread_ts   = EXCLUDED.slack_thread_ts,
         start_post_ts     = COALESCE(EXCLUDED.start_post_ts, daily_logs.start_post_ts),
         finish_post_ts    = EXCLUDED.finish_post_ts,
         mood              = EXCLUDED.mood,
         achievements_text = EXCLUDED.achievements_text,
         ai_summary        = EXCLUDED.ai_summary,
         ai_sentiment      = EXCLUDED.ai_sentiment,
         ai_themes         = EXCLUDED.ai_themes
       RETURNING id`,
      [user_id, date, slack_channel_id, slack_thread_ts, start_post_ts,
       finish_post_ts, mood, achievements_text, ai_summary, ai_sentiment,
       ai_themes ? JSON.stringify(ai_themes) : null]
    );
    const logId = rows[0].id;
    await replaceItems(client, logId, items);
    return logId;
  });
}

// Allow running `node src/db.js` to initialize the database.
if (import.meta.url === `file://${process.argv[1]}`) {
  await initSchema();
  await pool.end();
}

// --- Jira live updates (webhooks) ---
let watchTable;
function ensureWatchTable() {
  watchTable ||= query(JIRA_WATCH_SQL).catch((e) => { watchTable = null; throw e; });
  return watchTable;
}

export async function getJiraWatch(userId) {
  await ensureWatchTable();
  return one('SELECT * FROM jira_watch WHERE user_id = $1', [userId]);
}

export async function saveJiraWatch(userId, w) {
  await ensureWatchTable();
  await query(
    `INSERT INTO jira_watch (user_id, account_id, webhook_id, expires_at, status, detail, checked_at)
     VALUES ($1, $2, $3, $4, $5, $6, now())
     ON CONFLICT (user_id) DO UPDATE SET
       account_id = EXCLUDED.account_id, webhook_id = EXCLUDED.webhook_id, expires_at = EXCLUDED.expires_at,
       status = EXCLUDED.status, detail = EXCLUDED.detail, checked_at = now()`,
    [userId, w.accountId ?? null, w.webhookId ?? null, w.expiresAt ?? null, w.status ?? null, w.detail ?? null]
  );
}

export async function deleteJiraWatch(userId) {
  await ensureWatchTable();
  await query('DELETE FROM jira_watch WHERE user_id = $1', [userId]);
}

// Jira says these people's tickets changed: bump their clock.
export async function markJiraChanged(accountIds) {
  const ids = [...new Set(accountIds.filter(Boolean))];
  if (!ids.length) return 0;
  await ensureWatchTable();
  const r = await query('UPDATE jira_watch SET changed_at = now() WHERE account_id = ANY($1) RETURNING user_id', [ids]);
  return (r.rows || []).map((x) => x.user_id);
}

// --- Web Push: wake the extension when Jira reports a change ---
// One row per browser that turned Pip on (a person can have several).
const PUSH_SQL = `
    CREATE TABLE IF NOT EXISTS push_subs (
      endpoint    TEXT PRIMARY KEY,
      user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      sub         JSONB NOT NULL,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS push_subs_user ON push_subs (user_id);`;
let pushTable;
function ensurePushTable() {
  pushTable ||= query(PUSH_SQL).catch((e) => { pushTable = null; throw e; });
  return pushTable;
}
export async function savePushSub(userId, sub) {
  await ensurePushTable();
  await query(
    `INSERT INTO push_subs (endpoint, user_id, sub) VALUES ($1, $2, $3)
     ON CONFLICT (endpoint) DO UPDATE SET user_id = EXCLUDED.user_id, sub = EXCLUDED.sub`,
    [sub.endpoint, userId, JSON.stringify(sub)]
  );
}
export async function deletePushSub(endpoint) {
  await ensurePushTable();
  await query('DELETE FROM push_subs WHERE endpoint = $1', [endpoint]);
}
export async function pushSubsFor(userIds) {
  if (!userIds.length) return [];
  await ensurePushTable();
  return (await query('SELECT endpoint, sub FROM push_subs WHERE user_id = ANY($1)', [userIds])).rows || [];
}
