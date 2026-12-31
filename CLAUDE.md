# Code sessions

One Cloudflare Worker (`src/index.js`), static files (`public/`), one D1 database (`migrations/`). No build step.

## Checks

`npm test` runs the search-query tests (Node) and the hook tests (Python standard library only).

## Deploy

GitHub Actions (`.github/workflows/deploy.yml`) runs on push to `main`: tests, D1 migrations, `wrangler deploy`. It needs
the Actions secrets `CLOUDFLARE_API_TOKEN` (Workers Scripts and D1 edit) and `CLOUDFLARE_ACCOUNT_ID`.

## How it fits together

- `public/save-session.py` is the hook and `public/install.sh` adds it to `~/.claude/settings.json`. Both are served by the
  Worker, so a deploy updates them. Containers pick up a new hook when their setup script runs again.
- The hook must never slow down or fail a session: it forks, and errors go to `~/.claude/code-sessions/log.txt`.
- A piece's id comes from the transcript line's uuid, so sending the same lines twice adds nothing.
- Keys are hidden twice: by the hook, which knows the environment's values, and by `src/clean.js` on arrival. Add new
  patterns to `src/clean.js`, since installed hooks don't update themselves.
- `pieces_fts` is an external-content FTS5 table kept in step by triggers. Change `pieces` only with INSERT and DELETE.
- `sessions.task` holds the scheduled task's name for runs started by one, taken from Claude Code's record of
  the start (`startedByTask` in `src/clean.js`). The list leaves those out unless the request has `scheduled=true`.
- Three credentials, stored as hashes in `auth`: a one-time setup code, the page password, and the hook's key, which can only add.
- Saved text is untrusted: `public/app.js` builds the page from text nodes only.
- To reset the password, put the SHA-256 of a new random code in `auth` as `setup_code` with an `expires_at` in
  milliseconds, then open `/setup#<code>`.
