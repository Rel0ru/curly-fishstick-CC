import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanTitle, hideKeys, startedByTask, taskName } from "../src/clean.js";

const secret = "Ab3-Cd4_Ef5Gh6Ij7Kl8Mn9Op0Qr1St2Uv3Wx4Yz5Ab6Cd7";

test("login cookies are hidden in every form they get pasted in", () => {
  for (const text of [
    `github.com\tTRUE\t/\tTRUE\t1789568668\tuser_session\t${secret}`,
    `Cookie: a=1; user_session=${secret}`,
    `curl -H 'cookie: user_session=${secret}' https://x`,
    `{"httpOnly": true, "name": "user_session", "path": "/", "value": "${secret}"}`,
    `{\\"name\\": \\"sessionid\\", \\"value\\": \\"${secret}\\"}`,
  ]) {
    const out = hideKeys(text);
    assert.ok(!out.includes(secret), text);
    assert.ok(out.includes("[hidden cookie]"), text);
  }
});
test("named secrets and common keys are hidden, and the name stays", () => {
  assert.equal(hideKeys(`INKBOX_API_KEY=${secret}`), "INKBOX_API_KEY=[hidden value]");
  assert.equal(hideKeys(`"APP_SECRET": "${secret}"`), '"APP_SECRET": "[hidden value]"');
  assert.equal(hideKeys("use xai-" + "a1".repeat(20) + " now"), "use [hidden key] now");
});
test("ordinary code and text stay as they were", () => {
  for (const text of [
    "const API_KEY = process.env.API_KEY;",
    "CODE_SESSIONS_KEY=[hidden key]",
    '"set-cookie": await startLogin(env)',
    '{"name": "session-saver", "version": "1.0.0"}',
    "Cookie: none needed",
    "The TOKEN: see the docs",
  ]) assert.equal(hideKeys(text), text);
});
test("slash-command sessions get a readable title", () => {
  assert.equal(cleanTitle("<command-name>/login</command-name> <command-message>login</command-message> <command-args></command-args>"), "/login");
  assert.equal(cleanTitle("<command-name>/plan</command-name> <command-message>plan</command-message> <command-args>fix the gau"), "/plan fix the gau");
  assert.equal(cleanTitle("<local-command-stdout>ok"), "");
  assert.equal(cleanTitle("Fix the gauge"), "Fix the gauge");
});
test("a scheduled run is named after its task", () => {
  assert.equal(taskName('This task fired at Dec 30, 2026 4:55pm UTC. Fired by routine "System "health" check" (trigger_id: trig_01).'), 'System "health" check');
  assert.equal(taskName("Something else"), "Scheduled task");
});
test("scheduled runs are recognized whether they ran on time or by hand", () => {
  const record = 'This task fired at Thu 2026-12-31 02:19:54 UTC. Treat this as the current date and time. Fired by routine "System health check" (trigger_id: trig_01).';
  const byHand = `Check the site.\n<system-reminder>${record}</system-reminder>\n<system-reminder>\nThis task was run by hand.\n</system-reminder>`;
  assert.ok(startedByTask({ kind: "user", tool: "", text: byHand }));
  assert.equal(taskName(byHand), "System health check");
  assert.ok(startedByTask({ kind: "system", tool: "routine_fire", text: record }));
  assert.ok(!startedByTask({ kind: "user", tool: "", text: `What does "${record}" mean?` }));
  assert.ok(!startedByTask({ kind: "output", tool: "Bash", text: byHand }));
});
