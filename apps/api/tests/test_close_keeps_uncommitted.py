"""Closing a session never destroys work it had not committed.

Closing used to `git worktree remove --force` the checkout and `rm -rf` the
home, so whatever the agent had written but not committed was gone for good.
Now it is snapshotted first, to a hidden ref rather than the session's branch
(which would push it and put it in a pull request nobody chose to make), and a
session opened again under the same name gets it back as uncommitted changes.

These run the real scripts with bash against a real repository standing in
for `/workspace`, with session checkouts under a temp directory.
"""

from __future__ import annotations

import os
import shutil
import subprocess
from pathlib import Path

import pytest

from moonphase import workspaces
from moonphase.ssh import CommandResult

pytestmark = pytest.mark.skipif(
    shutil.which("bash") is None or shutil.which("git") is None,
    reason="needs bash and git",
)


class Repo:
    """`/workspace` with one commit, and helpers to run the scripts in it."""

    def __init__(self, tmp: Path) -> None:
        self.home = tmp / "home"
        self.home.mkdir()
        self.workspace = tmp / "workspace"
        self.sessions = tmp / "sessions"
        self.env = {
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "HOME": str(self.home),
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_AUTHOR_NAME": "Ada",
            "GIT_AUTHOR_EMAIL": "ada@example.test",
            "GIT_COMMITTER_NAME": "Ada",
            "GIT_COMMITTER_EMAIL": "ada@example.test",
        }
        self.git(tmp, "init", "-q", "-b", "main", str(self.workspace))
        (self.workspace / ".gitignore").write_text(".env\n")
        (self.workspace / "keep.txt").write_text("keep\n")
        (self.workspace / "edit.txt").write_text("one\n")
        (self.workspace / "gone.txt").write_text("gone\n")
        self.git(self.workspace, "add", ".")
        self.git(self.workspace, "commit", "-q", "-m", "start")

    def git(self, cwd: Path, *args: str, ok: bool = True) -> str:
        result = subprocess.run(
            ["git", *args], cwd=cwd, env=self.env, capture_output=True, text=True
        )
        if ok:
            assert result.returncode == 0, f"git {args}: {result.stderr}"
        return result.stdout.strip()

    def bash(self, script: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            ["bash", "-c", workspaces.wrap_for_login_shell(script)],
            env=self.env,
            capture_output=True,
            text=True,
            timeout=120,
        )

    def workdir(self, session: str) -> Path:
        return self.sessions / session / "work"

    def open(self, session: str) -> str | None:
        """What `ensure_worktree` runs; returns its note."""
        result = self.bash(
            workspaces.worktree_script(
                str(self.workdir(session)),
                workspaces.branch_for(session),
                repo_root=str(self.workspace),
                closed_session=session,
            )
        )
        assert result.returncode == 0, result.stderr
        return workspaces.read_worktree_output(result.stdout)[1]

    def run_preserve(
        self,
        session: str,
        *,
        max_bytes: int | None = workspaces.CLOSE_SNAPSHOT_MAX_BYTES,
        check_only: bool = False,
        skip_nested: bool = False,
    ) -> subprocess.CompletedProcess[str]:
        return self.bash(
            workspaces.preserve_script(
                str(self.workdir(session)),
                session,
                author_name="Ada",
                author_email="ada@example.test",
                max_bytes=max_bytes,
                check_only=check_only,
                skip_nested=skip_nested,
            )
        )

    def preserve(
        self,
        session: str,
        *,
        max_bytes: int | None = workspaces.CLOSE_SNAPSHOT_MAX_BYTES,
        check_only: bool = False,
        skip_nested: bool = False,
    ) -> workspaces.Preserved:
        result = self.run_preserve(
            session, max_bytes=max_bytes, check_only=check_only, skip_nested=skip_nested
        )
        assert result.returncode == 0, result.stderr
        return workspaces.read_preserve_output(result.stdout)

    def close(self, session: str) -> workspaces.Preserved:
        """Snapshot, then delete the checkout the way closing does."""
        kept = self.preserve(session)
        self.git(self.workspace, "worktree", "remove", "--force", str(self.workdir(session)))
        shutil.rmtree(self.sessions / session, ignore_errors=True)
        return kept

    def ref(self, name: str) -> str | None:
        out = self.git(self.workspace, "rev-parse", "--verify", "-q", name, ok=False)
        return out or None

    def refs(self, prefix: str) -> list[str]:
        out = self.git(self.workspace, "for-each-ref", "--format=%(refname)", prefix)
        return out.splitlines()

    def status(self, session: str) -> list[str]:
        # Not through `git()`, whose strip would take the first line's leading
        # status column with it.
        out = subprocess.run(
            ["git", "status", "--porcelain", "-uall"],
            cwd=self.workdir(session), env=self.env, capture_output=True, text=True,
            check=True,
        ).stdout
        return sorted(out.splitlines())

    def make_dirty(self, session: str) -> None:
        """One of everything: a staged edit, an unstaged edit, a deletion, new
        files in a new directory, a binary file, and an ignored secret."""
        work = self.workdir(session)
        (work / "keep.txt").write_text("keep\nstaged\n")
        self.git(work, "add", "keep.txt")
        (work / "edit.txt").write_text("one\ntwo\n")
        (work / "gone.txt").unlink()
        (work / "src").mkdir()
        (work / "src" / "a.py").write_text("print('a')\n")
        (work / "src" / "b.py").write_text("print('b')\n")
        (work / "logo.bin").write_bytes(bytes(range(256)) * 4)
        (work / ".env").write_text("SECRET=1\n")


@pytest.fixture
def repo(tmp_path: Path) -> Repo:
    return Repo(tmp_path)


def test_closing_keeps_every_kind_of_change_in_a_hidden_ref_not_on_the_branch(
    repo: Repo,
) -> None:
    """The snapshot must hold the work, and the branch must not: a commit on
    `moonphase/<name>` would be pushed and land in a pull request."""
    repo.open("alice")
    repo.make_dirty("alice")
    tip = repo.ref("refs/heads/moonphase/alice")
    before = repo.status("alice")

    kept = repo.preserve("alice")

    assert kept.snapshot is not None and not kept.too_big
    assert kept.files == len(before) == 6
    assert repo.ref("refs/moonphase/closed/alice") == kept.snapshot
    assert repo.ref("refs/heads/moonphase/alice") == tip
    assert repo.status("alice") == before, "snapshotting changed the checkout itself"
    files = repo.git(repo.workspace, "ls-tree", "-r", "--name-only", kept.snapshot).splitlines()
    assert {"keep.txt", "edit.txt", "src/a.py", "src/b.py", "logo.bin"} <= set(files)
    assert "gone.txt" not in files
    assert ".env" not in files, "ignored files are not kept, and the app says so"


def test_reopening_the_session_puts_its_uncommitted_work_back(repo: Repo) -> None:
    """Back as uncommitted changes, with nothing committed on anyone's behalf,
    and the snapshot dropped once it has been put back."""
    repo.open("alice")
    repo.make_dirty("alice")
    tip = repo.ref("refs/heads/moonphase/alice")
    repo.close("alice")
    assert not repo.workdir("alice").exists()

    note = repo.open("alice")

    work = repo.workdir("alice")
    assert (work / "keep.txt").read_text() == "keep\nstaged\n"
    assert (work / "edit.txt").read_text() == "one\ntwo\n"
    assert not (work / "gone.txt").exists()
    assert (work / "src" / "b.py").read_text() == "print('b')\n"
    assert (work / "logo.bin").read_bytes() == bytes(range(256)) * 4
    assert not (work / ".env").exists()
    # The staged edit comes back unstaged; every change is still a change.
    assert repo.status("alice") == sorted(
        [" M edit.txt", " M keep.txt", " D gone.txt", "?? logo.bin", "?? src/a.py",
         "?? src/b.py"]
    )
    assert repo.ref("refs/heads/moonphase/alice") == tip
    assert repo.ref("refs/moonphase/closed/alice") is None
    assert note is not None and "are back, still uncommitted" in note


def test_a_clean_checkout_leaves_no_snapshot(repo: Repo) -> None:
    repo.open("alice")

    kept = repo.preserve("alice")

    assert kept == workspaces.Preserved(files=0, bytes=0, snapshot=None, too_big=False)
    assert repo.refs("refs/moonphase/") == []


def test_reopening_a_session_closed_clean_says_nothing(repo: Repo) -> None:
    repo.open("alice")
    repo.close("alice")

    assert repo.open("alice") is None


def test_too_much_uncommitted_work_is_refused_rather_than_saved(repo: Repo) -> None:
    """Over the cap nothing is written to the shared object store, and the
    caller is told how much there is so the person can decide."""
    repo.open("alice")
    (repo.workdir("alice") / "data.bin").write_bytes(b"x" * 5000)

    kept = repo.preserve("alice", max_bytes=1000)

    assert kept.too_big and kept.snapshot is None
    assert kept.files == 1 and kept.bytes == 5000
    assert repo.refs("refs/moonphase/") == []


def test_no_cap_saves_whatever_is_there(repo: Repo) -> None:
    repo.open("alice")
    (repo.workdir("alice") / "data.bin").write_bytes(b"x" * 5000)

    kept = repo.preserve("alice", max_bytes=None)

    assert kept.snapshot is not None and not kept.too_big


def test_the_count_is_the_one_git_status_shows(repo: Repo) -> None:
    """Untracked files are counted one by one, not as one new directory."""
    repo.open("alice")
    repo.make_dirty("alice")

    result = repo.bash(workspaces.uncommitted_script(str(repo.workdir("alice"))))

    assert result.returncode == 0, result.stderr
    found = workspaces.read_preserve_output(result.stdout)
    assert found.files == 6
    # The two edited files, the two new ones and the binary; not the secret.
    assert found.bytes == len("keep\nstaged\n") + len("one\ntwo\n") + 2 * 11 + 1024
    assert found.snapshot is None


def test_a_snapshot_that_no_longer_applies_is_set_aside_not_half_applied(
    repo: Repo,
) -> None:
    """The branch moved on while the session was closed, so its old edit
    conflicts. The checkout stays clean and the work stays in git under a
    name the note gives."""
    repo.open("alice")
    (repo.workdir("alice") / "edit.txt").write_text("mine\n")
    (repo.workdir("alice") / "new.txt").write_text("new\n")
    kept = repo.close("alice")
    other = repo.sessions / "elsewhere"
    repo.git(repo.workspace, "worktree", "add", "-q", str(other), "moonphase/alice")
    (other / "edit.txt").write_text("theirs\n")
    repo.git(other, "commit", "-q", "-am", "moved on")
    repo.git(repo.workspace, "worktree", "remove", str(other))

    note = repo.open("alice")

    assert repo.status("alice") == []
    assert (repo.workdir("alice") / "edit.txt").read_text() == "theirs\n"
    aside = f"refs/moonphase/kept/alice/{kept.snapshot[:12]}"
    assert repo.ref(aside) == kept.snapshot
    assert repo.ref("refs/moonphase/closed/alice") is None
    assert note is not None and aside in note


def test_a_second_close_never_overwrites_a_snapshot_still_waiting(repo: Repo) -> None:
    """If a snapshot was never put back — its branch was deleted and the name
    started fresh, say — the next close moves it aside instead of replacing it."""
    repo.open("alice")
    (repo.workdir("alice") / "first.txt").write_text("first\n")
    first = repo.preserve("alice")
    (repo.workdir("alice") / "second.txt").write_text("second\n")

    second = repo.preserve("alice")

    assert repo.ref("refs/moonphase/closed/alice") == second.snapshot
    assert repo.ref(f"refs/moonphase/kept/alice/{first.snapshot[:12]}") == first.snapshot


def test_a_new_branch_of_the_same_name_does_not_get_someone_elses_old_work(
    repo: Repo,
) -> None:
    """The snapshot belongs on top of the branch it was taken on. When that
    branch is gone and the name starts over, applying it would graft old work
    onto an unrelated start, so it is set aside, and the note says where."""
    repo.open("alice")
    (repo.workdir("alice") / "edit.txt").write_text("old work\n")
    kept = repo.close("alice")
    repo.git(repo.workspace, "branch", "-D", "moonphase/alice")

    note = repo.open("alice")

    assert repo.status("alice") == []
    aside = f"refs/moonphase/kept/alice/{kept.snapshot[:12]}"
    assert repo.ref("refs/moonphase/closed/alice") is None
    assert repo.ref(aside) == kept.snapshot
    assert note is not None and aside in note and "its branch is gone" in note


def test_an_earlier_sessions_snapshot_never_comes_back_as_a_later_ones(repo: Repo) -> None:
    """The reported sequence: closed with work, branch deleted after its pull
    request merged, a new session of the same name that commits everything and
    closes clean, then the name opened once more. The first session's work
    must not reappear as the latest one's uncommitted changes."""
    repo.open("foo")
    (repo.workdir("foo") / "old-idea.txt").write_text("from the first foo\n")
    repo.close("foo")
    repo.git(repo.workspace, "branch", "-D", "moonphase/foo")
    repo.open("foo")
    (repo.workdir("foo") / "new.txt").write_text("second foo\n")
    repo.git(repo.workdir("foo"), "add", ".")
    repo.git(repo.workdir("foo"), "commit", "-q", "-m", "second")
    assert repo.close("foo").snapshot is None

    note = repo.open("foo")

    assert repo.status("foo") == []
    assert not (repo.workdir("foo") / "old-idea.txt").exists()
    assert note is None or "are back" not in note
    assert repo.refs("refs/moonphase/closed/") == []
    assert len(repo.refs("refs/moonphase/kept/foo/")) == 1, "set aside, never dropped"


def test_a_clean_close_still_moves_an_older_snapshot_aside(repo: Repo) -> None:
    """A snapshot waiting under the name while a session of that name is open
    is not this session's, whatever left it there. A close with nothing to keep
    must not leave it to be put back on the next reopen."""
    repo.open("alice")
    old = repo.git(repo.workspace, "rev-parse", "HEAD")
    repo.git(repo.workspace, "update-ref", "refs/moonphase/closed/alice", old)

    kept = repo.preserve("alice")

    assert kept.snapshot is None
    assert repo.ref("refs/moonphase/closed/alice") is None
    assert repo.ref(f"refs/moonphase/kept/alice/{old[:12]}") == old


def test_a_directory_that_is_not_a_checkout_has_nothing_to_keep(repo: Repo) -> None:
    (repo.sessions / "plain" / "work").mkdir(parents=True)
    (repo.sessions / "plain" / "work" / "notes.txt").write_text("hi\n")

    kept = repo.preserve("plain")

    assert kept.files == 0 and kept.snapshot is None


def test_a_missing_directory_has_nothing_to_keep(repo: Repo) -> None:
    assert repo.preserve("never-made").snapshot is None


def test_a_checkout_git_cannot_read_is_an_error_not_nothing_to_keep(repo: Repo) -> None:
    """Treating a failure as "clean" is how the work would be deleted unsaved."""
    work = repo.sessions / "broken" / "work"
    work.mkdir(parents=True)
    (work / ".git").write_text(f"gitdir: {repo.sessions}/nowhere\n")
    (work / "precious.txt").write_text("only copy\n")

    result = repo.bash(
        workspaces.preserve_script(
            str(work), "broken", author_name="Ada", author_email="ada@example.test",
            max_bytes=None,
        )
    )

    assert result.returncode != 0
    assert repo.refs("refs/moonphase/") == []


def test_the_work_comes_back_byte_for_byte_whatever_the_persons_diff_settings(
    repo: Repo,
) -> None:
    """Putting it back used porcelain `git diff`, which runs textconv drivers
    (sops, git-crypt, exiftool) and honours colour, prefix and external-diff
    settings: a file came back as its converted text, or the patch did not
    apply at all. An `apply.whitespace=fix` would change the files as well."""
    (repo.workspace / ".gitattributes").write_text("*.up diff=upper\n")
    repo.git(repo.workspace, "add", ".gitattributes")
    repo.git(repo.workspace, "commit", "-q", "-m", "attributes")
    (repo.home / ".gitconfig").write_text(
        '[diff "upper"]\n\ttextconv = tr a-z A-Z <\n'
        "[diff]\n\tnoprefix = true\n\texternal = false\n"
        "[color]\n\tdiff = always\n\tui = always\n"
        "[apply]\n\twhitespace = fix\n"
    )
    repo.open("alice")
    work = repo.workdir("alice")
    (work / "notes.up").write_text("hello world\n")
    (work / "edit.txt").write_text("one  \ntwo\t\n")
    repo.close("alice")

    note = repo.open("alice")

    work = repo.workdir("alice")
    assert note is not None and "are back" in note
    assert (work / "notes.up").read_text() == "hello world\n"
    assert (work / "edit.txt").read_text() == "one  \ntwo\t\n"


def test_a_rename_counts_once(repo: Repo) -> None:
    """Porcelain v2 gives a rename's old path as an entry of its own."""
    repo.open("alice")
    repo.git(repo.workdir("alice"), "mv", "keep.txt", "kept.txt")

    found = repo.preserve("alice", check_only=True)

    assert found.files == len(repo.status("alice")) == 1
    assert found.nested == ()


def _nested_repo(repo: Repo, path: Path, *, commit: bool = True) -> None:
    """A repository of its own inside a checkout, with work only it holds."""
    path.mkdir(parents=True)
    repo.git(path, "init", "-q")
    (path / "lib.py").write_text("x = 1\n")
    if commit:
        repo.git(path, "add", ".")
        repo.git(path, "commit", "-q", "-m", "lib")
        (path / "lib.py").write_text("x = 2  # committed nowhere\n")


def test_a_repository_inside_the_checkout_is_named_rather_than_claimed_as_kept(
    repo: Repo,
) -> None:
    """`git add -A` records only which commit a nested repository is on, so a
    snapshot brought it back as an empty folder while saying the work was
    back. Nothing is saved until the caller has asked; the count still
    includes it, the way `git status` does."""
    repo.open("alice")
    work = repo.workdir("alice")
    _nested_repo(repo, work / "vendor lib")
    _nested_repo(repo, work / "scratch", commit=False)
    (work / "mine.txt").write_text("mine\n")

    measured = repo.bash(workspaces.uncommitted_script(str(work)))
    kept = repo.preserve("alice")

    assert measured.returncode == 0, measured.stderr
    assert workspaces.read_preserve_output(measured.stdout).nested == ("scratch", "vendor lib")
    assert kept.nested == ("scratch", "vendor lib")
    assert kept.files == 3 and kept.snapshot is None
    assert repo.refs("refs/moonphase/") == []


def test_told_to_go_ahead_it_keeps_everything_but_the_nested_repositories(
    repo: Repo,
) -> None:
    """After "close anyway" the rest is still worth keeping, and a nested
    repository with no commit yet must not make git refuse all of it."""
    repo.open("alice")
    work = repo.workdir("alice")
    _nested_repo(repo, work / "vendor lib")
    _nested_repo(repo, work / "scratch", commit=False)
    (work / "mine.txt").write_text("mine\n")

    kept = repo.preserve("alice", skip_nested=True)

    assert kept.snapshot is not None
    files = repo.git(repo.workspace, "ls-tree", "-r", "--name-only", kept.snapshot).splitlines()
    assert "mine.txt" in files
    assert not [f for f in files if f.startswith(("vendor lib", "scratch"))]


def test_a_submodule_with_changes_is_a_repository_of_its_own_too(repo: Repo) -> None:
    upstream = repo.sessions.parent / "upstream"
    _nested_repo(repo, upstream)
    repo.git(upstream, "commit", "-q", "-am", "clean")
    repo.open("alice")
    work = repo.workdir("alice")
    repo.git(work, "-c", "protocol.file.allow=always", "submodule", "add", "-q",
             str(upstream), "dep")
    repo.git(work, "commit", "-q", "-m", "dep")
    (work / "dep" / "lib.py").write_text("edited inside the submodule\n")

    kept = repo.preserve("alice")

    assert kept.nested == ("dep",) and kept.snapshot is None


needs_permissions = pytest.mark.skipif(
    hasattr(os, "geteuid") and os.geteuid() == 0, reason="root can read anything"
)


@needs_permissions
def test_a_directory_git_cannot_open_fails_the_snapshot_rather_than_being_left_out(
    repo: Repo,
) -> None:
    """Git only warns about it and carries on, so the snapshot claimed the
    folder's work was kept while leaving that directory out — and cleaning up
    a leftover then deletes it as root. Agents have sudo, so a root-owned
    directory in a checkout is not far-fetched."""
    repo.open("alice")
    work = repo.workdir("alice")
    (work / "edit.txt").write_text("changed\n")
    private = work / "private"
    private.mkdir()
    (private / "key.pem").write_text("secret\n")
    private.chmod(0)
    try:
        saved = repo.run_preserve("alice")
        checked = repo.run_preserve("alice", check_only=True)
    finally:
        private.chmod(0o755)

    assert saved.returncode != 0
    assert "could not open directory 'private/'" in saved.stderr
    assert checked.returncode != 0
    assert repo.refs("refs/moonphase/") == []


@needs_permissions
def test_the_check_before_the_agent_stops_fails_where_the_snapshot_would(
    repo: Repo,
) -> None:
    """A file written with sudo passes `git status` and fails `git add`. The
    check a close runs before stopping the agent has to find that out, not the
    snapshot after it, or the refusal comes with the agent already gone."""
    repo.open("alice")
    secret = repo.workdir("alice") / "key.pem"
    secret.write_text("secret\n")
    secret.chmod(0)
    try:
        checked = repo.run_preserve("alice", check_only=True)
    finally:
        secret.chmod(0o644)

    assert checked.returncode != 0 and "Permission denied" in checked.stderr


def test_a_failure_says_each_thing_git_said_once() -> None:
    """`git status` and `git add` both warn about the same directory, and the
    reason ends up in a dialog."""
    warning = "warning: could not open directory 'private/': Permission denied"
    result = CommandResult(1, "", f"{warning}\n{warning}\n\n{warning}\n")

    assert workspaces._what_git_said(result) == warning
    assert workspaces._what_git_said(CommandResult(1, "", "")) == "git failed"


def test_the_check_writes_no_ref_and_moves_nothing(repo: Repo) -> None:
    repo.open("alice")
    repo.make_dirty("alice")
    old = repo.git(repo.workspace, "rev-parse", "HEAD")
    repo.git(repo.workspace, "update-ref", "refs/moonphase/closed/alice", old)

    checked = repo.preserve("alice", check_only=True)

    assert checked.files == 6 and checked.snapshot is None and not checked.too_big
    assert repo.refs("refs/moonphase/") == ["refs/moonphase/closed/alice"]


def test_a_session_name_reaches_the_script_quoted() -> None:
    script = workspaces.preserve_script(
        "/home/dev/sessions/a b/work", "a b", author_name="O'Neil", author_email="o@x",
        max_bytes=10,
    )
    assert "WORKDIR='/home/dev/sessions/a b/work'" in script
    assert "AUTHOR_NAME='O'\"'\"'Neil'" in script
    assert "MAX_BYTES=10" in script
