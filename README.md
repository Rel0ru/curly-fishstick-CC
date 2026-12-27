# Code sessions

Saves Claude Code sessions to a private database and makes them searchable from a phone.

A hook runs when you send a message and when Claude finishes a reply. It sends whatever the transcript gained to a
Cloudflare Worker, which stores it in D1 with a full-text index. The search page shows matching sessions with their
repo, date and a link back to Claude.

Live: https://code-sessions.reloru.workers.dev (password protected)

## What is saved

Your messages, Claude's replies, thinking summaries, commands, command output (including long output that Claude Code
keeps in a separate file), subagents, and hidden system text. Pictures are not saved.

Before anything leaves the session, the hook replaces the value of every environment variable whose name looks like a
secret, and anything shaped like a common key. Before storing it, the Worker also replaces login cookies and values
written as `SOME_TOKEN=…`. A secret in none of these groups would still be saved.

## Setting it up

1. Open the one-time setup link, choose a password, and copy the `CODE_SESSIONS_KEY=…` line it shows.
2. Add that line to the cloud environment's environment variables.
3. Add this to the environment's setup script, after it writes `~/.claude/settings.json`:

   ```bash
   curl -fsSL https://code-sessions.reloru.workers.dev/install.sh | bash
   ```

The environment's network access has to allow `code-sessions.reloru.workers.dev`.

On any other machine, run the installer once with the key, then send what is already there:

```bash
curl -fsSL https://code-sessions.reloru.workers.dev/install.sh | CODE_SESSIONS_KEY=cs_… bash && python3 ~/.claude/code-sessions/save-session.py --all
```

If nothing shows up, read `~/.claude/code-sessions/log.txt` in the session.

To stop saving, remove the installer line from the setup script. To lock out a leaked key, use **New key** on the page.

## Development

```bash
npm ci
npx wrangler d1 migrations apply code-sessions --local
npm run dev
npm test
```
