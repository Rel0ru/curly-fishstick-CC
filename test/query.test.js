import assert from "node:assert/strict";
import { test } from "node:test";
import { ftsQuery } from "../src/query.js";

test("every word must match and the last one also matches longer words", () => {
  assert.equal(ftsQuery("time zone"), '"time" AND "zone"*');
});
test("punctuation inside a word stays together as a phrase", () => {
  assert.equal(ftsQuery("~/.claude.json"), '"~/.claude.json"*');
});
test("quoted words are searched as one phrase", () => {
  assert.equal(ftsQuery('"depth of 3" script'), '"depth of 3" AND "script"*');
});
test("nothing searchable gives an empty query, and stray quotes can't break the syntax", () => {
  assert.equal(ftsQuery("--- ()"), "");
  assert.equal(ftsQuery('say "hi'), '"say" AND " hi"*');
});
