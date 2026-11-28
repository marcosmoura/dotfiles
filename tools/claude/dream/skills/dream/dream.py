#!/usr/bin/env python3
"""dream: out-of-band memory consolidation for coding agents, approved before it lands.

Everything deterministic lives here (gate, git, session export, review); the agent only edits
markdown files in a git worktree of the memory folder. Stdlib only.

  dream.py hook-end   HARNESS          session-end hook: gate, then start a background dream
  dream.py hook-start HARNESS          session-start hook: pending-review notice (+ memory index)
  dream.py start      HARNESS [CWD]    interactive /dream: prepare and print the paths to work in
  dream.py finish     MEMORY_DIR       park the edited worktree on branch dream-pending
  dream.py status     MEMORY_DIR       show the pending report and the changed files
  dream.py apply      MEMORY_DIR all|none|FILE...   apply what the user approved
  dream.py where      HARNESS [CWD]    print the memory folder
  dream.py run        HARNESS CWD [TRANSCRIPT]      prepare + headless agent + finish

HARNESS: claude | gemini | cursor | opencode | custom (custom: set DREAM_AGENT_CMD).
"""

import hashlib
import json
import os
import re
import shlex
import shutil
import signal
import sqlite3
import subprocess
import sys
import time
from contextlib import closing
from pathlib import Path

HOME = Path.home()
SKILL = Path(__file__).resolve().parent / "SKILL.md"
SHARED = Path(os.environ.get("DREAM_MEMORY_ROOT", HOME / ".agents" / "memory"))
MIN_HOURS = float(os.environ.get("DREAM_MIN_HOURS", 24))
MIN_SESSIONS = int(os.environ.get("DREAM_MIN_SESSIONS", 3))
LOCK_HOURS = 2  # longer than any dream: a pid-less (interactive) lock older than this is abandoned
AGENT_TIMEOUT = LOCK_HOURS * 3600 - 300  # a headless agent is stopped before then
BRANCH, MARK, WEEK = "dream-pending", "[dream-run]", 7 * 86400
NATIVE_MEMORY = {
    "claude",
    "gemini",
}  # the others get their memory index injected at session start


def slug(p):
    return re.sub(r"[^A-Za-z0-9]", "-", str(p))


def git(m, *a, check=True):
    r = subprocess.run(["git", "-C", str(m), *a], capture_output=True, text=True)
    if check and r.returncode:
        raise SystemExit(f"git {' '.join(a)}: {r.stderr.strip()}")
    return r.stdout.strip()


def names(out):  # the paths of a `git ... -z --name-only`, unquoted
    return set(filter(None, out.split("\0")))


def pending(m):
    return (Path(m) / ".git").exists() and git(m, "branch", "--list", BRANCH) != ""


def cache(m):  # outside ~/.claude etc: agents treat files there as sensitive
    return HOME / ".cache" / "dream" / hashlib.sha1(str(m).encode()).hexdigest()[:12]


# ---------- adapters: where memory and transcripts live --------------------------------------


def gemini_name(cwd):
    try:
        return json.loads((HOME / ".gemini/projects.json").read_text())["projects"].get(
            str(cwd)
        )
    except (OSError, ValueError, KeyError):
        return None


def memory_dir(h, cwd, tp=None):
    if os.environ.get("DREAM_MEMORY_DIR"):
        return Path(os.environ["DREAM_MEMORY_DIR"]).expanduser()
    if h == "claude":
        return (
            Path(tp).parent if tp else HOME / ".claude/projects" / slug(cwd)
        ) / "memory"
    if h == "gemini" and gemini_name(cwd):
        return HOME / ".gemini/tmp" / gemini_name(cwd) / "memory"
    return SHARED / slug(cwd).strip("-")


def jsonl(path):
    with open(path, errors="replace") as f:
        for line in f:
            try:
                yield json.loads(line)
            except ValueError:
                pass


def texts(content):
    if isinstance(content, str):
        return content
    return "\n".join(
        c.get("text", "")
        for c in content or []
        if isinstance(c, dict) and c.get("text")
    )


def read_claude(f):
    for d in jsonl(f):
        c = (d.get("message") or {}).get("content")
        if d.get("type") == "user":
            items = c if isinstance(c, list) else []
            for x in items:
                if x.get("type") == "tool_result" and x.get("is_error"):
                    yield "error", texts(x.get("content"))
            yield (
                "user",
                c
                if isinstance(c, str)
                else texts([x for x in items if x.get("type") == "text"]),
            )
        elif d.get("type") == "assistant":
            yield "assistant", texts([x for x in c or [] if x.get("type") == "text"])


def read_gemini(f):
    msgs = []
    for d in jsonl(f):
        if "$set" in d and "messages" in d["$set"]:
            msgs = d["$set"]["messages"]
        elif "type" in d and "content" in d:
            msgs.append(d)
    for m in msgs:
        yield (
            ("user" if m.get("type") == "user" else "assistant"),
            texts(m.get("content")),
        )
        for t in m.get("toolCalls") or []:
            if t.get("status") == "error":
                yield (
                    "error",
                    f"{t.get('name')}: {str(t.get('resultDisplay') or t.get('result'))[:400]}",
                )


def read_cursor(f):
    for d in jsonl(f):
        if d.get("role") in ("user", "assistant"):
            yield d["role"], texts((d.get("message") or {}).get("content"))


def opencode_db():
    return HOME / ".local/share/opencode/opencode.db"


def read_opencode(sid):
    with closing(sqlite3.connect(f"file:{opencode_db()}?mode=ro", uri=True)) as db:
        rows = db.execute(
            "select m.data, p.data from part p join message m on p.message_id = m.id "
            "where p.session_id = ? order by p.time_created",
            (sid,),
        ).fetchall()
    for md, pd in rows:
        role, p = json.loads(md).get("role"), json.loads(pd)
        if p.get("type") == "text":
            yield role, p.get("text", "")
        elif (
            p.get("type") == "tool" and (p.get("state") or {}).get("status") == "error"
        ):
            yield "error", f"{p.get('tool')}: {str(p['state'].get('error'))[:400]}"


def sessions(h, cwd, since, tp=None):
    """[(session id, mtime, iterator factory)] for sessions of this project updated after `since`."""
    cwd, out = str(cwd), []
    if h == "opencode":
        if opencode_db().exists():
            with closing(
                sqlite3.connect(f"file:{opencode_db()}?mode=ro", uri=True)
            ) as db:
                rows = db.execute(
                    "select id, time_updated from session where directory = ? and "
                    "parent_id is null and time_updated > ?",
                    (cwd, since * 1000),
                ).fetchall()
            for sid, t in rows:
                out.append((sid, t / 1000, lambda s=sid: read_opencode(s)))
        return out
    if h == "claude":
        files, reader = (
            (Path(tp).parent if tp else HOME / ".claude/projects" / slug(cwd)).glob(
                "*.jsonl"
            ),
            read_claude,
        )
    elif h == "gemini":
        files, reader = (
            (HOME / ".gemini/tmp" / (gemini_name(cwd) or "-")).glob(
                "chats/session-*.jsonl"
            ),
            read_gemini,
        )
    elif h == "cursor":
        files, reader = (
            (HOME / ".cursor/projects" / slug(cwd).strip("-")).glob(
                "agent-transcripts/**/*.jsonl"
            ),
            read_cursor,
        )
    else:
        return out
    for f in files:
        mt = f.stat().st_mtime
        if mt <= since:
            continue
        out.append((f.stem, mt, lambda f=f: reader(f)))
    return out


def real_sessions(h, cwd, since, tp=None):
    """Sessions minus the dreams' own runs (their first user message starts with MARK)."""
    keep = []
    for s in sessions(h, cwd, since, tp):
        first = next((t for r, t in s[2]() if r == "user" and t.strip()), "")
        if not first.lstrip().startswith(MARK):
            keep.append(s)
    return keep


def export(ss, out):
    out.mkdir(parents=True, exist_ok=True)
    for old in out.glob("*.md"):
        old.unlink()
    cap = {"user": 1500, "assistant": 300, "error": 400}
    for sid, mt, read in sorted(ss, key=lambda s: s[1]):
        day = time.strftime("%Y-%m-%d", time.localtime(mt))
        lines = [f"# session {sid} (last active {day})"]
        lines += [
            f"{r.upper()}: {t.strip()[: cap[r]]}" for r, t in read() if t and t.strip()
        ]
        (out / f"{day}_{sid[:12]}.md").write_text("\n\n".join(lines) + "\n")


# ---------- git: prepare, worktree, finish, apply -------------------------------------------


def last_dream(m):
    try:
        return float((Path(m) / ".git/dream/last").read_text())
    except (OSError, ValueError):
        return 0.0


def prepare(h, cwd, tp=None):
    """Version the memory folder, open a worktree on BRANCH, export sessions. -> (M, W, S)."""
    m = memory_dir(h, cwd, tp)
    if pending(m):  # never touch a dream in progress or awaiting review
        raise SystemExit(f"A dream is already pending in {m}; review it first.")
    m.mkdir(parents=True, exist_ok=True)
    if not (m / ".git").exists():
        git(m, "init", "-q")
    info = m / ".git/info"
    info.mkdir(parents=True, exist_ok=True)
    for name, line in (
        ("exclude", ".dream-lock"),
        ("attributes", "MEMORY.md merge=union"),
    ):
        f = info / name
        if line not in (f.read_text().splitlines() if f.exists() else []):
            with f.open("a") as fh:
                fh.write(line + "\n")
    for k, v in (("user.name", "dream"), ("user.email", "dream@localhost")):
        if not git(m, "config", k, check=False):
            git(m, "config", k, v)
    git(m, "add", "-A")
    if git(m, "status", "--porcelain"):
        git(m, "commit", "-q", "-m", "session writes")
    if not git(m, "rev-parse", "-q", "--verify", "HEAD", check=False):
        git(m, "commit", "-q", "--allow-empty", "-m", "memory start")
    since = last_dream(m) or time.time() - WEEK
    (m / ".git/dream").mkdir(exist_ok=True)
    (m / ".git/dream/last").write_text(
        str(time.time())
    )  # at start: a failed dream still resets the timer
    w, s = cache(m) / "work", cache(m) / "sessions"
    drop_work(m)
    git(m, "worktree", "add", "-q", "-b", BRANCH, str(w))
    export(real_sessions(h, cwd, since, tp), s)
    return m, w, s


def is_work(
    m, w
):  # w is a live worktree of m (not a leftover dir, where git would walk up)
    return (
        w.is_dir()
        and git(w, "rev-parse", "--show-toplevel", check=False) == str(w.resolve())
        and git(
            w, "rev-parse", "--path-format=absolute", "--git-common-dir", check=False
        )
        == str((Path(m) / ".git").resolve())
    )


def drop_work(m):
    """Remove the work dir (registered worktree or leftover) so BRANCH can be added or deleted."""
    w = cache(m) / "work"
    git(m, "worktree", "remove", "--force", str(w), check=False)
    if w.exists():
        shutil.rmtree(w)
    git(m, "worktree", "prune")


def park(m):
    """Commit the work dir's edits onto BRANCH and drop it; delete BRANCH if nothing changed."""
    m = Path(m)
    w = cache(m) / "work"
    changed = ""
    if is_work(m, w):
        report = w / "DREAM_REPORT.md"
        msg = (
            report.read_text().strip()
            if report.exists()
            else "dream: (no report written)"
        )
        report.unlink(missing_ok=True)
        git(w, "add", "-A")
        changed = git(w, "status", "--porcelain")
        if changed:
            git(w, "commit", "-q", "-m", msg)
    drop_work(m)
    if (
        not changed
        and pending(m)
        and git(m, "rev-list", "--count", f"HEAD..{BRANCH}") == "0"
    ):
        git(m, "branch", "-D", BRANCH)
    return pending(m)


def finish(m):
    try:
        if park(m):
            print(
                f"dream parked on branch {BRANCH} in {m}; nothing is live until approved."
            )
        else:
            print("dream: nothing worth changing; nothing pending.")
    finally:
        release_lock(m)  # an interactive /dream's; a run releases its own


def status(m):
    if not pending(m):
        return f"No dream is pending in {m}."
    return (
        git(
            m,
            "log",
            "-1",
            "--date=format:%Y-%m-%d %H:%M",
            "--format=Dream of %cd%n%n%B",
            BRANCH,
        )
        + "\n\nChanged files:\n"
        + git(m, "diff", "--stat", f"HEAD...{BRANCH}")
        + f"\n\nFull diff: git -C {shlex.quote(str(m))} diff HEAD...{BRANCH}"
    )


def apply(m, choice):
    if not pending(m):
        raise SystemExit(f"No dream is pending in {m}.")
    if running(m):
        raise SystemExit(
            "A dream is still running for this memory; try again when it finishes."
        )
    if not park(
        m
    ):  # abandoned before finish: keep its edits, or drop it if it made none
        return (
            "Rejected; memory unchanged."
            if choice == ["none"]
            else "The dream changed nothing; nothing pending."
        )
    git(m, "add", "-A")
    if git(m, "status", "--porcelain"):
        git(m, "commit", "-q", "-m", "session writes")
    if choice == ["none"]:
        pass
    elif choice == ["all"]:
        r = subprocess.run(
            [
                "git",
                "-C",
                str(m),
                "merge",
                "--no-ff",
                "-q",
                "-m",
                "dream approved",
                BRANCH,
            ],
            capture_output=True,
            text=True,
        )
        if r.returncode:
            conflicts = git(m, "diff", "--name-only", "--diff-filter=U", check=False)
            git(m, "merge", "--abort", check=False)
            raise SystemExit(
                f"Merge conflict in: {conflicts}. Nothing applied; the dream is still pending. "
                f"Resolve by approving files one by one."
            )
    else:
        on_branch = names(git(m, "ls-tree", "-r", "-z", "--name-only", BRANCH))
        base = git(m, "merge-base", "HEAD", BRANCH)
        # A file the dream left alone keeps what sessions wrote since: never restore or delete it.
        changed = names(git(m, "diff", "--no-renames", "-z", "--name-only", base, BRANCH))
        unknown = [f for f in choice if f not in changed]
        if unknown:
            raise SystemExit(
                f"Not changed by the dream: {' '.join(unknown)}. Nothing applied; the dream is "
                f"still pending. It changed: {' '.join(sorted(changed))}"
            )
        for f in choice:
            if f == "MEMORY.md":  # keep index lines that sessions added since the dream
                tmp = {k: cache(m) / f"MEMORY.{k}" for k in ("base", "theirs")}
                tmp["base"].write_text(
                    git(m, "show", f"{base}:MEMORY.md", check=False) + "\n"
                )
                tmp["theirs"].write_text(git(m, "show", f"{BRANCH}:MEMORY.md") + "\n")
                r = subprocess.run(
                    [
                        "git",
                        "merge-file",
                        "--union",
                        str(Path(m) / f),
                        str(tmp["base"]),
                        str(tmp["theirs"]),
                    ]
                )
                for t in tmp.values():
                    t.unlink(missing_ok=True)
                if r.returncode:  # --union never conflicts: any code is an error (git exits 255)
                    # Session writes are committed above: drop the partial apply.
                    git(m, "reset", "-q", "--hard", "HEAD")
                    raise SystemExit("git merge-file failed on MEMORY.md; the dream is still pending.")
                git(m, "add", f)
            elif f in on_branch:
                git(m, "--literal-pathspecs", "checkout", BRANCH, "--", f)
            else:
                git(m, "--literal-pathspecs", "rm", "-q", "--ignore-unmatch", "--", f)
        if not git(m, "status", "--porcelain"):  # sessions made the same changes since
            git(m, "branch", "-D", BRANCH)
            return "The approved files already match the dream; memory unchanged."
        git(m, "commit", "-q", "-m", f"dream partly approved: {' '.join(choice)}")
    git(m, "branch", "-D", BRANCH)
    return (
        "Rejected; memory unchanged."
        if choice == ["none"]
        else git(m, "log", "-1", "--stat", "--format=%s")
    )


# ---------- headless runners ----------------------------------------------------------------


def prompt(h, m, w, s):
    return (
        f"{MARK} Follow the instructions in {SKILL} as a HEADLESS dream (harness: {h}). "
        f"Working copy of the memory to edit: {w}. Session digests to read: {s}. "
        f"Edit only files inside {w}. Do not run git. Finish by writing {w}/DREAM_REPORT.md. "
        f"Ask nothing; nobody is watching."
    )


def runner(h, m, w, s):
    p = prompt(h, m, w, s)
    if h == "claude":
        return [
            "claude",
            "-p",
            p,
            "--model",
            os.environ.get("DREAM_CLAUDE_MODEL", "opus"),
            "--effort",
            os.environ.get("DREAM_CLAUDE_EFFORT", "high"),
            "--no-session-persistence",
            "--add-dir",
            str(w),
            str(s),
            "--permission-mode",
            "default",
            "--allowedTools",
            "Read",
            "Glob",
            "Grep",
            f"Edit(/{w}/**)",
            "Bash(ls:*)",
        ], {}
    if h == "gemini":
        return [
            "gemini",
            "-p",
            p,
            "--approval-mode",
            "auto_edit",
            "--include-directories",
            str(s),
            "--skip-trust",
        ], {}
    if h == "cursor":
        return ["cursor-agent", "-p", "--output-format", "text", p], {}
    if h == "opencode":
        # --dir makes the worktree the project: edits inside it are allowed, any other folder is
        # external and denied (except the digests). No shell, no subagents (they bypass this).
        perm = {
            "edit": "allow",
            "bash": "deny",
            "task": "deny",
            "webfetch": "deny",
            "external_directory": {"*": "deny", f"{s}/**": "allow", f"{s}": "allow"},
        }
        return ["opencode", "run", "--pure", "--dir", str(w), p], {
            "OPENCODE_CONFIG_CONTENT": json.dumps({"permission": perm})
        }
    cmd = os.environ.get("DREAM_AGENT_CMD")
    if not cmd:
        raise SystemExit(
            "custom harness: set DREAM_AGENT_CMD, e.g. 'my-agent --prompt {prompt}'"
        )
    return [
        "sh",
        "-c",
        cmd.format(
            prompt=shlex.quote(p),
            work=shlex.quote(str(w)),
            sessions=shlex.quote(str(s)),
        ),
    ], {}


def lock_owner(m):  # the pid of the run holding the lock; None for an interactive /dream
    try:
        return int((cache(m) / "lock" / "pid").read_text())
    except (OSError, ValueError):
        return None


def alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:  # alive, owned by another user
        pass
    return True


def running(m):
    """A dream holds the lock: taken under LOCK_HOURS ago (no run outlives AGENT_TIMEOUT) and, for
    a run, its process still alive. A lock left by a killed run or an abandoned /dream is removed."""
    lock = cache(m) / "lock"
    try:
        st, pid = lock.stat(), lock_owner(m)
        if time.time() - st.st_mtime < LOCK_HOURS * 3600 and (pid is None or alive(pid)):
            return True
        if lock.stat().st_ino == st.st_ino and lock_owner(m) == pid:  # not retaken meanwhile
            shutil.rmtree(lock, ignore_errors=True)
    except FileNotFoundError:
        pass
    return False


def take_lock(m, pid=None):
    lock = cache(m) / "lock"
    lock.parent.mkdir(parents=True, exist_ok=True)
    if running(m):
        return False
    try:
        lock.mkdir()
    except FileExistsError:
        return False
    if pid is not None:
        (lock / "pid").write_text(str(pid))
    return True


def release_lock(m, pid=None):  # only the holder's own lock
    if (cache(m) / "lock").is_dir() and lock_owner(m) == pid:
        shutil.rmtree(cache(m) / "lock", ignore_errors=True)


def run(h, cwd, tp=None):
    m = memory_dir(h, cwd, tp)
    if not take_lock(m, os.getpid()):
        return print("dream: another dream is running for this memory.")
    try:
        since = last_dream(m) or time.time() - WEEK
        n = len(real_sessions(h, cwd, since, tp))
        if n < MIN_SESSIONS:
            return print(f"dream: skip, {n} sessions < {MIN_SESSIONS}.")
        m, w, s = prepare(h, cwd, tp)
        cmd, env = runner(h, m, w, s)

        def stop(signum, _):
            raise SystemExit(f"dream: stopped by signal {signum}")

        before = {sig: signal.signal(sig, stop) for sig in (signal.SIGTERM, signal.SIGHUP)}
        agent = None
        try:
            os.utime(cache(m) / "lock")  # the lock's age counts from the agent's start
            agent = subprocess.Popen(
                cmd,
                cwd=w,
                env={**os.environ, **env, "DREAM_RUNNING": "1"},
                stdin=subprocess.DEVNULL,
                start_new_session=True,
            )
            agent.wait(timeout=AGENT_TIMEOUT)
        except subprocess.TimeoutExpired:
            print(f"dream: the agent ran past {AGENT_TIMEOUT // 60} minutes; stopped it.")
        finally:  # the agent is in its own session: stop it with this run, however it ends
            if agent is not None and agent.poll() is None:
                try:
                    os.killpg(agent.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                agent.wait()
            for sig, handler in before.items():
                signal.signal(sig, handler)
        finish(m)
    finally:
        release_lock(m, os.getpid())


# ---------- hooks ---------------------------------------------------------------------------


def hook_input():
    try:
        return json.loads(sys.stdin.read() or "{}")
    except ValueError:
        return {}


def project(d):
    roots = d.get("workspace_roots") or []
    return (
        d.get("cwd")
        or (roots[0] if roots else None)
        or os.environ.get("CURSOR_PROJECT_DIR")
        or os.environ.get("GEMINI_PROJECT_DIR")
        or os.getcwd()
    )


def hook_end(h):
    if os.environ.get("DREAM_RUNNING"):
        return
    d = hook_input()
    cwd, tp = project(d), d.get("transcript_path")
    m = memory_dir(h, cwd, tp)
    if (
        not (m / "MEMORY.md").exists()
        or pending(m)
        or (time.time() - last_dream(m)) / 3600 < MIN_HOURS
    ):
        return  # cheap checks only: some harnesses give this hook 1-3 s
    log = cache(m) / "dream.log"
    log.parent.mkdir(parents=True, exist_ok=True)
    with log.open("a") as out:  # the child keeps its own handle
        subprocess.Popen(
            [sys.executable, __file__, "run", h, cwd, tp or ""],
            start_new_session=True,
            stdin=subprocess.DEVNULL,
            stdout=out,
            stderr=subprocess.STDOUT,
            env={**os.environ, "DREAM_RUNNING": "1"},
        )


def hook_start(h):
    if os.environ.get("DREAM_RUNNING"):
        return
    d = hook_input()
    cwd = project(d)
    m = memory_dir(h, cwd, d.get("transcript_path"))
    parts = []
    if h not in NATIVE_MEMORY:
        m.mkdir(parents=True, exist_ok=True)
        idx = m / "MEMORY.md"
        if not idx.exists():
            idx.write_text("# Memory index\n")
        parts.append(
            f"PROJECT MEMORY lives in {m} (MEMORY.md = index, one line per memory; one fact per .md "
            f"file with frontmatter name/description/type). Read a memory file when it is relevant. When "
            f"you learn something durable the repo does not record (a user preference, a correction, a "
            f"decision, a non-obvious fact), save it there and add its index line.\n"
            + "\n".join(idx.read_text().splitlines()[:150])
        )
    if pending(m) and running(m):
        parts.append(
            "A memory consolidation (dream) is in progress for this project. Do not run its apply "
            "command; it will ask for review once it finishes."
        )
    elif pending(m):
        parts.append(
            "DREAM PENDING REVIEW. A background memory consolidation is waiting for the user's approval. "
            f"In your first reply, before anything else: show the user the report below, ask "
            f"approve all / approve some (which files) / reject, and only after the answer run "
            f"`python3 {Path(__file__).resolve()} apply {shlex.quote(str(m))} all|none|FILE...`.\n\n"
            + status(m)
        )
    if not parts:
        return
    text = "\n\n".join(parts)
    if h == "gemini":
        print(json.dumps({"hookSpecificOutput": {"additionalContext": text}}))
    elif h == "cursor":
        print(json.dumps({"additional_context": text}))
    else:
        print(text)


def start(h, cwd):
    m = memory_dir(h, cwd)
    if pending(m):
        return print("A dream is already pending. Review it first:\n\n" + status(m))
    if not take_lock(m):
        return print("Another dream is running for this memory; try again when it finishes.")
    try:
        m, w, s = prepare(h, cwd)
    except BaseException:
        release_lock(m)
        raise
    print(
        f"MEMORY_DIR={m}\nWORK={w}\nSESSIONS={s}\n"
        f"Edit memory files in WORK only. Write WORK/DREAM_REPORT.md, then run:\n"
        f"python3 {Path(__file__).resolve()} finish {shlex.quote(str(m))}"
    )


def main(a):
    cmd = a[0] if a else "help"
    if cmd == "hook-end":
        hook_end(a[1])
    elif cmd == "hook-start":
        hook_start(a[1])
    elif cmd == "start":
        start(a[1], a[2] if len(a) > 2 else os.getcwd())
    elif cmd == "run":
        run(a[1], a[2], a[3] if len(a) > 3 and a[3] else None)
    elif cmd == "finish":
        finish(a[1])
    elif cmd == "status":
        print(status(a[1]))
    elif cmd == "apply":
        print(apply(a[1], a[2:] or ["none"]))
    elif cmd == "where":
        print(memory_dir(a[1], a[2] if len(a) > 2 else os.getcwd()))
    else:
        print(__doc__)


if __name__ == "__main__":
    main(sys.argv[1:])
