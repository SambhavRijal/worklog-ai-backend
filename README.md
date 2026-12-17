# WorkLog AI — backend

Node + Express + Postgres. Serves the [extension](../worklog-ai-extension): finishes the
Slack OAuth handshake, reads and posts to Slack **as each signed-in user**, and stores
the daily log.

There is **no shared Slack token** — every request is attributed to whoever's session
made it, and an unauthenticated request is rejected rather than silently posted as
someone else.

```
src/
  server.js     the HTTP API
  slack.js      everything that talks to Slack
  parse.js      splits posts into items; reads statuses back out
  db.js         SQLite schema + data access
scripts/
  debug-thread.js   diagnose "daily-updates thread not found"
  migrate-sqlite-to-postgres.js  one-time import from the old SQLite file
docs/SLACK_SETUP.md creating the Slack app
```

## Run it

```bash
npm install
# set DATABASE_URL in .env first
npm run init-db     # creates the tables
npm start
```

Any Postgres works — local, Supabase, Neon, RDS. Use the **direct/session** connection
string for a long-lived server, not a transaction pooler.

Sanity check: `curl http://localhost:8787/health`

## Configuration

Copy `.env.example` to `.env` and fill it in. The ones that matter:

| Variable | Notes |
|---|---|
| `DATABASE_URL` | Postgres connection string. TLS is enabled automatically for non-localhost hosts; set `PGSSL=disable` to force it off. |
| `PUBLIC_URL` | Where a **browser** can reach this backend. The OAuth redirect is `<PUBLIC_URL>/auth/slack/callback` and must match the Slack app exactly. |
| `SLACK_CLIENT_ID` / `SLACK_CLIENT_SECRET` | From the Slack app. The **secret belongs only here** — never in the extension. |
| `START_MARKER` | Phrase identifying a start-work post. |
| `START_HEADER` / `FINISH_HEADER` | Headers when composing. `START_HEADER` **must contain** `START_MARKER`, or check-out can't find what check-in posted (the server warns at startup if not). |
| `THREAD_ANCHOR` | Phrase identifying the daily workflow message everyone replies under. |

`PUBLIC_URL` must equal `BACKEND_URL` in the extension's `src/config.js`.

## API

| Endpoint | Purpose |
|---|---|
| `GET /auth/slack/callback` | Slack redirects here; finishes the OAuth exchange |
| `GET /auth/slack/session` | Extension collects the session for its `state` (one-shot) |
| `POST /auth/jira/start` | Begin the Jira OAuth round trip (returns `authUrl`) |
| `GET /auth/jira/callback` | Atlassian redirects here; stores the connection |
| `GET /auth/jira/session` | Extension polls for the result of its `state` |
| `GET /jira/status` | Is Jira linked for me? |
| `POST /jira/disconnect` | Unlink Jira |
| `GET /jira/today` | My sprint sub-tasks (`?mode=checkin` or `checkout`) |
| `GET /jira/month` | Story points this month — issues whose "Task Weight Counted As" falls in the current month (`?tz=` minutes east of UTC) |
| `GET /me/task-weight` | My positions (`{ positions: [{ id, name, weight }], activeId }`) — weight is the month's 100% story-point target |
| `POST /me/task-weight` | Save positions + which one is current; `/jira/month` returns the current one as `target` |
| `GET /jira/month/tasks` | The tickets behind this month's total (counted-at value, points, status, time vs estimate, description preview) — for the modal's side panel, fetched only when opened |
| `GET /jira/board` | Both ticket lists in one call: `today` (sprint sub-tasks that moved today, `doneToday` = points earned today) and `next` (still To Do / In Progress) |
| `GET /jira/open` | Everything assigned to me in the open sprint that isn't done, with `priority` — for Pip's dock on every tab |
| `GET /jira/changes` | When Jira last told us your tickets changed (`changedAt`, `live`). One row read, no Jira call; Pip polls it every 30s |
| `POST /jira/webhook` | Jira calls this when a ticket assigned to a user changes (webhook registered per user, renewed automatically). Verified by the signed token or the URL key |
| `GET /me/prefs` · `POST /me/prefs` | Per-user switches: `slackPosting` (off = read-only Jira view, no Slack), `startReminder`, `finishReminder`, `punchInModal` |
| `GET /day/finished` | Has today's "before you finish work" been posted (via WorkLog or straight in Slack)? |
| `POST /me/snapshot` | Save the day's numbers (points, run rate, needed, on pace…) to `daily_stats`, one row per user per day |
| `GET /day/checkin` | Items still open on the last day worked, + today's thread |
| `POST /day/start` | Posts the start-work message into that thread |
| `GET /day/today` | Today's start-work post + parsed items |
| `POST /day/post` | Posts the finish-work reply, stores the day |

Everything under `/day/*` needs an `X-Session` header and returns **401** without one.

## Slack scopes

`search:read`, `chat:write`, `users:read`, `channels:history`, `groups:history` — all as
**User** token scopes, not Bot. Posts are made as the person, not a bot.

`search:read` requires a **paid** Slack plan.

`channels:history` / `groups:history` let the backend read the daily-updates channel
directly, which is the only way to find today's thread when you're the first to report —
Slack search doesn't reliably index workflow/bot posts and lags several minutes behind.

## Deploying

Anything that runs Node with a persistent disk (the SQLite file holds user tokens). After
deploying, update `PUBLIC_URL` here, plus `BACKEND_URL` and `host_permissions` in the
extension — then re-register the redirect URL in Slack.

Tighten `cors()` in `server.js` to your real origins before exposing it publicly.

## Migrating from the old SQLite build

Carries users (with their Slack tokens, so nobody re-authorises), sessions, and history:

```bash
npm i -D better-sqlite3        # only needed for the migration
node scripts/migrate-sqlite-to-postgres.js /path/to/worklog.db
```

Re-runnable — every insert upserts on a natural key, so a second run updates rather than
duplicating.

Two things to know:

- **Copy the `-wal` file too.** SQLite in WAL mode keeps recent writes in
  `worklog.db-wal`; moving only `worklog.db` silently loses them.
- **Row counts shrink.** `daily_logs` is now `UNIQUE (user_id, date)`, so days that had
  duplicate rows in the old schema collapse into one. That's the fix, not data loss.

## Jira (optional)

Create an OAuth 2.0 (3LO) app at
[developer.atlassian.com/console/myapps](https://developer.atlassian.com/console/myapps/):

1. **Permissions → Jira API** → add `read:jira-work` and `read:jira-user`
2. **Authorization → OAuth 2.0 (3LO)** → callback URL `<PUBLIC_URL>/auth/jira/callback`
3. **Settings → Authentication details** → copy the client ID and secret into
   `JIRA_CLIENT_ID` / `JIRA_CLIENT_SECRET`

`offline_access` is requested automatically — without it the connection would die after
an hour, since Atlassian access tokens are short-lived. Refresh tokens rotate on every
use, and `callJira()` persists the new one.

Leave the two variables blank to disable Jira: `/jira/status` reports
`configured: false` and the extension hides the panel.

### What each modal pulls

Both queries are scoped to **open sprints**, **assigned to you**, and **sub-tasks only**
(`issuetype IN subTaskIssueTypes()`, which covers sub-task bugs too — that's the level
work is actually tracked at; parent stories are containers).

| Modal | Statuses | Time filter |
|---|---|---|
| Before you **start** work | To Do, In Progress | none — what's on your plate doesn't depend on when it last moved |
| Before you **finish** work | In Progress, Review, In QA, Done, Live | `status CHANGED AFTER startOfDay()` |

Check-out needs that filter or you get the sprint's entire Done column every evening
instead of the few you actually finished. `startOfDay()` resolves in the Jira user's own
timezone.

Override with `JIRA_CHECKIN_STATUSES` / `JIRA_CHECKOUT_STATUSES` (comma-separated) if
your workflow uses different names — they must match Jira exactly.

Sites without Jira Software have no Sprint field, so `openSprints()` is a JQL *error*
rather than an empty result. The query retries without the sprint clause in that case.

Read-only by design — the granted scopes cannot write to Jira.

## Bitbucket (read-only)

People link Bitbucket from the extension's Settings with their Atlassian email and a
scoped API token (`read:user`, `read:workspace`, `read:repository` and
`read:pullrequest`, all `:bitbucket`). `POST /bitbucket/connect` checks the token and
saves it in `bitbucket_connections`. The table is made on first use, so no `init-db`
is needed. No env vars are needed either.

| Route | Returns |
|---|---|
| `GET /bitbucket/status` | `{ connected, workspace, repos, displayName }` |
| `POST /bitbucket/connect` / `disconnect` | store / delete the token |
| `GET /bitbucket/prs` | `{ mine, toPush, waiting }` |
| `GET /bitbucket/ticket-prs?key=JBV1-1` | PRs whose branch or title has the key |
| `GET /bitbucket/diffstat?repo=&id=` | `{ files, lines, added, removed, tooBig, list }` |
| `GET /bitbucket/diff?repo=&id=` | raw diff (text) |
| `GET /bitbucket/activity?repo=&id=` | comments, approvals, updates |
| `GET /bitbucket/commits?repo=&since=` | your commits, with author email |

`repo` must be one of the person's connected repos. When Bitbucket rejects a stored
token, the response is a `409 { reconnect: true }`, because a `401` would tell the
extension its WorkLog session is gone.

## Growth OS routes

`src/growth.js` serves the extension's Growth OS dashboard. The route list is at the
top of that file. The read routes need only the existing scopes. The Jira write
routes (`/growth/jira/start`, `/review` and `/comment`) need `JIRA_WRITE=true` plus
`write:jira-work` on the Atlassian app (see `.env.example`). Each step reports
success or failure on its own, so one refused write doesn't hide the others.
`/growth/slack/send` posts as the signed-in user. It only runs after the person
clicks Send on a draft.
