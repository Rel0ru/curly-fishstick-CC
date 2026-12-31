-- The scheduled task's name when a session was started by one, otherwise empty. Claude Code records the start as a
-- "routine_fire" system piece ahead of Claude's first reply. One that comes later only woke a session that already existed.
ALTER TABLE sessions ADD COLUMN task TEXT NOT NULL DEFAULT '';

UPDATE sessions SET task = (
  SELECT CASE WHEN instr(p.text, 'Fired by routine "') > 0
    THEN substr(substr(p.text, instr(p.text, 'Fired by routine "') + 18), 1, instr(substr(p.text, instr(p.text, 'Fired by routine "') + 18), '" (') - 1)
    ELSE 'Scheduled task' END
  FROM pieces p WHERE p.session_id = sessions.id AND p.tool = 'routine_fire' ORDER BY p.n LIMIT 1
) WHERE id IN (
  SELECT f.session_id FROM pieces f WHERE f.kind = 'system' AND f.tool = 'routine_fire'
    AND NOT EXISTS (SELECT 1 FROM pieces c WHERE c.session_id = f.session_id AND c.kind = 'claude' AND c.n < f.n)
);
