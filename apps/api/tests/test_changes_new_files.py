"""New files and renames in the Changes view.

Most of what an agent writes is new files, and until they were diffed through
a scratch index they showed as "new, 0 lines" with nothing to read, while a
file moved with plain `mv` showed as "No textual diff". These run the real
script with sh against real repositories, because the failure is silent: a
list that renders without lines looks exactly like a change that had none.
"""

from __future__ import annotations

import contextlib
import os
import shutil
import subprocess
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pytest

from moonphase import changes, queries, runtime, ssh
from moonphase.auth import Principal
from moonphase.routers import review

SECTION = "###MOONPHASE-"

needs_git = pytest.mark.skipif(
    shutil.which("sh") is None or shutil.which("git") is None,
    reason="needs sh and git",
)


class Repo:
    """A repository with one commit, standing in for a session's worktree."""

    def __init__(self, tmp: Path) -> None:
        self.path = tmp / "work"
        self.scratch = tmp / "tmp"
        self.scratch.mkdir()
        home = tmp / "home"
        home.mkdir()
        self.env = {
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "HOME": str(home),
            "TMPDIR": str(self.scratch),
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_AUTHOR_NAME": "Ada",
            "GIT_AUTHOR_EMAIL": "ada@example.test",
            "GIT_COMMITTER_NAME": "Ada",
            "GIT_COMMITTER_EMAIL": "ada@example.test",
        }
        self.git(tmp, "init", "-q", "-b", "main", str(self.path))
        self.write("kept.py", "".join(f"line {n}\n" for n in range(20)))
        self.write("README.md", "hello\n")
        self.git(self.path, "add", "-A")
        self.git(self.path, "commit", "-q", "-m", "start")

    def git(self, cwd: Path, *args: str) -> str:
        result = subprocess.run(
            ["git", *args], cwd=cwd, env=self.env, capture_output=True, text=True
        )
        assert result.returncode == 0, f"git {args}: {result.stderr}"
        return result.stdout

    def write(self, name: str, text: str) -> None:
        target = self.path / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text)

    def objects(self) -> set[str]:
        root = self.path / ".git" / "objects"
        return {
            f"{d.name}{f.name}"
            for d in root.iterdir()
            if len(d.name) == 2
            for f in d.iterdir()
        }

    def changes(self, workdir: Path | None = None) -> changes.Changes:
        result = subprocess.run(
            ["sh", "-c", changes._script(str(workdir or self.path), changes.MAX_PATCH_BYTES)],
            env=self.env,
            capture_output=True,
            text=True,
            check=True,
        )
        return changes.parse(result.stdout)


@pytest.fixture
def repo(tmp_path: Path) -> Repo:
    return Repo(tmp_path)


def _by_path(found: changes.Changes) -> dict[str, changes.ChangedFile]:
    return {f.path: f for f in found.files}


# --- against real git ----------------------------------------------------------


@needs_git
def test_a_new_file_has_its_lines_counted_and_a_patch_to_read(repo: Repo) -> None:
    """The whole point: what the agent wrote and never committed can be read."""
    repo.write("src/new.py", "a\nb\nc\n")

    found = repo.changes()

    new = _by_path(found)["src/new.py"]
    assert (new.status, new.added, new.removed) == ("untracked", 3, 0)
    assert "diff --git a/src/new.py b/src/new.py" in found.patch
    assert "+c" in found.patch
    assert found.untracked_capped is False


@needs_git
def test_a_file_moved_with_plain_mv_is_a_rename_not_a_delete_and_a_stranger(
    repo: Repo,
) -> None:
    """Agents move files with `mv`, not `git mv`. Without the new name in an
    index, git saw a deleted file and an unrelated new one."""
    (repo.path / "kept.py").rename(repo.path / "moved.py")

    found = repo.changes()

    assert [(f.path, f.status, f.previous_path) for f in found.files] == [
        ("moved.py", "renamed", "kept.py")
    ]
    assert "rename from kept.py" in found.patch
    assert "rename to moved.py" in found.patch


@needs_git
def test_a_rename_with_edits_keeps_both_names_and_its_counts(repo: Repo) -> None:
    """`git diff --numstat` without -z printed "kept.py => moved.py" as one
    path, which matched no file in the patch, so the view said there was no
    textual diff for a file that had one."""
    repo.git(repo.path, "mv", "kept.py", "moved.py")
    repo.write("moved.py", "".join(f"line {n}\n" for n in range(20)) + "one more\n")

    found = repo.changes()

    moved = _by_path(found)["moved.py"]
    assert (moved.previous_path, moved.added, moved.removed) == ("kept.py", 1, 0)
    assert "+one more" in found.patch


@needs_git
def test_the_agents_own_index_is_left_exactly_as_it_was(repo: Repo) -> None:
    """What the agent has staged is its business, and a review that changed
    it would show up in its next commit."""
    repo.write("staged.py", "staged\n")
    repo.git(repo.path, "add", "staged.py")
    repo.write("loose.py", "loose\n")
    index = repo.path / ".git" / "index"
    before = index.read_bytes()

    found = repo.changes()

    assert index.read_bytes() == before
    assert repo.git(repo.path, "status", "--porcelain") == "A  staged.py\n?? loose.py\n"
    assert {"staged.py", "loose.py"} <= set(_by_path(found))


@needs_git
def test_new_files_are_not_copied_into_the_shared_object_store(repo: Repo) -> None:
    """/workspace's object store is shared by every session in the project, and
    a full `git add` on each poll would keep a copy of every draft in it."""
    repo.write("draft.py", "the first draft of something large\n" * 50)
    before = repo.objects()

    repo.changes()

    # git keeps the empty blob for an entry that is only intended, once.
    assert repo.objects() - before <= {"e69de29bb2d1d6434b8b29ae775ad8c2e48c5391"}


@needs_git
def test_the_scratch_index_does_not_outlive_the_read(repo: Repo) -> None:
    repo.write("new.py", "x\n")

    repo.changes()

    assert list(repo.scratch.iterdir()) == []


@needs_git
def test_too_many_new_files_are_listed_without_lines_and_say_so(
    repo: Repo, monkeypatch: pytest.MonkeyPatch
) -> None:
    """An unignored build directory should not be diffed every fifteen
    seconds, but it is still part of what changed."""
    monkeypatch.setattr(changes, "MAX_UNTRACKED_FILES", 2)
    for name in ("a.py", "b.py", "c.py"):
        repo.write(name, "x\n")

    found = repo.changes()

    assert found.untracked_capped is True
    assert sorted((f.path, f.added) for f in found.files) == [
        ("a.py", 0),
        ("b.py", 0),
        ("c.py", 0),
    ]
    assert "a.py" not in found.patch


@needs_git
def test_new_files_too_large_in_total_are_listed_without_lines(
    repo: Repo, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(changes, "MAX_UNTRACKED_BYTES", 1_000)
    repo.write("data.csv", "1,2,3\n" * 400)

    found = repo.changes()

    assert found.untracked_capped is True
    assert [(f.path, f.status, f.added) for f in found.files] == [("data.csv", "untracked", 0)]


@needs_git
def test_files_already_tracked_still_diff_when_new_ones_are_capped(
    repo: Repo, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(changes, "MAX_UNTRACKED_FILES", 0)
    repo.write("README.md", "hello\nagain\n")
    repo.write("new.py", "x\n")

    found = repo.changes()

    assert _by_path(found)["README.md"].added == 1
    assert "+again" in found.patch


@needs_git
def test_a_nested_repository_with_no_commit_does_not_cost_the_rest_their_lines(
    repo: Repo,
) -> None:
    """`git add` refuses a nested repository with nothing checked out, and
    without --ignore-errors that one refusal dropped every other new file."""
    repo.git(repo.path, "init", "-q", "scaffold")
    repo.write("new.py", "a\nb\n")

    found = repo.changes()

    assert _by_path(found)["new.py"].added == 2
    assert "scaffold/" in _by_path(found)


@needs_git
def test_a_name_outside_ascii_is_the_same_in_the_list_and_the_patch(repo: Repo) -> None:
    """git quotes such names in a patch by default, so the file was listed under
    one name and its patch filed under another."""
    repo.write("café.md", "bonjour\n")

    found = repo.changes()

    assert "café.md" in _by_path(found)
    assert "diff --git a/café.md b/café.md" in found.patch


@needs_git
def test_paths_are_matched_from_the_top_even_when_the_session_works_lower_down(
    repo: Repo,
) -> None:
    """The diff names paths from the top of the worktree, and ls-files names
    them from where it runs; read from a subdirectory, the same new file came
    back twice under two names."""
    repo.write("pkg/new.py", "x\n")

    found = repo.changes(repo.path / "pkg")

    assert [f.path for f in found.files] == ["pkg/new.py"]
    assert found.files[0].added == 1


# --- parsing --------------------------------------------------------------------


def _sections(**parts: str) -> str:
    return "\n".join(f"{SECTION}{name}\n{body}" for name, body in parts.items())


def test_a_numstat_rename_consumes_its_two_path_records() -> None:
    """A rename's old and new paths follow its counts as records of their own;
    read one record at a time they became two files with no counts."""
    out = changes.parse(
        _sections(STAT="3\t1\t\0old/name.py\0new/name.py\0" "2\t0\tother.py\0", UNTRACKED="")
    )

    assert [(f.path, f.previous_path, f.status, f.added) for f in out.files] == [
        ("new/name.py", "old/name.py", "renamed", 3),
        ("other.py", None, "modified", 2),
    ]


def test_a_path_with_a_tab_or_a_newline_comes_through_whole() -> None:
    out = changes.parse(
        _sections(STAT="1\t0\ta\tb.py\0" "1\t0\tline\nbreak.py\0", UNTRACKED="")
    )

    assert sorted(f.path for f in out.files) == ["a\tb.py", "line\nbreak.py"]


def test_a_new_file_the_diff_counted_is_listed_once_as_new() -> None:
    out = changes.parse(_sections(STAT="4\t0\tnew.py\0", UNTRACKED="new.py\0"))

    assert [(f.path, f.status, f.added) for f in out.files] == [("new.py", "untracked", 4)]


def test_a_rename_onto_an_untracked_name_is_shown_as_a_rename() -> None:
    """Moved with plain `mv`, the new name is untracked too, but "moved from"
    is the more useful thing to say about it."""
    out = changes.parse(_sections(STAT="0\t0\t\0a.py\0b.py\0", UNTRACKED="b.py\0"))

    assert [(f.path, f.status) for f in out.files] == [("b.py", "renamed")]


def test_the_cap_marker_is_reported() -> None:
    out = changes.parse(_sections(UNTRACKED="a.py\0", CAPPED="2001 10", PATCH=""))

    assert out.untracked_capped is True
    assert [(f.path, f.status) for f in out.files] == [("a.py", "untracked")]


def test_the_patch_is_taken_whole_and_kept_as_written() -> None:
    """str.splitlines also splits on form feeds, which turned a ^L in a C file
    into a line break that was not in the file."""
    out = changes.parse(_sections(STAT="", PATCH="diff --git a/x b/x\n+a\x0cb\r\n+c\n"))

    assert out.patch == "diff --git a/x b/x\n+a\x0cb\r\n+c"


# --- unchanged ------------------------------------------------------------------


def test_the_fingerprint_changes_with_the_patch_even_when_the_counts_do_not() -> None:
    """A line edited in place leaves the counts and the file list as they were;
    only the patch says it changed."""
    one = changes.Changes(files=[changes.ChangedFile("a.py", 1, 1)], patch="-x\n+y")
    two = changes.Changes(files=[changes.ChangedFile("a.py", 1, 1)], patch="-x\n+z")

    assert one.fingerprint() != two.fingerprint()
    assert one.fingerprint() == changes.Changes(
        files=[changes.ChangedFile("a.py", 1, 1)], patch="-x\n+y"
    ).fingerprint()


@dataclass
class _Context:
    container: str = "c"
    target: object = None


@pytest.fixture
def session(monkeypatch: pytest.MonkeyPatch):
    """One session, reachable without a database or SSH, whose worktree reads
    as whatever `found` holds."""
    found = {"value": changes.Changes(branch="b", patch="+x")}

    async def load_project_context(_claims: Any, _project_id: Any, **_: Any) -> _Context:
        return _Context()

    async def get_pool(_target: Any) -> object:
        return object()

    async def get_sessions(_conn: Any, _project_id: Any) -> list[dict[str, Any]]:
        return [{"tmux_session": "s1", "workdir": "/work"}]

    @contextlib.asynccontextmanager
    async def user_session(_claims: Any):
        yield None

    async def read(_conn: Any, _container: str, _workdir: str) -> changes.Changes:
        return found["value"]

    monkeypatch.setattr(runtime, "load_project_context", load_project_context)
    monkeypatch.setattr(ssh.pool, "get", get_pool)
    monkeypatch.setattr(queries, "get_sessions", get_sessions)
    monkeypatch.setattr(review, "user_session", user_session)
    monkeypatch.setattr(changes, "read", read)
    return found


PRINCIPAL = Principal(user_id="u1", email=None, claims={"sub": "u1"})


async def test_a_client_that_has_the_latest_gets_a_marker_instead_of_the_patch(
    session,
) -> None:
    """Polled every fifteen seconds, the same patch again was most of a phone's
    data for an hour the agent sat idle."""
    first = await review.session_changes(uuid.uuid4(), "s1", since=None, principal=PRINCIPAL)
    again = await review.session_changes(
        uuid.uuid4(), "s1", since=first.version, principal=PRINCIPAL
    )

    assert first.unchanged is False and first.patch == "+x"
    assert again.unchanged is True
    assert again.version == first.version
    assert again.patch == "" and again.files == []


async def test_a_client_with_an_older_version_gets_everything(session) -> None:
    first = await review.session_changes(uuid.uuid4(), "s1", since=None, principal=PRINCIPAL)
    session["value"] = changes.Changes(branch="b", patch="+y")

    later = await review.session_changes(
        uuid.uuid4(), "s1", since=first.version, principal=PRINCIPAL
    )

    assert later.unchanged is False
    assert later.patch == "+y"
    assert later.version != first.version
