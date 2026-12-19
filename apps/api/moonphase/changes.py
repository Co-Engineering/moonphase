"""What an agent actually changed.

The feed says what it did and the terminal says what it is doing. Neither
answers the question you have after leaving it alone for an hour, which is
"what is different now" — and the honest answer to that is a diff, not a
summary of one.

Read from the session's own worktree, against the point it branched from, so
what comes back is the whole change and not just the part that happens to be
committed. An agent that has written twenty files and committed none has still
changed twenty files, and a review screen that shows nothing would be worse
than no review screen at all.
"""

from __future__ import annotations

import hashlib
import json
import logging
import re
import shlex
from dataclasses import asdict, dataclass, field

import asyncssh

from . import docker_remote

log = logging.getLogger(__name__)

# Enough to review a session's work, bounded so one runaway refactor cannot
# push megabytes through a websocket into a phone.
MAX_PATCH_BYTES = 400_000

# New files are read on every poll to count and show their lines, so there is a
# limit to how many, and how much of them, that can be. Past it they are still
# listed, without their lines: an unignored build directory or a downloaded
# dataset is not something to diff every fifteen seconds, and the view says why.
MAX_UNTRACKED_FILES = 2_000
MAX_UNTRACKED_BYTES = 32 * 1024 * 1024
# One new file past this is listed without its lines on its own, and does not
# count towards the total. A compiled binary, a database or a download is not
# read line by line on a phone, and it alone used to push the total over and
# cost every new file the agent wrote its lines.
MAX_UNTRACKED_FILE_BYTES = 1024 * 1024

_SECTION = "###MOONPHASE-"
_NAMES = frozenset(
    {"ERROR", "BRANCH", "BASE", "STAT", "UNTRACKED", "CAPPED", "TRUNCATED", "PATCH"}
)
_COUNT = re.compile(r"[0-9]+|-")


@dataclass
class ChangedFile:
    path: str
    added: int = 0
    removed: int = 0
    # 'untracked' for a file git has never seen. It still has lines to show,
    # unless it is too large on its own or there were too many new files to
    # read them all. 'renamed' when git matched it to a file that is gone,
    # which is then `previous_path`.
    status: str = "modified"
    previous_path: str | None = None


@dataclass
class Changes:
    branch: str = ""
    base: str = ""
    files: list[ChangedFile] = field(default_factory=list)
    patch: str = ""
    truncated: bool = False
    # Set when the new files were past MAX_UNTRACKED_FILES or
    # MAX_UNTRACKED_BYTES, so they are listed without their lines.
    untracked_capped: bool = False
    # Set when the directory is not a git repository at all, which is a normal
    # state for a scratch project and not an error.
    detail: str | None = None

    @property
    def added(self) -> int:
        return sum(f.added for f in self.files)

    @property
    def removed(self) -> int:
        return sum(f.removed for f in self.files)

    def fingerprint(self) -> str:
        """A short hash of everything a client would be sent.

        Taken from the finished result rather than from `git diff --raw`, which
        names a file edited in the worktree with an all-zero hash however often
        it changes again, so a fingerprint of that would call a fresh edit
        "unchanged".
        """
        encoded = json.dumps(asdict(self), sort_keys=True, ensure_ascii=False)
        return hashlib.sha256(encoded.encode("utf-8", "replace")).hexdigest()[:24]


def _script(workdir: str, limit: int) -> str:
    """One shell round trip for branch, base, per-file stats and the patch.

    Asking separately would be four execs into a container over SSH for a view
    that is polled, which is the kind of cost that makes a feature not worth
    having.
    """
    d = shlex.quote(workdir)
    return f"""
cd {d} 2>/dev/null || {{ echo "{_SECTION}ERROR"; echo "no such directory"; exit 0; }}
git rev-parse --is-inside-work-tree >/dev/null 2>&1 || {{
  echo "{_SECTION}ERROR"; echo "not a git repository"; exit 0; }}
# The diff names paths from the top of the worktree whatever directory it runs
# in, and the list of new files has to name them the same way to match up.
cd "$(git rev-parse --show-toplevel)" 2>/dev/null || true

# `git rev-parse --abbrev-ref origin/HEAD` prints "origin/HEAD" on stdout while
# failing when the ref does not exist, which is how the base once came back as
# the literal string "HEAD" and every diff was empty. symbolic-ref either
# resolves or says nothing.
BASE=$(git symbolic-ref --short -q refs/remotes/origin/HEAD 2>/dev/null | sed 's|^origin/||')
if [ -z "$BASE" ] || [ "$BASE" = "HEAD" ]; then
  BASE=""
  for b in main master trunk; do
    git show-ref -q --verify "refs/heads/$b" && BASE="$b" && break
  done
fi
# Origin's copy of the base before the local one: the clone's local default
# branch is never updated, so diffing from it counted everything that landed
# upstream since the clone as this session's work.
if git show-ref -q --verify "refs/remotes/origin/$BASE"; then
  BASE_REF="refs/remotes/origin/$BASE"
else
  BASE_REF="refs/heads/$BASE"
fi
# Where ensure_worktree started this worktree: base ref, then start commit.
RECORD="$(git rev-parse --git-dir 2>/dev/null)/moonphase-base"
RECORDED=""
START=""
if [ -f "$RECORD" ]; then
  RECORDED=$(sed -n 1p "$RECORD")
  START=$(sed -n 2p "$RECORD")
else
  # Sessions from before the record: where the branch was created, while
  # its reflog still says.
  # Only the session's own branch: one the agent created later started
  # from the session's work, not from the base.
  CURRENT=$(git symbolic-ref -q HEAD 2>/dev/null)
  case "$CURRENT" in
    refs/heads/moonphase/*)
      OLDEST=$(git reflog show --format='%H %gs' "$CURRENT" -- 2>/dev/null | tail -n 1)
      case "${{OLDEST#* }}" in
        "branch: Created from"*) START="${{OLDEST%% *}}" ;;
      esac
      ;;
  esac
fi
case "$START" in
  *[!0-9a-f]*) START="" ;;
esac
[ -n "$START" ] && git cat-file -e "$START^{{commit}}" 2>/dev/null || START=""
case "$RECORDED" in
  refs/*)
    BASE="${{RECORDED#refs/heads/}}"
    BASE="${{BASE#refs/remotes/origin/}}"
    git show-ref -q --verify "$RECORDED" && BASE_REF="$RECORDED"
    ;;
  ?*) BASE=$(printf '%.7s' "$RECORDED") ;;
esac
if [ -n "$START" ]; then
  # From where the session last took in the base's work (merged, rebased,
  # or caught up with a rewritten base), since that work is not the
  # session's — unless that point is behind the start, as a force-push or a
  # shallow cut can leave it, or lost. Then from the start.
  REF="$START"
  for C in $(git merge-base HEAD "$BASE_REF" 2>/dev/null) \\
      $(git merge-base --fork-point "$BASE_REF" HEAD 2>/dev/null); do
    if [ "$C" = "$START" ] || ! git merge-base --is-ancestor "$C" "$START" 2>/dev/null; then
      REF="$C"
      break
    fi
  done
else
  REF=$(git merge-base HEAD "$BASE_REF" 2>/dev/null)
fi
[ -n "$REF" ] || REF=$(git rev-list --max-parents=0 HEAD 2>/dev/null | tail -1)

# New files only have lines to show once git knows about them, so the diff
# runs against a scratch copy of the index with them marked as intended to be
# added. `add -N` records the intent without hashing a byte into the object
# store, which /workspace's sessions share: a full `add` there on every poll
# would fill it with a copy of every draft. A copy, because the real index is
# the agent's: what it has staged stays as it was, and a poll never holds
# index.lock while the agent tries to commit.
LISTED=""
CAPPED=""
SCRATCH=$(mktemp -d "${{TMPDIR:-/tmp}}/moonphase-changes.XXXXXX" 2>/dev/null) || SCRATCH=""
if [ -n "$SCRATCH" ]; then
  trap 'rm -rf "$SCRATCH"' EXIT
  trap 'exit 1' HUP INT PIPE TERM
  INDEX=$(git rev-parse --git-path index 2>/dev/null)
  if [ ! -f "$INDEX" ] || cp "$INDEX" "$SCRATCH/index" 2>/dev/null; then
    export GIT_INDEX_FILE="$SCRATCH/index"
    # Listed before the add, which would make them known.
    LISTED="$SCRATCH/untracked"
    git ls-files -z --others --exclude-standard 2>/dev/null > "$LISTED"
    COUNT=$(tr -cd '\\000' < "$LISTED" | wc -c)
    # Each one too large to read, by name. "./" in front, so that find cannot
    # take a file called "-delete" for an instruction; -prune, so that a
    # nested repository is looked at and not into.
    LARGE="$SCRATCH/large"
    sed -z 's|^|./|' < "$LISTED" 2>/dev/null \\
      | xargs -0 -r sh -c \\
        'exec find "$@" -prune -type f -size +{MAX_UNTRACKED_FILE_BYTES}c -print0' sh \\
        2>/dev/null > "$LARGE"
    # Everything listed, less what is left out as too large. Subtracted rather
    # than summed only below the limit, so that if picking them out failed
    # they still count, and are then over the total rather than read.
    BYTES=$({{ xargs -0 -r stat -c %s -- < "$LISTED"; \\
      xargs -0 -r stat -c %s -- < "$LARGE" | sed 's/^/-/'; }} 2>/dev/null \\
      | awk '{{ s += $1 }} END {{ printf "%d\\n", s }}')
    # Written so that a count that did not come out as a number reads as over
    # the limit rather than under it.
    if [ "$COUNT" -le {MAX_UNTRACKED_FILES} ] 2>/dev/null \\
        && [ "$BYTES" -le {MAX_UNTRACKED_BYTES} ] 2>/dev/null; then
      # Nested repositories stay out of it, as ls-files names them: with a
      # trailing slash. Older git (2.39) refused one with no commit yet and,
      # without --ignore-errors, failed the whole add. Newer git (2.56) only
      # checks for a commit when it hashes, which `add -N` never does, so it
      # records the repository, and the diff below then fails for every file.
      # Either way one such directory cost every other new file its lines.
      # They are still listed, from ls-files, as new.
      # --ignore-errors for anything else one file can fail on. No split
      # index, which would write a shared index file into the repository's
      # own git directory.
      NESTED="$SCRATCH/nested"
      grep -z '/$' < "$LISTED" > "$NESTED" 2>/dev/null
      if [ -s "$LARGE" ] || [ -s "$NESTED" ]; then
        # The whole worktree but those, each named exactly: a literal
        # pathspec, so a "[1]" or "*" in a name is not a pattern.
        {{ printf ':/\\000'; sed -z 's|^\\./|:(exclude,literal)|' < "$LARGE"; \\
          sed -z 's|/$||; s|^|:(exclude,literal)|' < "$NESTED"; }} \\
          > "$SCRATCH/pathspec"
        git -c core.splitIndex=false add -N -A --ignore-errors \\
          --pathspec-from-file="$SCRATCH/pathspec" --pathspec-file-nul >/dev/null 2>&1
      elif [ "$COUNT" -gt 0 ]; then
        git -c core.splitIndex=false add -N -A --ignore-errors >/dev/null 2>&1
      fi
    else
      CAPPED="$COUNT $BYTES"
    fi
  fi
fi

echo "{_SECTION}BRANCH"
git rev-parse --abbrev-ref HEAD 2>/dev/null
echo "{_SECTION}BASE"
echo "$BASE"
echo "{_SECTION}STAT"
# -z: paths exactly as they are, and a rename as its old and new path rather
# than one "old => new" string that matches neither. The newline after it puts
# the next marker on a line of its own.
git diff -z --numstat -M "$REF" 2>/dev/null
echo
echo "{_SECTION}UNTRACKED"
if [ -n "$LISTED" ]; then
  cat "$LISTED"
else
  git ls-files -z --others --exclude-standard 2>/dev/null
fi
echo
if [ -n "$CAPPED" ]; then
  echo "{_SECTION}CAPPED"
  echo "$CAPPED"
fi

# Edits to files that already existed first, then new files, then deleted
# ones, each from what the one before left of the budget. In path order a new
# lockfile or a deleted fixture that sorted before src/ used all of it, and the
# edit that most needed reading had nothing to show. Each part is kept to one
# byte past what is left, which is how a cut is known for certain rather than
# guessed from the length of what arrives. Unquoted paths, so a file named in
# any language is found by the same name in the patch as in the list above.
TRUNCATED=""
ORDERED=""
if [ -n "$SCRATCH" ]; then
  ORDERED=1
  LEFT={limit}
  for KIND in CMRTUX A D; do
    git -c core.quotePath=false diff -M --diff-filter=$KIND "$REF" 2>/dev/null \\
      | head -c $((LEFT + 1)) > "$SCRATCH/patch-$KIND" || {{ ORDERED=""; break; }}
    SIZE=$(wc -c < "$SCRATCH/patch-$KIND")
    if [ "$SIZE" -gt "$LEFT" ] 2>/dev/null; then
      TRUNCATED=1
      break
    fi
    LEFT=$((LEFT - SIZE))
  done
fi
if [ -z "$ORDERED" ]; then
  # Nowhere to keep the parts, so path order, read once more to know whether
  # it was cut.
  TRUNCATED=""
  SIZE=$(git -c core.quotePath=false diff -M "$REF" 2>/dev/null | head -c {limit + 1} | wc -c)
  [ "$SIZE" -gt {limit} ] 2>/dev/null && TRUNCATED=1
fi
if [ -n "$TRUNCATED" ]; then
  echo "{_SECTION}TRUNCATED"
fi
echo "{_SECTION}PATCH"
if [ -n "$ORDERED" ]; then
  cat "$SCRATCH/patch-CMRTUX" "$SCRATCH/patch-A" "$SCRATCH/patch-D" 2>/dev/null \\
    | head -c {limit}
else
  git -c core.quotePath=false diff -M "$REF" 2>/dev/null | head -c {limit}
fi
"""


def parse(stdout: str) -> Changes:
    """Split the sections back apart.

    Tolerant of missing sections: a repository with no commits produces some of
    them and not others, and that is a state to render rather than an error.
    """
    sections = _sections(stdout)
    changes = Changes(
        branch=sections.get("BRANCH", "").strip(),
        base=sections.get("BASE", "").strip(),
        patch=sections.get("PATCH", ""),
        untracked_capped="CAPPED" in sections,
    )
    if "ERROR" in sections:
        changes.detail = sections["ERROR"].strip() or "Could not read the worktree."

    files = _numstat(sections.get("STAT", ""))
    # ls-files names a nested repository with a trailing slash; the diff, which
    # sees it as one entry, does not.
    untracked = [p for p in sections.get("UNTRACKED", "").split("\0") if p]
    new = {p.rstrip("/") for p in untracked}
    for f in files:
        # A rename keeps its own status even when the new name is untracked:
        # "moved from" is the more useful thing to say about it.
        if f.previous_path is None and f.path in new:
            f.status = "untracked"
    # Whatever the diff did not cover — all of them when there were too many to
    # read — is still part of what changed, just without lines to count.
    seen = {f.path for f in files}
    files += [
        ChangedFile(path=p, status="untracked") for p in untracked if p.rstrip("/") not in seen
    ]

    files.sort(key=lambda f: (f.status == "untracked", -(f.added + f.removed)))
    changes.files = files
    # The script says when it cut the patch. Measured here instead, a patch of
    # exactly the budget read as cut, and one cut inside a character or with
    # bytes that are not UTF-8 changed length on the way through decoding.
    changes.truncated = "TRUNCATED" in sections
    return changes


def _sections(stdout: str) -> dict[str, str]:
    """Each marker's text, exactly as it was printed.

    Split on newlines and nothing else: str.splitlines also breaks on form
    feeds and other separators a path or a patch can hold, and the paths in
    the NUL-separated sections are passed through byte for byte. The patch
    comes last and is taken whole, without looking inside it for markers.
    """
    out: dict[str, str] = {}
    lines = stdout.split("\n")
    name = ""
    start = 0
    for index, line in enumerate(lines):
        if not line.startswith(_SECTION) or line[len(_SECTION) :] not in _NAMES:
            continue
        if name:
            out[name] = "\n".join(lines[start:index])
        name, start = line[len(_SECTION) :], index + 1
        if name == "PATCH":
            # The trailing newline, if any, ends the last line rather than
            # starting another one.
            out[name] = "\n".join(lines[start:]).removesuffix("\n")
            return out
    if name:
        out[name] = "\n".join(lines[start:])
    return out


# The record walk follows T3 Code's parseTurnDiffFilesFromNumstat
# (apps/server/src/checkpointing/Diffs.ts), Copyright (c) 2026 T3 Tools Inc.,
# used under the MIT License.
def _numstat(text: str) -> list[ChangedFile]:
    """Files from `git diff -z --numstat`.

    Each record is "added<TAB>removed<TAB>path" ending in a NUL. A rename leaves
    the path empty and puts the old and new paths in the next two records, so
    those are consumed with it rather than read as records of their own.
    """
    records = text.split("\0")
    files: list[ChangedFile] = []
    index = 0
    while index < len(records):
        added, _, rest = records[index].partition("\t")
        removed, tab, path = rest.partition("\t")
        index += 1
        if not tab or not _COUNT.fullmatch(added) or not _COUNT.fullmatch(removed):
            continue
        previous = None
        if not path:
            previous = records[index] if index < len(records) else ""
            path = records[index + 1] if index + 1 < len(records) else ""
            index += 2
        if not path or previous == "":
            continue
        # Binary files report '-' rather than a count.
        binary = added == "-" or removed == "-"
        if previous is not None:
            status = "renamed"
        else:
            status = "binary" if binary else "modified"
        files.append(
            ChangedFile(
                path=path,
                added=0 if binary else int(added),
                removed=0 if binary else int(removed),
                status=status,
                previous_path=previous,
            )
        )
    return files


async def read(
    conn: asyncssh.SSHClientConnection,
    container: str,
    workdir: str,
    *,
    limit: int = MAX_PATCH_BYTES,
) -> Changes:
    result = await docker_remote.exec_capture(
        conn, container, ["sh", "-c", _script(workdir, limit)], timeout=60
    )
    if not result.ok and not result.stdout:
        return Changes(detail=(result.stderr or "Could not read the worktree.")[:200])
    return parse(result.stdout)
