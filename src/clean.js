// The hook hides keys before sending. This runs again on everything that arrives, so a new pattern here
// covers every machine at once, including ones with an older copy of the hook.
const HIDDEN = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "private key"],
  [/\b(?:sk-[\w-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_\w{40,}|glpat-[\w-]{18,})/g, "key"],
  [/\b(?:cf(?:ut|at|k)_[\w-]{30,}|hf_[A-Za-z0-9]{30,}|r8_[A-Za-z0-9]{30,}|xai-[A-Za-z0-9]{20,}|cs_[0-9a-f]{48}\b)/g, "key"],
  // Login cookies: a cookies.txt line, a Cookie header, or a browser extension's JSON export.
  [/(\t(?:TRUE|FALSE)\t\/\S*\t(?:TRUE|FALSE)\t\d+\t[^\t\n]+\t)[^\s"'`<]+/g, "cookie"],
  [/(\b(?:set-)?cookie["']?: ?["']?)[\w.-]+=[^\n"'`]{8,}/gi, "cookie"],
  [/(\\?"name\\?": ?\\?"[^"\\\n]*(?:sess|token|auth|sid|csrf|ct0|clearance|login)[^"\\\n]*\\?"[^{}]{0,400}?\\?"value\\?": ?\\?")[^"\\]+/gi, "cookie"],
  // SOME_TOKEN=value and "SOME_KEY": "value", when the value is long and has a digit in it.
  [/(\b[A-Z][A-Z0-9_]{0,60}(?:TOKEN|SECRET|PASSWORD|KEY|PAT)\\?["']? ?[=:] ?\\?["']?)(?=[\w+\/.=-]*\d)[\w+\/.=-]{20,}/g, "value"],
];

export function hideKeys(text) {
  for (const [pattern, label] of HIDDEN)
    text = text.replace(pattern, (_, before) => `${typeof before === "string" ? before : ""}[hidden ${label}]`);
  return text;
}

// Claude Code records what started a scheduled run in its own "routine_fire" piece, or at the end of the first message.
export const startedByTask = (p) =>
  p.kind === "system"
    ? p.tool === "routine_fire"
    : p.kind === "user" && /<system-reminder>\s*This task fired at [^\n]+ Fired by [^\n]+ \(trigger_id: trig_/.test(p.text);

// The record names the task: Fired by routine "Nightly check" (trigger_id: …).
export const taskName = (text) => text.match(/Fired by [^"\n]*"(.+)" \(/)?.[1].slice(0, 200) ?? "Scheduled task";

// A session opened with a slash command starts with tags; "/login" is the readable part.
export function cleanTitle(title) {
  const command = title.match(/<command-name>([^<]*)/);
  if (command) return `${command[1]} ${title.match(/<command-args>([^<]*)/)?.[1] ?? ""}`.trim();
  return title.startsWith("<local-command") ? "" : hideKeys(title);
}
