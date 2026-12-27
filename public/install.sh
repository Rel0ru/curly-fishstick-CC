#!/bin/bash
# Installs the hook that saves Claude Code sessions. Safe to run again: it replaces its own entries only.
# Cloud environments read the key from the CODE_SESSIONS_KEY variable at run time. Elsewhere, set that variable
# for this command and the key is kept in ~/.claude/code-sessions/key.
set -euo pipefail
URL="${CODE_SESSIONS_URL:-https://code-sessions.reloru.workers.dev}"
D="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
S="$D/settings.json"
umask 077
mkdir -p "$D/code-sessions"
curl -fsSL --retry 3 "$URL/save-session.py" -o "$D/code-sessions/new.py"
python3 -c 'import ast,sys; ast.parse(open(sys.argv[1]).read())' "$D/code-sessions/new.py"
mv -f "$D/code-sessions/new.py" "$D/code-sessions/save-session.py"
if [ -n "${CODE_SESSIONS_KEY:-}" ]; then printf '%s\n' "$CODE_SESSIONS_KEY" > "$D/code-sessions/key"; fi
[ -s "$S" ] || echo '{}' > "$S"
jq --arg run "python3 \"$D/code-sessions/save-session.py\"" '
  reduce ("UserPromptSubmit", "Stop") as $event (.;
    .hooks[$event] = ([(.hooks[$event] // [])[] | select(any(.hooks[]?; (.command // "") | contains("code-sessions/save-session.py")) | not)]
      + [{hooks: [{type: "command", command: $run, async: true, timeout: 300}]}]))' "$S" > "$S.new"
mv -f "$S.new" "$S"
echo "code-sessions: hook installed in $S"
