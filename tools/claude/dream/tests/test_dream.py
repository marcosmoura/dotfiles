"""Tests for skills/dream/dream.py. Stdlib only.

Run: python3 -m unittest discover -s tools/claude/dream/tests -v
"""
import importlib.util
import io
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import types
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

SCRIPT = Path(__file__).resolve().parents[1] / "skills" / "dream" / "dream.py"
DREAM_VARS = ("DREAM_MEMORY_ROOT", "DREAM_MIN_HOURS", "DREAM_MIN_SESSIONS", "DREAM_MEMORY_DIR",
              "DREAM_RUNNING", "DREAM_AGENT_CMD", "DREAM_CLAUDE_MODEL", "DREAM_CLAUDE_EFFORT",
              "CURSOR_PROJECT_DIR", "GEMINI_PROJECT_DIR")


def load(home, **env):
    """Import dream.py with HOME (and any DREAM_* overrides) set, since its constants are read at import."""
    with mock.patch.dict(os.environ, {"HOME": str(home)}):
        for k in DREAM_VARS:
            os.environ.pop(k, None)
        os.environ.update(env)
        spec = importlib.util.spec_from_file_location("dream_under_test", SCRIPT)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
    return mod


_IMPORT_HOME = tempfile.mkdtemp(prefix="dream-import-home-")
dream = load(_IMPORT_HOME)


def tearDownModule():
    shutil.rmtree(_IMPORT_HOME, ignore_errors=True)


def write_jsonl(path, records, mtime=None):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w") as f:
        for r in records:
            f.write(r if isinstance(r, str) else json.dumps(r))
            f.write("\n")
    if mtime is not None:
        os.utime(path, (mtime, mtime))
    return path


def claude_user(text):
    return {"type": "user", "message": {"content": text}}


def claude_assistant(text):
    return {"type": "assistant", "message": {"content": [{"type": "text", "text": text}]}}


def git(repo, *args):
    return subprocess.run(["git", "-C", str(repo), *args], capture_output=True, text=True, check=True).stdout.strip()


def run_main(*argv):
    out = io.StringIO()
    with redirect_stdout(out):
        dream.main(list(argv))
    return out.getvalue()


class DreamTestCase(unittest.TestCase):
    """Every test gets a fresh fake HOME, isolated git config and default gates."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="dream-test-")).resolve()
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.home = self.tmp / "home"
        self.home.mkdir()
        gitconfig = self.tmp / "gitconfig"
        gitconfig.write_text("")
        env = mock.patch.dict(os.environ, {"HOME": str(self.home), "GIT_CONFIG_GLOBAL": str(gitconfig),
                                           "GIT_CONFIG_NOSYSTEM": "1"})
        env.start()
        self.addCleanup(env.stop)
        for k in DREAM_VARS:
            os.environ.pop(k, None)
        for name, value in (("HOME", self.home), ("SHARED", self.home / ".agents" / "memory"),
                            ("MIN_HOURS", 24.0), ("MIN_SESSIONS", 3)):
            p = mock.patch.object(dream, name, value)
            p.start()
            self.addCleanup(p.stop)
        self.cwd = "/work/proj"

    def claude_dir(self, cwd=None):
        return self.home / ".claude" / "projects" / dream.slug(cwd or self.cwd)

    def add_claude_session(self, sid, first, mtime=None, cwd=None):
        return write_jsonl(self.claude_dir(cwd) / f"{sid}.jsonl",
                           [claude_user(first), claude_assistant(f"reply to {first}")], mtime)

    def make_pending_repo(self, m):
        m = Path(m)
        m.mkdir(parents=True, exist_ok=True)
        git(m, "init", "-q")
        git(m, "config", "user.name", "t")
        git(m, "config", "user.email", "t@t")
        (m / "MEMORY.md").write_text("# Memory index\n")
        git(m, "add", "-A")
        git(m, "commit", "-q", "-m", "init")
        git(m, "branch", dream.BRANCH)
        return m


# ---------- pure helpers ------------------------------------------------------------------------

class ImportTimeConfigTests(unittest.TestCase):
    def test_defaults_come_from_home_when_no_env_is_set(self):
        home = Path(tempfile.mkdtemp(prefix="dream-import-"))
        self.addCleanup(shutil.rmtree, home, True)
        mod = load(home)
        self.assertEqual(mod.HOME, home)
        self.assertEqual(mod.SHARED, home / ".agents" / "memory")
        self.assertEqual(mod.MIN_HOURS, 24.0)
        self.assertEqual(mod.MIN_SESSIONS, 3)

    def test_env_overrides_are_read_at_import(self):
        home = Path(tempfile.mkdtemp(prefix="dream-import-"))
        self.addCleanup(shutil.rmtree, home, True)
        mod = load(home, DREAM_MEMORY_ROOT=str(home / "mem"), DREAM_MIN_HOURS="1.5", DREAM_MIN_SESSIONS="7")
        self.assertEqual(mod.SHARED, home / "mem")
        self.assertEqual(mod.MIN_HOURS, 1.5)
        self.assertEqual(mod.MIN_SESSIONS, 7)


class SlugAndCacheTests(DreamTestCase):
    def test_slug_replaces_every_non_alphanumeric_character_with_a_dash(self):
        self.assertEqual(dream.slug("/Users/me/my proj.v2_x"), "-Users-me-my-proj-v2-x")
        self.assertEqual(dream.slug(Path("/a/b")), "-a-b")

    def test_cache_is_a_stable_twelve_char_hash_under_home_cache(self):
        c = dream.cache("/some/memory")
        self.assertEqual(c.parent, self.home / ".cache" / "dream")
        self.assertRegex(c.name, r"^[0-9a-f]{12}$")
        self.assertEqual(c, dream.cache(Path("/some/memory")))
        self.assertNotEqual(c, dream.cache("/other/memory"))


class MemoryDirTests(DreamTestCase):
    def test_dream_memory_dir_overrides_every_harness_and_expands_the_tilde(self):
        os.environ["DREAM_MEMORY_DIR"] = "~/custom/mem"
        for h in ("claude", "codex", "gemini", "cursor", "opencode", "custom"):
            self.assertEqual(dream.memory_dir(h, self.cwd, "/t/x.jsonl"), self.home / "custom" / "mem")

    def test_claude_uses_the_project_folder_next_to_its_transcripts(self):
        self.assertEqual(dream.memory_dir("claude", self.cwd), self.claude_dir() / "memory")

    def test_claude_prefers_the_transcript_folder_when_given(self):
        self.assertEqual(dream.memory_dir("claude", self.cwd, "/x/y/abc.jsonl"), Path("/x/y/memory"))

    def test_gemini_uses_its_project_tmp_folder_when_the_project_is_registered(self):
        p = self.home / ".gemini" / "projects.json"
        p.parent.mkdir(parents=True)
        p.write_text(json.dumps({"projects": {self.cwd: "proj-abc"}}))
        self.assertEqual(dream.gemini_name(self.cwd), "proj-abc")
        self.assertEqual(dream.memory_dir("gemini", self.cwd), self.home / ".gemini/tmp/proj-abc/memory")

    def test_gemini_falls_back_to_the_shared_root_when_unregistered_or_unreadable(self):
        self.assertIsNone(dream.gemini_name(self.cwd))
        self.assertEqual(dream.memory_dir("gemini", self.cwd), dream.SHARED / "work-proj")
        p = self.home / ".gemini" / "projects.json"
        p.parent.mkdir(parents=True)
        p.write_text("{not json")
        self.assertIsNone(dream.gemini_name(self.cwd))
        p.write_text(json.dumps({"other": {}}))
        self.assertIsNone(dream.gemini_name(self.cwd))

    def test_other_harnesses_share_one_folder_per_project_without_edge_dashes(self):
        for h in ("codex", "cursor", "opencode", "custom"):
            self.assertEqual(dream.memory_dir(h, "/work/proj/"), dream.SHARED / "work-proj")


class JsonlAndTextsTests(DreamTestCase):
    def test_jsonl_skips_lines_that_are_not_json(self):
        f = write_jsonl(self.tmp / "a.jsonl", [{"a": 1}, "garbage", "", {"b": 2}])
        self.assertEqual(list(dream.jsonl(f)), [{"a": 1}, {"b": 2}])

    def test_jsonl_tolerates_invalid_utf8(self):
        f = self.tmp / "b.jsonl"
        f.write_bytes(b'{"a": "x\xff"}\n{"b": 1}\n')
        rows = list(dream.jsonl(f))
        self.assertEqual(rows[1], {"b": 1})
        self.assertTrue(rows[0]["a"].startswith("x"))

    def test_texts_returns_strings_unchanged(self):
        self.assertEqual(dream.texts("hello"), "hello")

    def test_texts_joins_the_text_of_dict_blocks_and_ignores_the_rest(self):
        blocks = [{"text": "a"}, {"type": "image"}, "raw", {"text": ""}, {"text": "b"}]
        self.assertEqual(dream.texts(blocks), "a\nb")

    def test_texts_of_nothing_is_empty(self):
        self.assertEqual(dream.texts(None), "")
        self.assertEqual(dream.texts([]), "")


# ---------- transcript readers --------------------------------------------------------------------

class ReaderTests(DreamTestCase):
    def test_read_claude_yields_user_assistant_and_tool_errors(self):
        f = write_jsonl(self.tmp / "c.jsonl", [
            {"type": "summary", "summary": "ignored"},
            claude_user("plain question"),
            {"type": "assistant", "message": {"content": [
                {"type": "thinking", "thinking": "hidden"}, {"type": "text", "text": "answer"},
                {"type": "tool_use", "name": "Bash"}]}},
            {"type": "user", "message": {"content": [
                {"type": "tool_result", "is_error": True, "content": [{"type": "text", "text": "boom"}]},
                {"type": "tool_result", "is_error": False, "content": "fine"},
                {"type": "text", "text": "follow up"}]}},
            {"type": "assistant", "message": {"content": None}},
            "not json",
        ])
        self.assertEqual(list(dream.read_claude(f)), [
            ("user", "plain question"), ("assistant", "answer"),
            ("error", "boom"), ("user", "follow up"), ("assistant", "")])

    def test_read_codex_yields_messages_and_failed_commands_only(self):
        f = write_jsonl(self.tmp / "x.jsonl", [
            {"payload": {"cwd": "/p"}},
            {"payload": "not a dict"},
            {"payload": {"item": {"type": "UserMessage", "content": [{"text": "do it"}]}}},
            {"payload": {"item": {"type": "AgentMessage", "content": "done"}}},
            {"payload": {"item": {"type": "CommandExecution", "command": ["ls"], "exit_code": 0}}},
            {"payload": {"item": {"type": "CommandExecution", "command": ["ls", "nope"], "exit_code": 2,
                                  "stderr": "x" * 500 + "TAIL"}}},
            {"payload": {"item": {"type": "CommandExecution", "status": "failed", "aggregated_output": "out"}}},
            {"payload": {"item": "string"}},
        ])
        rows = list(dream.read_codex(f))
        self.assertEqual(rows[:2], [("user", "do it"), ("assistant", "done")])
        self.assertEqual(rows[2][0], "error")
        self.assertTrue(rows[2][1].startswith("$ ls nope\n"))
        self.assertTrue(rows[2][1].endswith("TAIL"))
        self.assertEqual(len(rows[2][1].split("\n", 1)[1]), 400)
        self.assertEqual(rows[3], ("error", "$ \nout"))
        self.assertEqual(len(rows), 4)

    def test_read_gemini_uses_the_latest_message_snapshot_plus_appended_messages(self):
        f = write_jsonl(self.tmp / "g.jsonl", [
            {"type": "user", "content": "discarded by the snapshot"},
            {"$set": {"messages": [
                {"type": "user", "content": "q1"},
                {"type": "gemini", "content": [{"text": "a1"}], "toolCalls": [
                    {"name": "shell", "status": "error", "resultDisplay": "denied"},
                    {"name": "read", "status": "success"},
                    {"name": "edit", "status": "error", "result": {"e": 1}}]}]}},
            {"$set": {"other": 1}},
            {"type": "user", "content": "q2"},
        ])
        self.assertEqual(list(dream.read_gemini(f)), [
            ("user", "q1"), ("assistant", "a1"), ("error", "shell: denied"),
            ("error", "edit: {'e': 1}"), ("user", "q2")])

    def test_read_cursor_keeps_only_user_and_assistant_roles(self):
        f = write_jsonl(self.tmp / "cu.jsonl", [
            {"role": "system", "message": {"content": "sys"}},
            {"role": "user", "message": {"content": [{"type": "text", "text": "hi"}]}},
            {"role": "assistant", "message": {"content": "hello"}},
            {"role": "assistant"},
        ])
        self.assertEqual(list(dream.read_cursor(f)), [("user", "hi"), ("assistant", "hello"), ("assistant", "")])


# ---------- session discovery -----------------------------------------------------------------

class SessionsTests(DreamTestCase):
    def test_claude_sessions_are_filtered_by_mtime(self):
        now = time.time()
        self.add_claude_session("new", "fresh", now - 10)
        self.add_claude_session("old", "stale", now - 1000)
        (self.claude_dir() / "notes.txt").write_text("ignored")
        ss = dream.sessions("claude", self.cwd, now - 100)
        self.assertEqual([s[0] for s in ss], ["new"])
        self.assertAlmostEqual(ss[0][1], now - 10, delta=1)
        self.assertEqual(list(ss[0][2]())[0], ("user", "fresh"))

    def test_claude_sessions_follow_the_transcript_folder(self):
        write_jsonl(self.tmp / "elsewhere" / "s1.jsonl", [claude_user("x")])
        ss = dream.sessions("claude", "/unrelated", 0, str(self.tmp / "elsewhere" / "s1.jsonl"))
        self.assertEqual([s[0] for s in ss], ["s1"])

    def test_each_lambda_reads_its_own_file(self):
        self.add_claude_session("a", "first A")
        self.add_claude_session("b", "first B")
        got = {sid: next(read())[1] for sid, _, read in dream.sessions("claude", self.cwd, 0)}
        self.assertEqual(got, {"a": "first A", "b": "first B"})

    def test_codex_sessions_keep_only_rollouts_of_this_project(self):
        day = self.home / ".codex" / "sessions" / "2026" / "11" / "28"
        item = {"payload": {"item": {"type": "UserMessage", "content": "q"}}}
        write_jsonl(day / "rollout-mine.jsonl", [{"payload": {"cwd": self.cwd}}, item])
        write_jsonl(day / "rollout-other.jsonl", [{"payload": {"cwd": "/elsewhere"}}, item])
        write_jsonl(day / "not-a-rollout.jsonl", [{"payload": {"cwd": self.cwd}}])
        self.assertEqual([s[0] for s in dream.sessions("codex", self.cwd, 0)], ["rollout-mine"])

    def test_gemini_sessions_live_under_the_registered_project_name(self):
        p = self.home / ".gemini" / "projects.json"
        p.parent.mkdir(parents=True)
        p.write_text(json.dumps({"projects": {self.cwd: "gp"}}))
        write_jsonl(self.home / ".gemini/tmp/gp/chats/session-1.jsonl", [{"type": "user", "content": "q"}])
        write_jsonl(self.home / ".gemini/tmp/gp/chats/other.jsonl", [{"type": "user", "content": "q"}])
        self.assertEqual([s[0] for s in dream.sessions("gemini", self.cwd, 0)], ["session-1"])
        self.assertEqual(dream.sessions("gemini", "/unregistered", 0), [])

    def test_cursor_sessions_are_found_recursively_under_agent_transcripts(self):
        base = self.home / ".cursor/projects/work-proj/agent-transcripts"
        write_jsonl(base / "a" / "b" / "t1.jsonl", [{"role": "user", "message": {"content": "q"}}])
        write_jsonl(base / "t2.jsonl", [{"role": "user", "message": {"content": "q"}}])
        self.assertEqual(sorted(s[0] for s in dream.sessions("cursor", self.cwd, 0)), ["t1", "t2"])

    def test_unknown_harness_has_no_sessions(self):
        self.assertEqual(dream.sessions("custom", self.cwd, 0), [])

    def test_opencode_without_a_database_has_no_sessions(self):
        self.assertEqual(dream.sessions("opencode", self.cwd, 0), [])

    def test_opencode_reads_top_level_sessions_of_this_directory_from_sqlite(self):
        db_path = dream.opencode_db()
        db_path.parent.mkdir(parents=True)
        db = sqlite3.connect(db_path)
        db.executescript("""
            create table session (id text, directory text, parent_id text, time_updated integer);
            create table message (id text, data text);
            create table part (id text, message_id text, session_id text, time_created integer, data text);
        """)
        now_ms = int(time.time() * 1000)
        db.executemany("insert into session values (?, ?, ?, ?)", [
            ("s1", self.cwd, None, now_ms), ("child", self.cwd, "s1", now_ms),
            ("other", "/elsewhere", None, now_ms), ("old", self.cwd, None, 1000)])
        db.executemany("insert into message values (?, ?)", [
            ("m1", json.dumps({"role": "user"})), ("m2", json.dumps({"role": "assistant"}))])
        db.executemany("insert into part values (?, ?, ?, ?, ?)", [
            ("p1", "m1", "s1", 1, json.dumps({"type": "text", "text": "q"})),
            ("p2", "m2", "s1", 2, json.dumps({"type": "tool", "tool": "bash",
                                               "state": {"status": "error", "error": "denied"}})),
            ("p3", "m2", "s1", 3, json.dumps({"type": "tool", "tool": "read", "state": {"status": "done"}})),
            ("p4", "m2", "s1", 4, json.dumps({"type": "text", "text": "a"}))])
        db.commit()
        db.close()
        ss = dream.sessions("opencode", self.cwd, 10)
        self.assertEqual([s[0] for s in ss], ["s1"])
        self.assertAlmostEqual(ss[0][1], now_ms / 1000)
        self.assertEqual(list(ss[0][2]()), [("user", "q"), ("error", "bash: denied"), ("assistant", "a")])

    def test_real_sessions_drop_the_dreams_own_runs(self):
        self.add_claude_session("dream", "  " + dream.MARK + " follow the instructions")
        self.add_claude_session("real", "fix the bug")
        write_jsonl(self.claude_dir() / "lead.jsonl",
                    [claude_user(""), claude_user("   "), claude_user(dream.MARK + " later")])
        write_jsonl(self.claude_dir() / "empty.jsonl", [claude_assistant("only me")])
        self.assertEqual(sorted(s[0] for s in dream.real_sessions("claude", self.cwd, 0)), ["empty", "real"])


class ExportTests(DreamTestCase):
    def test_export_writes_one_capped_digest_per_session_and_clears_old_ones(self):
        out = self.tmp / "out"
        out.mkdir()
        (out / "stale.md").write_text("old")
        (out / "keep.txt").write_text("not markdown")
        mt = time.mktime((2026, 11, 20, 12, 0, 0, 0, 0, -1))
        rows = [("user", "u" * 2000), ("assistant", "a" * 500), ("error", "e" * 500), ("user", "   "),
                ("assistant", "")]
        dream.export([("abcdefghijklmnop", mt, lambda: iter(rows))], out)
        self.assertFalse((out / "stale.md").exists())
        self.assertTrue((out / "keep.txt").exists())
        f = out / "2026-11-20_abcdefghijkl.md"
        self.assertEqual(f.read_text(), "\n\n".join([
            "# session abcdefghijklmnop (last active 2026-11-20)",
            "USER: " + "u" * 1500, "ASSISTANT: " + "a" * 300, "ERROR: " + "e" * 400]) + "\n")

    def test_export_creates_the_output_folder(self):
        out = self.tmp / "a" / "b"
        dream.export([], out)
        self.assertTrue(out.is_dir())


# ---------- git flow --------------------------------------------------------------------------

class LastDreamTests(DreamTestCase):
    def test_last_dream_is_zero_when_missing_or_corrupt(self):
        m = self.tmp / "m"
        self.assertEqual(dream.last_dream(m), 0.0)
        (m / ".git" / "dream").mkdir(parents=True)
        (m / ".git" / "dream" / "last").write_text("soon")
        self.assertEqual(dream.last_dream(m), 0.0)

    def test_last_dream_reads_the_stored_timestamp(self):
        m = self.tmp / "m"
        (m / ".git" / "dream").mkdir(parents=True)
        (m / ".git" / "dream" / "last").write_text("1234.5")
        self.assertEqual(dream.last_dream(m), 1234.5)


class GitFlowTests(DreamTestCase):
    def prepare(self):
        with redirect_stdout(io.StringIO()):
            return dream.prepare("claude", self.cwd)

    def finish(self, m):
        out = io.StringIO()
        with redirect_stdout(out):
            dream.finish(m)
        return out.getvalue()

    def dream_edits(self, files=None, report="Merged two notes."):
        """prepare, let a fake agent write `files` into the worktree, finish. -> memory dir."""
        m, w, _ = self.prepare()
        for name, content in (files or {}).items():
            if content is None:
                (w / name).unlink()
            else:
                (w / name).write_text(content)
        if report is not None:
            (w / "DREAM_REPORT.md").write_text(report + "\n")
        self.finish(m)
        return m

    def seed_memory(self, files):
        m = dream.memory_dir("claude", self.cwd)
        m.mkdir(parents=True)
        for name, content in files.items():
            (m / name).write_text(content)
        return m

    def test_prepare_versions_the_memory_folder_and_opens_a_worktree(self):
        m0 = self.seed_memory({"MEMORY.md": "# Memory index\n- [a](a.md)\n", "a.md": "fact\n"})
        self.add_claude_session("s1", "remember this")
        before = time.time()
        m, w, s = self.prepare()
        self.assertEqual(m, m0)
        self.assertEqual(git(m, "log", "-1", "--format=%s"), "session writes")
        self.assertEqual(git(m, "config", "user.name"), "dream")
        self.assertIn(".dream-lock", (m / ".git/info/exclude").read_text().splitlines())
        self.assertIn("MEMORY.md merge=union", (m / ".git/info/attributes").read_text().splitlines())
        self.assertGreaterEqual(dream.last_dream(m), before)
        self.assertEqual(w, dream.cache(m) / "work")
        self.assertEqual(git(w, "rev-parse", "--abbrev-ref", "HEAD"), dream.BRANCH)
        self.assertEqual((w / "a.md").read_text(), "fact\n")
        digests = list(s.glob("*.md"))
        self.assertEqual(len(digests), 1)
        self.assertIn("USER: remember this", digests[0].read_text())
        self.assertTrue(dream.pending(m))

    def test_prepare_on_an_empty_folder_makes_an_empty_start_commit(self):
        m, _, _ = self.prepare()
        self.assertEqual(git(m, "log", "--format=%s"), "memory start")

    def test_prepare_keeps_an_existing_git_identity(self):
        m = self.seed_memory({"MEMORY.md": "x\n"})
        git(m, "init", "-q")
        git(m, "config", "user.name", "Me")
        self.prepare()
        self.assertEqual(git(m, "config", "user.name"), "Me")
        self.assertEqual(git(m, "config", "user.email"), "dream@localhost")

    def test_prepare_does_not_duplicate_info_lines_on_later_runs(self):
        m = self.dream_edits()
        os.unlink(m / ".git/dream/last")
        self.prepare()
        self.assertEqual((m / ".git/info/exclude").read_text().count(".dream-lock"), 1)
        self.assertEqual((m / ".git/info/attributes").read_text().count("merge=union"), 1)

    def test_prepare_only_exports_sessions_since_the_last_dream(self):
        m = self.seed_memory({"MEMORY.md": "x\n"})
        git(m, "init", "-q")
        (m / ".git/dream").mkdir(parents=True)
        (m / ".git/dream/last").write_text(str(time.time() - 100))
        self.add_claude_session("before", "old", time.time() - 200)
        self.add_claude_session("after", "new", time.time() - 10)
        _, _, s = self.prepare()
        self.assertEqual([p.name.split("_", 1)[1] for p in s.glob("*.md")], ["after.md"])

    def test_prepare_without_a_previous_dream_looks_back_one_week(self):
        self.add_claude_session("recent", "x", time.time() - 3 * 86400)
        self.add_claude_session("ancient", "y", time.time() - 8 * 86400)
        _, _, s = self.prepare()
        self.assertEqual([p.name.split("_", 1)[1] for p in s.glob("*.md")], ["recent.md"])

    def test_prepare_replaces_a_leftover_worktree_directory(self):
        # The cache is keyed by path, so a work dir that is not a registered worktree of this
        # repo (memory folder deleted and recreated after a crash) must not block `worktree add`.
        m = self.seed_memory({"MEMORY.md": "x\n"})
        w = dream.cache(m) / "work"
        w.mkdir(parents=True)
        (w / "junk").write_text("left from a crash")
        _, w2, _ = self.prepare()
        self.assertEqual(w2, w)
        self.assertEqual(git(w, "rev-parse", "--abbrev-ref", "HEAD"), dream.BRANCH)
        self.assertFalse((w / "junk").exists())

    def test_prepare_after_the_memory_folder_was_recreated(self):
        m, w, _ = self.prepare()
        shutil.rmtree(m)
        self.seed_memory({"MEMORY.md": "x\n"})
        _, w2, _ = self.prepare()
        self.assertEqual(w2, w)
        self.assertEqual(git(w, "rev-parse", "--show-toplevel"), str(w.resolve()))
        self.assertEqual(git(w, "rev-parse", "--abbrev-ref", "HEAD"), dream.BRANCH)

    def test_finish_parks_changes_on_the_branch_with_the_report_as_message(self):
        self.seed_memory({"MEMORY.md": "# idx\n"})
        m = self.dream_edits({"new.md": "insight\n"}, report="Added one insight.")
        self.assertTrue(dream.pending(m))
        self.assertEqual(git(m, "log", "-1", "--format=%B", dream.BRANCH), "Added one insight.")
        self.assertEqual(git(m, "ls-tree", "--name-only", dream.BRANCH).split(), ["MEMORY.md", "new.md"])
        self.assertFalse((dream.cache(m) / "work").exists())
        self.assertFalse((m / "new.md").exists())

    def test_finish_without_a_report_uses_a_placeholder_message(self):
        self.seed_memory({"MEMORY.md": "# idx\n"})
        m = self.dream_edits({"MEMORY.md": "# idx\nmore\n"}, report=None)
        self.assertEqual(git(m, "log", "-1", "--format=%s", dream.BRANCH), "dream: (no report written)")

    def test_finish_with_no_changes_deletes_the_branch(self):
        m, w, _ = self.prepare()
        (w / "DREAM_REPORT.md").write_text("Nothing to do.")
        out = self.finish(m)
        self.assertIn("nothing pending", out)
        self.assertFalse(dream.pending(m))
        self.assertFalse(w.exists())

    def test_finish_reports_where_the_dream_is_parked(self):
        m, w, _ = self.prepare()
        (w / "x.md").write_text("x")
        self.assertIn(f"parked on branch {dream.BRANCH} in {m}", self.finish(m))

    def test_status_without_a_pending_dream(self):
        m = self.seed_memory({"MEMORY.md": "x\n"})
        self.assertEqual(dream.status(m), f"No dream is pending in {m}.")
        self.assertFalse(dream.pending(self.tmp / "not-a-repo"))

    def test_status_shows_the_report_the_changed_files_and_the_diff_command(self):
        self.seed_memory({"MEMORY.md": "# idx\n"})
        m = self.dream_edits({"insight.md": "x\n"}, report="Learned a thing.")
        out = dream.status(m)
        self.assertRegex(out, r"^Dream of \d{4}-\d\d-\d\d \d\d:\d\d\n\nLearned a thing\.")
        self.assertIn("Changed files:\n", out)
        self.assertIn("insight.md", out)
        self.assertIn(f"Full diff: git -C {m} diff HEAD...{dream.BRANCH}", out)

    def test_apply_refuses_when_nothing_is_pending(self):
        m = self.seed_memory({"MEMORY.md": "x\n"})
        with self.assertRaises(SystemExit) as e:
            dream.apply(m, ["all"])
        self.assertIn("No dream is pending", str(e.exception))

    def test_apply_waits_for_a_running_dream_and_leaves_its_edits_alone(self):
        self.seed_memory({"MEMORY.md": "# idx\n", "a.md": "a\n"})
        m = self.dream_edits({"a.md": "changed\n"})
        (dream.cache(m) / "lock").mkdir(parents=True)
        with self.assertRaises(SystemExit) as e:
            dream.apply(m, ["none"])
        self.assertIn("still running", str(e.exception))
        self.assertTrue(dream.pending(m))

    def test_apply_none_discards_the_dream(self):
        self.seed_memory({"MEMORY.md": "# idx\n", "a.md": "a\n"})
        m = self.dream_edits({"a.md": "changed\n"})
        self.assertEqual(dream.apply(m, ["none"]), "Rejected; memory unchanged.")
        self.assertFalse(dream.pending(m))
        self.assertEqual((m / "a.md").read_text(), "a\n")

    def test_apply_all_merges_the_dream(self):
        self.seed_memory({"MEMORY.md": "# idx\n", "a.md": "a\n", "gone.md": "g\n"})
        m = self.dream_edits({"a.md": "changed\n", "gone.md": None, "new.md": "n\n"})
        out = dream.apply(m, ["all"])
        self.assertTrue(out.startswith("dream approved"))
        self.assertEqual((m / "a.md").read_text(), "changed\n")
        self.assertFalse((m / "gone.md").exists())
        self.assertEqual((m / "new.md").read_text(), "n\n")
        self.assertFalse(dream.pending(m))

    def test_apply_commits_session_writes_made_while_the_dream_was_pending(self):
        self.seed_memory({"MEMORY.md": "# idx\n"})
        m = self.dream_edits({"d.md": "d\n"})
        (m / "session.md").write_text("written by a later session\n")
        dream.apply(m, ["none"])
        self.assertEqual(git(m, "log", "-1", "--format=%s"), "session writes")
        self.assertEqual(git(m, "status", "--porcelain"), "")

    def test_apply_all_keeps_both_sides_of_memory_index_edits(self):
        self.seed_memory({"MEMORY.md": "# idx\n- a\n"})
        m = self.dream_edits({"MEMORY.md": "# idx\n- a (tidied)\n"})
        (m / "MEMORY.md").write_text("# idx\n- a\n- b from a session\n")
        dream.apply(m, ["all"])
        text = (m / "MEMORY.md").read_text()
        self.assertIn("- a (tidied)", text)
        self.assertIn("- b from a session", text)

    def test_apply_all_aborts_on_conflict_and_leaves_the_dream_pending(self):
        self.seed_memory({"MEMORY.md": "# idx\n", "a.md": "a\n"})
        m = self.dream_edits({"a.md": "dream version\n"})
        (m / "a.md").write_text("session version\n")
        with self.assertRaises(SystemExit) as e:
            dream.apply(m, ["all"])
        self.assertIn("Merge conflict in: a.md", str(e.exception))
        self.assertTrue(dream.pending(m))
        self.assertEqual((m / "a.md").read_text(), "session version\n")
        self.assertEqual(git(m, "status", "--porcelain"), "")

    def test_apply_files_takes_only_the_chosen_changes(self):
        self.seed_memory({"MEMORY.md": "# idx\n", "a.md": "a\n", "gone.md": "g\n"})
        m = self.dream_edits({"a.md": "changed\n", "gone.md": None, "new.md": "n\n"})
        out = dream.apply(m, ["new.md", "gone.md"])
        self.assertTrue(out.startswith("dream partly approved: new.md gone.md"))
        self.assertEqual((m / "a.md").read_text(), "a\n")
        self.assertFalse((m / "gone.md").exists())
        self.assertEqual((m / "new.md").read_text(), "n\n")
        self.assertFalse(dream.pending(m))

    def test_apply_memory_index_alone_unions_session_lines_with_the_dreams(self):
        self.seed_memory({"MEMORY.md": "# idx\n- a\n", "a.md": "a\n"})
        m = self.dream_edits({"MEMORY.md": "# idx\n- a\n- c from dream\n", "a.md": "changed\n"})
        (m / "MEMORY.md").write_text("# idx\n- a\n- b from session\n")
        dream.apply(m, ["MEMORY.md"])
        text = (m / "MEMORY.md").read_text()
        self.assertIn("- b from session", text)
        self.assertIn("- c from dream", text)
        self.assertEqual((m / "a.md").read_text(), "a\n")
        self.assertEqual(git(m, "status", "--porcelain"), "")

    def test_an_abandoned_dream_can_still_be_rejected(self):
        # finish never ran (interactive /dream abandoned, background run killed): the worktree
        # still has dream-pending checked out, which must not block deleting the branch.
        m, w, _ = self.prepare()
        self.assertEqual(dream.apply(m, ["none"]), "Rejected; memory unchanged.")
        self.assertFalse(dream.pending(m))
        self.assertFalse(w.exists())
        self.prepare()  # and a new dream can start

    def test_an_abandoned_dream_with_edits_can_be_rejected(self):
        self.seed_memory({"MEMORY.md": "# idx\n", "a.md": "a\n"})
        m, w, _ = self.prepare()
        (w / "a.md").write_text("changed\n")
        self.assertEqual(dream.apply(m, ["none"]), "Rejected; memory unchanged.")
        self.assertFalse(dream.pending(m))
        self.assertFalse(w.exists())
        self.assertEqual((m / "a.md").read_text(), "a\n")

    def test_an_abandoned_dream_with_edits_can_be_approved(self):
        self.seed_memory({"MEMORY.md": "# idx\n", "a.md": "a\n"})
        m, w, _ = self.prepare()
        (w / "a.md").write_text("changed\n")
        self.assertTrue(dream.apply(m, ["all"]).startswith("dream approved"))
        self.assertEqual((m / "a.md").read_text(), "changed\n")
        self.assertFalse(dream.pending(m))
        self.assertFalse(w.exists())

    def test_an_abandoned_empty_dream_approved_resolves_it(self):
        m, _, _ = self.prepare()
        self.assertEqual(dream.apply(m, ["all"]), "The dream changed nothing; nothing pending.")
        self.assertFalse(dream.pending(m))

    def test_finish_on_a_broken_worktree_cleans_up(self):
        m, w, _ = self.prepare()
        (w / ".git").unlink()  # worktree link lost: nothing to park
        self.assertIn("nothing pending", self.finish(m))
        self.assertFalse(dream.pending(m))
        self.assertFalse(w.exists())

    def test_apply_files_that_the_dream_did_not_change_still_resolves_the_dream(self):
        # Approving only files with no net change leaves nothing to commit.
        self.seed_memory({"MEMORY.md": "# idx\n", "a.md": "a\n"})
        m = self.dream_edits({"new.md": "n\n"})
        head = git(m, "rev-parse", "HEAD")
        self.assertIn("memory unchanged", dream.apply(m, ["a.md"]))
        self.assertFalse(dream.pending(m))
        self.assertEqual(git(m, "rev-parse", "HEAD"), head)
        self.assertFalse((m / "new.md").exists())


# ---------- headless runs ---------------------------------------------------------------------

class RunnerTests(DreamTestCase):
    def setUp(self):
        super().setUp()
        self.m, self.w, self.s = Path("/m"), Path("/c/work"), Path("/c/sessions")

    def test_prompt_is_marked_and_names_the_paths(self):
        p = dream.prompt("codex", self.m, self.w, self.s)
        self.assertTrue(p.startswith(dream.MARK + " "))
        for part in (str(dream.SKILL), "harness: codex", f"edit: {self.w}", f"read: {self.s}",
                     f"{self.w}/DREAM_REPORT.md"):
            self.assertIn(part, p)

    def test_claude_runner_restricts_tools_and_honors_model_overrides(self):
        cmd, env = dream.runner("claude", self.m, self.w, self.s)
        self.assertEqual(env, {})
        self.assertEqual(cmd[:2], ["claude", "-p"])
        self.assertEqual(cmd[cmd.index("--model") + 1], "opus")
        self.assertEqual(cmd[cmd.index("--effort") + 1], "high")
        self.assertIn(f"Edit(/{self.w}/**)", cmd)
        os.environ.update(DREAM_CLAUDE_MODEL="sonnet", DREAM_CLAUDE_EFFORT="low")
        cmd, _ = dream.runner("claude", self.m, self.w, self.s)
        self.assertEqual(cmd[cmd.index("--model") + 1], "sonnet")
        self.assertEqual(cmd[cmd.index("--effort") + 1], "low")

    def test_codex_gemini_and_cursor_runners(self):
        cmd, _ = dream.runner("codex", self.m, self.w, self.s)
        self.assertEqual(cmd[:2], ["codex", "exec"])
        self.assertEqual(cmd[cmd.index("-C") + 1], str(self.w))
        cmd, _ = dream.runner("gemini", self.m, self.w, self.s)
        self.assertEqual(cmd[cmd.index("--include-directories") + 1], str(self.s))
        cmd, _ = dream.runner("cursor", self.m, self.w, self.s)
        self.assertEqual(cmd[0], "cursor-agent")
        self.assertTrue(cmd[-1].startswith(dream.MARK))

    def test_opencode_runner_denies_everything_outside_the_worktree_but_the_digests(self):
        cmd, env = dream.runner("opencode", self.m, self.w, self.s)
        self.assertEqual(cmd[cmd.index("--dir") + 1], str(self.w))
        perm = json.loads(env["OPENCODE_CONFIG_CONTENT"])["permission"]
        self.assertEqual(perm["bash"], "deny")
        self.assertEqual(perm["external_directory"], {"*": "deny", f"{self.s}/**": "allow", str(self.s): "allow"})

    def test_custom_runner_requires_a_command(self):
        with self.assertRaises(SystemExit):
            dream.runner("custom", self.m, self.w, self.s)

    def test_custom_runner_fills_in_quoted_placeholders(self):
        os.environ["DREAM_AGENT_CMD"] = "agent --prompt {prompt} --in {work} --read {sessions}"
        cmd, env = dream.runner("custom", self.m, Path("/c/my work"), self.s)
        self.assertEqual(cmd[:2], ["sh", "-c"])
        self.assertIn("--in '/c/my work' --read /c/sessions", cmd[2])
        self.assertIn("--prompt '" + dream.MARK, cmd[2])


class RunTests(DreamTestCase):
    def run_dream(self, tp=None):
        out = io.StringIO()
        with redirect_stdout(out):
            dream.run("claude", self.cwd, tp)
        return out.getvalue()

    def test_run_skips_below_min_sessions_without_touching_git(self):
        self.add_claude_session("s1", "a")
        self.add_claude_session("s2", "b")
        with mock.patch.object(dream, "prepare") as prepare:
            out = self.run_dream()
        prepare.assert_not_called()
        self.assertEqual(out.strip(), "dream: skip, 2 sessions < 3.")
        self.assertFalse((dream.cache(dream.memory_dir("claude", self.cwd)) / "lock").exists())

    def test_run_does_not_count_the_dreams_own_sessions(self):
        for i in range(2):
            self.add_claude_session(f"s{i}", "real")
        self.add_claude_session("d", dream.MARK + " headless")
        self.assertIn("2 sessions < 3", self.run_dream())

    def test_run_refuses_while_another_dream_holds_the_lock(self):
        lock = dream.cache(dream.memory_dir("claude", self.cwd)) / "lock"
        lock.mkdir(parents=True)
        with mock.patch.object(dream, "real_sessions") as rs:
            out = self.run_dream()
        rs.assert_not_called()
        self.assertIn("another dream is running", out)
        self.assertTrue(lock.exists())

    def test_run_clears_a_lock_left_by_a_killed_run(self):
        lock = dream.cache(dream.memory_dir("claude", self.cwd)) / "lock"
        lock.mkdir(parents=True)
        old = time.time() - (dream.LOCK_HOURS * 3600 + 60)
        os.utime(lock, (old, old))
        self.assertIn("sessions < 3", self.run_dream())
        self.assertFalse(lock.exists())

    def test_run_prepares_runs_the_agent_in_the_worktree_and_parks_the_result(self):
        for i in range(3):
            self.add_claude_session(f"s{i}", f"work {i}")
        agent = ("import os; open('note.md','w').write(os.environ['DREAM_RUNNING']); "
                 "open('DREAM_REPORT.md','w').write('Noted.')")
        seen = {}

        def fake_runner(h, m, w, s):
            seen.update(h=h, digests=sorted(p.name for p in s.glob("*.md")))
            return [sys.executable, "-c", agent], {"EXTRA": "1"}

        with mock.patch.object(dream, "runner", side_effect=fake_runner):
            out = self.run_dream()
        m = dream.memory_dir("claude", self.cwd)
        self.assertEqual(seen["h"], "claude")
        self.assertEqual(len(seen["digests"]), 3)
        self.assertIn("parked on branch", out)
        self.assertEqual(git(m, "show", f"{dream.BRANCH}:note.md"), "1")
        self.assertEqual(git(m, "log", "-1", "--format=%s", dream.BRANCH), "Noted.")
        self.assertFalse((dream.cache(m) / "lock").exists())

    def test_run_releases_the_lock_when_preparing_fails(self):
        for i in range(3):
            self.add_claude_session(f"s{i}", "x")
        with mock.patch.object(dream, "prepare", side_effect=SystemExit("git broke")):
            with self.assertRaises(SystemExit):
                self.run_dream()
        self.assertFalse((dream.cache(dream.memory_dir("claude", self.cwd)) / "lock").exists())


# ---------- hooks -----------------------------------------------------------------------------

class HookInputTests(DreamTestCase):
    def read(self, text):
        with mock.patch("sys.stdin", io.StringIO(text)):
            return dream.hook_input()

    def test_hook_input_parses_json_and_tolerates_empty_or_bad_input(self):
        self.assertEqual(self.read('{"cwd": "/x"}'), {"cwd": "/x"})
        self.assertEqual(self.read(""), {})
        self.assertEqual(self.read("nope"), {})

    def test_project_prefers_cwd_then_workspace_roots_then_env_then_the_process_cwd(self):
        self.assertEqual(dream.project({"cwd": "/a", "workspace_roots": ["/b"]}), "/a")
        self.assertEqual(dream.project({"workspace_roots": ["/b", "/c"]}), "/b")
        os.environ["GEMINI_PROJECT_DIR"] = "/g"
        self.assertEqual(dream.project({"workspace_roots": []}), "/g")
        os.environ["CURSOR_PROJECT_DIR"] = "/cu"
        self.assertEqual(dream.project({}), "/cu")
        del os.environ["CURSOR_PROJECT_DIR"], os.environ["GEMINI_PROJECT_DIR"]
        self.assertEqual(dream.project({}), os.getcwd())


class HookEndTests(DreamTestCase):
    def setUp(self):
        super().setUp()
        self.m = dream.memory_dir("claude", self.cwd)
        # Replace only Popen: git() still needs the real subprocess.run (which itself uses Popen).
        self.popen = mock.Mock()
        fake = types.SimpleNamespace(run=subprocess.run, Popen=self.popen, DEVNULL=subprocess.DEVNULL,
                                     STDOUT=subprocess.STDOUT)
        p = mock.patch.object(dream, "subprocess", fake)
        p.start()
        self.addCleanup(p.stop)

    def tearDown(self):
        for call in self.popen.call_args_list:
            call.kwargs["stdout"].close()

    def hook_end(self, payload=None):
        with mock.patch("sys.stdin", io.StringIO(json.dumps(payload if payload is not None else {"cwd": self.cwd}))):
            dream.hook_end("claude")

    def with_memory(self, last=None):
        self.m.mkdir(parents=True)
        (self.m / "MEMORY.md").write_text("# idx\n")
        if last is not None:
            git(self.m, "init", "-q")
            (self.m / ".git/dream").mkdir(parents=True)
            (self.m / ".git/dream/last").write_text(str(last))

    def test_does_nothing_inside_a_dream(self):
        self.with_memory()
        os.environ["DREAM_RUNNING"] = "1"
        with mock.patch.object(dream, "hook_input") as hi:
            dream.hook_end("claude")
        hi.assert_not_called()
        self.popen.assert_not_called()

    def test_does_nothing_without_a_memory_index(self):
        self.hook_end()
        self.popen.assert_not_called()

    def test_does_nothing_while_a_dream_is_pending(self):
        self.make_pending_repo(self.m)
        self.hook_end()
        self.popen.assert_not_called()

    def test_does_nothing_before_min_hours_since_the_last_dream(self):
        self.with_memory(last=time.time() - 23 * 3600)
        self.hook_end()
        self.popen.assert_not_called()

    def test_min_hours_is_configurable(self):
        self.with_memory(last=time.time() - 2 * 3600)
        with mock.patch.object(dream, "MIN_HOURS", 1.0):
            self.hook_end()
        self.popen.assert_called_once()

    def test_starts_a_detached_background_run_after_min_hours(self):
        self.with_memory(last=time.time() - 25 * 3600)
        self.hook_end({"cwd": self.cwd, "transcript_path": ""})
        self.popen.assert_called_once()
        args, kw = self.popen.call_args
        self.assertEqual(args[0], [sys.executable, dream.__file__, "run", "claude", self.cwd, ""])
        self.assertTrue(kw["start_new_session"])
        self.assertEqual(kw["stdin"], subprocess.DEVNULL)
        self.assertEqual(kw["env"]["DREAM_RUNNING"], "1")
        self.assertEqual(Path(kw["stdout"].name), dream.cache(self.m) / "dream.log")

    def test_never_dreamed_counts_as_due_and_passes_the_transcript(self):
        tp = self.claude_dir() / "abc.jsonl"
        self.with_memory()
        self.hook_end({"cwd": self.cwd, "transcript_path": str(tp)})
        self.assertEqual(self.popen.call_args[0][0][-1], str(tp))


class HookStartTests(DreamTestCase):
    def hook_start(self, h, payload=None):
        out = io.StringIO()
        with mock.patch("sys.stdin", io.StringIO(json.dumps(payload or {"cwd": self.cwd}))), redirect_stdout(out):
            dream.hook_start(h)
        return out.getvalue()

    def test_native_memory_harness_without_a_pending_dream_prints_nothing(self):
        self.assertEqual(self.hook_start("claude"), "")
        self.assertFalse(dream.memory_dir("claude", self.cwd).exists())

    def test_does_nothing_inside_a_dream(self):
        os.environ["DREAM_RUNNING"] = "1"
        self.assertEqual(self.hook_start("codex"), "")

    def test_other_harnesses_get_the_memory_index_injected_and_created(self):
        out = self.hook_start("codex")
        m = dream.memory_dir("codex", self.cwd)
        self.assertEqual((m / "MEMORY.md").read_text(), "# Memory index\n")
        self.assertTrue(out.startswith(f"PROJECT MEMORY lives in {m} "))
        self.assertTrue(out.rstrip().endswith("# Memory index"))

    def test_injected_index_is_capped_at_150_lines(self):
        m = dream.memory_dir("opencode", self.cwd)
        m.mkdir(parents=True)
        (m / "MEMORY.md").write_text("".join(f"line {i}\n" for i in range(200)))
        out = self.hook_start("opencode")
        self.assertIn("line 149", out)
        self.assertNotIn("line 150", out)

    def test_cursor_gets_json_additional_context(self):
        out = json.loads(self.hook_start("cursor", {"workspace_roots": [self.cwd]}))
        self.assertIn("PROJECT MEMORY lives in", out["additional_context"])

    def test_pending_dream_asks_for_review_with_the_status_and_apply_command(self):
        m = self.make_pending_repo(dream.memory_dir("claude", self.cwd))
        out = self.hook_start("claude")
        self.assertTrue(out.startswith("DREAM PENDING REVIEW."))
        self.assertIn(f"{SCRIPT} apply {m} all|none|FILE...", out)
        self.assertIn("Changed files:", out)

    def test_gemini_gets_json_hook_specific_output(self):
        p = self.home / ".gemini" / "projects.json"
        p.parent.mkdir(parents=True)
        p.write_text(json.dumps({"projects": {self.cwd: "gp"}}))
        self.assertEqual(self.hook_start("gemini"), "")
        self.make_pending_repo(dream.memory_dir("gemini", self.cwd))
        out = json.loads(self.hook_start("gemini"))
        self.assertIn("DREAM PENDING REVIEW", out["hookSpecificOutput"]["additionalContext"])


class StartTests(DreamTestCase):
    def test_start_prepares_and_prints_the_paths(self):
        out = run_main("start", "claude", self.cwd)
        m = dream.memory_dir("claude", self.cwd)
        self.assertIn(f"MEMORY_DIR={m}\nWORK={dream.cache(m) / 'work'}\nSESSIONS={dream.cache(m) / 'sessions'}\n", out)
        self.assertIn(f"{SCRIPT} finish {m}", out)
        self.assertTrue(dream.pending(m))

    def test_start_shows_the_pending_dream_instead_of_starting_another(self):
        self.make_pending_repo(dream.memory_dir("claude", self.cwd))
        with mock.patch.object(dream, "prepare") as prepare:
            out = run_main("start", "claude", self.cwd)
        prepare.assert_not_called()
        self.assertTrue(out.startswith("A dream is already pending."))


# ---------- CLI -------------------------------------------------------------------------------

class MainTests(DreamTestCase):
    def patched(self, name):
        p = mock.patch.object(dream, name)
        self.addCleanup(p.stop)
        return p.start()

    def test_hooks_dispatch_with_the_harness(self):
        end, start = self.patched("hook_end"), self.patched("hook_start")
        run_main("hook-end", "codex")
        run_main("hook-start", "gemini")
        end.assert_called_once_with("codex")
        start.assert_called_once_with("gemini")

    def test_start_defaults_to_the_current_directory(self):
        start = self.patched("start")
        run_main("start", "claude")
        run_main("start", "claude", "/p")
        self.assertEqual(start.call_args_list, [mock.call("claude", os.getcwd()), mock.call("claude", "/p")])

    def test_run_treats_an_empty_transcript_as_none(self):
        run = self.patched("run")
        run_main("run", "claude", "/p")
        run_main("run", "claude", "/p", "")
        run_main("run", "claude", "/p", "/t.jsonl")
        self.assertEqual(run.call_args_list, [mock.call("claude", "/p", None), mock.call("claude", "/p", None),
                                              mock.call("claude", "/p", "/t.jsonl")])

    def test_finish_status_and_apply(self):
        finish, status, apply = self.patched("finish"), self.patched("status"), self.patched("apply")
        status.return_value, apply.return_value = "STATUS", "APPLIED"
        run_main("finish", "/m")
        self.assertEqual(run_main("status", "/m"), "STATUS\n")
        self.assertEqual(run_main("apply", "/m", "a.md", "b.md"), "APPLIED\n")
        run_main("apply", "/m")
        finish.assert_called_once_with("/m")
        status.assert_called_once_with("/m")
        self.assertEqual(apply.call_args_list, [mock.call("/m", ["a.md", "b.md"]), mock.call("/m", ["none"])])

    def test_where_prints_the_memory_folder(self):
        self.assertEqual(run_main("where", "codex", "/a/b"), f"{dream.SHARED / 'a-b'}\n")
        self.assertEqual(run_main("where", "claude"), f"{self.home / '.claude/projects' / dream.slug(os.getcwd()) / 'memory'}\n")

    def test_no_or_unknown_command_prints_the_usage(self):
        self.assertEqual(run_main(), dream.__doc__ + "\n")
        self.assertEqual(run_main("bogus"), dream.__doc__ + "\n")


if __name__ == "__main__":
    unittest.main()
