import importlib.util, json, unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location("hook", Path(__file__).parent.parent / "public" / "save-session.py")
hook = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hook)


def read(*lines, mask=lambda t: t):
    reader = hook.Reader(mask)
    return reader, [p for line in lines for p in reader.read(json.dumps(line).encode() + b"\n")]


class Mask(unittest.TestCase):
    def test_hides_environment_secrets_in_every_form(self):
        mask = hook.make_mask({"CLOUDFLARE_API_TOKEN": "abc/def+123456789", "HOME": "/root", "MY_KEY": "1"})
        out = mask("raw abc/def+123456789 url abc%2Fdef%2B123456789 b64 YWJjL2RlZisxMjM0NTY3ODk= home /root 1")
        self.assertNotIn("def", out)
        self.assertEqual(out.count("[hidden CLOUDFLARE_API_TOKEN]"), 3)
        self.assertIn("home /root 1", out)

    def test_hides_common_key_shapes(self):
        mask = hook.make_mask({})
        samples = ["sk-ant-" + "a1" * 20, "ghp_" + "a1" * 18, "hf_" + "aB" * 17, "AKIA" + "A1" * 8, "cs_" + "0a" * 24,
                   "eyJhbGciOiJI.eyJzdWIiOiIx.c2lnbmF0dXJl", "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----"]
        for sample in samples:
            self.assertNotIn(sample, mask(f"x {sample} y"), sample)
        self.assertEqual(mask("postgres://me:hunter2@db/x"), "postgres://[hidden login]@db/x")
        self.assertEqual(mask("see https://claude.ai/code/session_01abc"), "see https://claude.ai/code/session_01abc")


class Read(unittest.TestCase):
    def test_reads_each_part_and_names_the_command_of_a_result(self):
        reader, pieces = read(
            {"type": "user", "uuid": "u1", "timestamp": "2026-12-26T00:00:00Z", "message": {"content": "Fix the  gauge"}},
            {"type": "assistant", "uuid": "a1", "message": {"content": [
                {"type": "thinking", "thinking": "Look first"},
                {"type": "tool_use", "id": "t1", "name": "Bash", "input": {"command": "ls", "description": "List"}}]}},
            {"type": "user", "uuid": "u2", "message": {"content": [
                {"type": "tool_result", "tool_use_id": "t1", "content": [{"type": "text", "text": "a.js"}, {"type": "image"}]}]}},
            {"type": "ai-title", "aiTitle": "Gauge fix"})
        self.assertEqual([(p["kind"], p["tool"], p["text"]) for p in pieces], [
            ("user", "", "Fix the  gauge"), ("thinking", "", "Look first"),
            ("command", "Bash", "ls\ndescription: List"), ("output", "Bash", "a.js\n[image]")])
        self.assertEqual((reader.title, reader.first), ("Gauge fix", "Fix the gauge"))
        self.assertEqual(len({p["id"] for p in pieces}), 4)

    def test_message_sent_while_working_counts_as_the_users(self):
        _, pieces = read({"type": "attachment", "uuid": "q", "attachment": {"type": "queued_command", "prompt": "also this"}})
        self.assertEqual([(p["kind"], p["text"]) for p in pieces], [("user", "also this")])

    def test_long_text_is_split_and_bad_lines_are_skipped(self):
        reader, pieces = read({"type": "user", "uuid": "u", "message": {"content": "x" * (hook.PIECE_CHARS + 5)}})
        self.assertEqual([len(p["text"]) for p in pieces], [hook.PIECE_CHARS, 5])
        self.assertEqual(list(reader.read(b"{broken\n")), [])


if __name__ == "__main__":
    unittest.main()
