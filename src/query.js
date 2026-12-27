// Turns what someone types into an FTS5 query. Every word must appear; "quoted words" must appear together;
// the last word also matches longer words that start with it. Punctuation inside a word, as in ~/.claude.json,
// becomes a phrase, so all its parts must sit next to each other.
export function ftsQuery(text) {
  const parts = [...text.matchAll(/"([^"]*)"|(\S+)/g)]
    .map((m) => ({ text: (m[1] ?? m[2]).replaceAll('"', " "), quoted: m[1] !== undefined }))
    .filter((p) => /[\p{L}\p{N}]/u.test(p.text));
  return parts
    .map((p, i) => `"${p.text}"${i === parts.length - 1 && !p.quoted && /[\p{L}\p{N}]$/u.test(p.text) ? "*" : ""}`)
    .join(" AND ");
}
