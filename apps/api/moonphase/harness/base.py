"""The harness seam.

A harness is "some coding agent that runs in a terminal". Moonphase only needs
to know four things about one: how to launch it, how to give it credentials,
whether those credentials are present, and where it writes its transcript.

Everything above this interface — containers, tmux, the PTY bridge, the UI — is
harness-agnostic, so adding a harness is a new subclass and a new enum value
rather than a change to the session machinery. Four have been: Claude Code,
OpenCode, Pydantic AI and Antigravity. Where one of them needed something the
others did not — a transcript that is not one flat file per conversation, a
sign-in that opens on a picker, a binary released outside npm — that became an
overridable hook here with the old behaviour as its default, not a branch on
which harness it is.
"""

from __future__ import annotations

import abc
import re
import shlex
from dataclasses import dataclass, field
from enum import StrEnum
from typing import Any


# StrEnum rather than (str, Enum): these values are interpolated into SQL enum
# casts and shell commands, and StrEnum guarantees str(x) is "claude_code"
# rather than "HarnessKind.CLAUDE_CODE".
class HarnessKind(StrEnum):
    CLAUDE_CODE = "claude_code"
    OPENCODE = "opencode"
    PYDANTIC_AI = "pydantic_ai"
    ANTIGRAVITY = "antigravity"


class HarnessAuthMode(StrEnum):
    OAUTH = "oauth"
    API_KEY = "api_key"


@dataclass
class HarnessCredential:
    """Decrypted credential material on its way into a container.

    An OAuth sign-in yields one of two shapes depending on the flow: a
    long-lived token meant to be exported as an environment variable, or the
    harness's own credential file to be written verbatim. Both are modelled,
    because which one you get is not ours to choose.
    """

    mode: HarnessAuthMode
    api_key: str | None = None
    oauth_token: str | None = None
    oauth_blob: str | None = None


@dataclass
class AuthStatus:
    authenticated: bool
    mode: HarnessAuthMode | None = None
    detail: str | None = None


@dataclass(frozen=True)
class SessionSpace:
    """Where one session keeps its private state inside a shared container.

    Two people in one project run two agents in one container, and neither
    one's credentials, history or commit identity may leak into the other's. A
    session therefore gets its own HOME — which isolates a harness's config, its
    transcripts and `~/.gitconfig` in one move, without depending on any
    particular tool honouring any particular override variable — and its own
    working directory, which is a git worktree on its own branch.

    The defaults describe the shared layout every session used before sessions
    had owners, so a row written back then still resolves to where its files are.
    """

    home: str = "/home/dev"
    workdir: str = "/workspace"

    @property
    def env_file(self) -> str:
        return f"{self.home}/.moonphase-env"

    @property
    def git_config(self) -> str:
        return f"{self.home}/.gitconfig"


@dataclass
class LaunchSpec:
    """How to start the harness inside an already-running container."""

    # Argv of the process tmux should own.
    command: list[str]
    workdir: str = "/workspace"
    env: dict[str, str] = field(default_factory=dict)


class Harness(abc.ABC):
    kind: HarnessKind
    display_name: str
    # Modes the harness supports, most-preferred first.
    supported_auth_modes: tuple[HarnessAuthMode, ...]
    # The npm package Moonphase installs and keeps current inside each
    # container (see harness_updates.py), and the executable it provides. The
    # image's own copy is frozen at whenever the image was first built, so
    # without this a container runs that version for the rest of its life.
    # None means the harness is not installed from npm.
    managed_package: str | None = None
    # For a harness shipped as a native binary rather than through npm: the
    # base URL of its release manifests, `<base>/<platform>.json` each naming
    # the current version, a tarball and its SHA-512. Set instead of
    # `managed_package`, never alongside it. Both None means the harness is
    # left at the image's copy.
    managed_manifest: str | None = None
    managed_binary: str | None = None
    # A path under a session's HOME that exists once a session has been set up
    # to run this harness. The update script installs it only into containers
    # where one has — an agent is a few hundred megabytes, and most containers
    # never run it — and an npm harness's earlier copies go from those where
    # none has. None means every container keeps it current.
    managed_marker: str | None = None
    # Whether a duplicate, resumed in its own worktree, picks up the copied
    # transcripts. False means it starts a fresh conversation, so duplicating
    # a session does not copy them: they would only take up disk.
    duplicate_resumes: bool = True

    def managed_env(self) -> dict[str, str]:
        """Environment the launcher exports after the session's env file.

        For switching off whatever a harness does on its own that Moonphase now
        does instead — chiefly self-updating, which would install a second copy
        into the shared home volume behind Moonphase's back. Exported last, so
        a profile variable cannot quietly turn it back on.
        """
        return {}

    @abc.abstractmethod
    def launch_spec(
        self, *, resume: bool = False, credential: HarnessCredential | None = None
    ) -> LaunchSpec:
        """Argv and environment for the interactive session.

        `resume` asks the harness to pick up its previous conversation rather
        than start a new one. It matters after a host reboot: the container
        comes back because of its restart policy, but everything inside it
        started fresh, so without this "it survived" would mean an empty prompt
        in the right directory — which is not what anyone meant.

        Harnesses that cannot resume should ignore it and start normally.

        `credential` is passed because for some harnesses the command depends on
        it. A model-agnostic agent has to be told which model to use, and which
        one is possible follows from the key it was given — `clai` defaults to
        OpenAI and takes the model only as an argument, so an Anthropic key
        without one fails asking for an OpenAI key. Harnesses tied to a single
        provider ignore it.
        """

    @abc.abstractmethod
    def credential_files(
        self, credential: HarnessCredential, space: SessionSpace
    ) -> dict[str, str]:
        """Files to materialise in the container home, as {path: contents}.

        Written with mode 0600 before the session starts.
        """

    @abc.abstractmethod
    def credential_env(self, credential: HarnessCredential) -> dict[str, str]:
        """Environment variables the harness reads for authentication."""

    def seed_config_files(self, space: SessionSpace) -> dict[str, str]:
        """First-run config to write, as {path: contents}, only if absent.

        For skipping cosmetic first-run wizards so a user attaching from a
        phone lands on a usable prompt. Never write anything here that
        pre-answers a security decision on the user's behalf — those prompts
        exist because the user, not Moonphase, should answer them.
        """
        return {}

    def first_run_answers(self, profile: Any, space: SessionSpace) -> dict[str, str]:
        """First-run questions answered for someone who said Moonphase may.

        The exception to `seed_config_files`'s rule, and only by the user's
        own choice, read off `profile`: the same {path: contents}, written
        only if absent, so a file the harness has since made its own is left
        alone. Empty when the user has not allowed it.
        """
        del profile, space
        return {}

    def profile_files(self, profile: Any, space: SessionSpace) -> dict[str, str]:
        """The user's global configuration, as {path: contents}.

        Written on every session start, so editing the profile reaches every
        project on its next restart without re-provisioning. Unlike
        `seed_config_files`, these overwrite: the profile is the source of
        truth for the files it owns.
        """
        return {}

    def profile_file_target(self, space: SessionSpace) -> str | None:
        """Path of a config file the harness also mutates on its own, if any.

        Some profile-owned settings live inside a file the harness treats as
        its own state (trust decisions, history, project list) rather than a
        file Moonphase fully owns — `profile_files()`'s blind overwrite would
        destroy that state. Returning a path here routes that file through
        `merge_into_profile_file` instead, which reads it first. None means
        the harness has no such file.
        """
        return None

    def merge_into_profile_file(self, existing: str | None, profile: Any) -> str | None:
        """New contents for `profile_file_target`, given what is there now.

        `existing` is None when the file does not exist yet. Return None to
        leave the file untouched this session.
        """
        del existing, profile
        return None

    def skills_directory(self, space: SessionSpace) -> str | None:
        """Directory of Skill folders this harness owns, if it has Skills.

        Wiped and rewritten from `profile.skills` on every session start, the
        same way `profile_files()` fully owns the files it returns. None means
        the harness has no such concept.
        """
        del space
        return None

    def credentials_merge_target(self, space: SessionSpace) -> str | None:
        """Path of a credentials file the harness also mutates on its own.

        Distinct from `profile_file_target`: this one may already have been
        overwritten wholesale by `credential_files()` earlier in the same
        apply(), so it needs merging into *that* rather than into whatever was
        on disk before this session even started. None means no such file.
        """
        del space
        return None

    def merge_into_credentials_file(
        self,
        existing: str | None,
        mcp_oauth: dict[str, str],
        *,
        keep_account_login: bool = True,
    ) -> str | None:
        """New contents for `credentials_merge_target`.

        `mcp_oauth` maps an MCP server's name to the raw credential entry a
        successful OAuth relay captured for it. `keep_account_login` is false
        when the session now runs on something other than a sign-in stored in
        this file, so a previous account's login left in it must go. Return
        None to leave the file untouched.
        """
        del existing, mcp_oauth, keep_account_login
        return None

    def compose_project_layers(
        self,
        profile: Any,
        project_row: dict[str, Any] | None,
        session_row: dict[str, Any] | None,
    ) -> Any:
        """Layer project- and session-level config over the org profile.

        `project_row` and `session_row` carry the same fields as the profile
        (settings/CLAUDE.md/MCP servers/skills, for a harness that has them),
        scoped to one project or one session rather than the whole org. A
        harness with no such concept returns `profile` unchanged.
        """
        del project_row, session_row
        return profile

    def activity_signals(self) -> Any:
        """Hints for reading a still terminal, as an `ActivitySignals`.

        Returned loosely typed to keep this module free of a dependency on
        `activity`, which imports the harness registry. Patterns only refine a
        pane that has already stopped changing, so an out-of-date pattern
        mislabels a state rather than missing the transition.
        """
        from ..activity import ActivitySignals

        return ActivitySignals()

    def interrupt_keys(self) -> tuple[str, ...]:
        """tmux key names that stop the agent's turn, pressed in this order.

        What the feed's Stop button sends (see `activity.send_interrupt`).
        Empty means Moonphase does not know the key for this harness, and then
        no button is offered at all: a guessed key lands in a working agent as
        input, or in a question it is asking as an answer. Every name must be
        one `sessions.send_key_names` accepts.
        """
        return ()

    def parse_transcript_record(self, record: Any, source: str | None = None) -> list[Any]:
        """Turn one transcript line into zero or more `TranscriptEvent`s.

        Loosely typed for the same reason as `activity_signals`: the transcript
        module imports the harness registry, so naming its types here would be
        circular. A harness that writes no transcript returns nothing and the
        feed simply stays empty.

        `source` names the file the line came from, relative to
        `transcript_dir` (see `transcript.file_identity`). Event ids have to be
        unique across every conversation a feed ever shows, because the client
        de-duplicates by id across a switch from one file to the next; a
        harness whose records carry no id of their own builds one from this.
        """
        del record, source
        return []

    def live_transcript_script(self, space: SessionSpace) -> str:
        """A `sh` snippet printing the path of the live transcript, or nothing.

        The default is the newest `*.jsonl` directly in `transcript_dir`, which
        is how a harness writing one flat file per conversation is followed. A
        harness that nests its transcripts, or names every one of them alike,
        says where the current one is instead.
        """
        return (
            f"ls -1t {shlex.quote(self.transcript_dir(space))}/*.jsonl 2>/dev/null"
            " | head -1"
        )

    def auth_status_script(self) -> str | None:
        """A `sh` snippet printing the harness's own auth status as JSON.

        Preferred over `auth_probe_script` when the harness offers it, since
        checking for the presence of a credentials file says nothing about
        whether the credential is still valid.
        """
        return None

    def login_command(self) -> list[str] | None:
        """Argv for an interactive sign-in, driven over a PTY and relayed.

        None means the harness cannot be signed into interactively and must
        use an API key.
        """
        return None

    def login_url_pattern(self) -> str | None:
        """Regex matching the authorization URL the login flow prints."""
        return None

    def login_preamble(self) -> tuple[tuple[str, str], ...]:
        """Screens to get past before the sign-in prints its URL.

        Each entry is (regex, tmux key name): when the pane matches the regex,
        that key is sent, once, in order. For a sign-in that opens on a picker
        rather than going straight to its URL. Only ever the choice the person
        already made by pressing a sign-in button in Moonphase — never a
        question they have not been asked.
        """
        return ()

    def login_url(self, pane: str) -> str | None:
        """The authorization URL in a captured sign-in pane, or None yet.

        The pane hard-wraps a long URL, so the default rejoins the lines before
        matching `login_url_pattern`. A harness that wraps differently — with an
        indent on every continuation line, say, which a plain rejoin would
        leave in the middle of the URL — overrides this.
        """
        pattern = re.compile(self.login_url_pattern() or r"https://\S+")
        match = pattern.search(pane.replace("\n", ""))
        return match.group(0).rstrip(")]},.") if match else None

    def login_failure_patterns(self) -> tuple[str, ...]:
        """Regexes, matched case-insensitively against the pane after a code is
        submitted, meaning the harness rejected it."""
        return (r"invalid code", r"expired", r"authentication failed")

    def credential_paths(self) -> list[str]:
        """Files to harvest after an interactive sign-in succeeds.

        The sign-in relay runs in a throwaway container of its own, not in a
        session, so these are paths under the plain default `SessionSpace`.
        The first that exists and is not empty becomes the stored credential.
        """
        return []

    @abc.abstractmethod
    def auth_probe_script(self, space: SessionSpace) -> str:
        """A `sh` snippet whose exit status reveals whether auth is present.

        A snippet rather than an argv, because the caller runs it in a shell
        that has already sourced the credential env file. Nesting another
        `sh -c` would drop those variables, since sourcing creates shell
        variables and only the caller's surrounding `set -a` exports them.
        """

    @abc.abstractmethod
    def transcript_dir(self, space: SessionSpace) -> str:
        """Directory the harness writes JSONL session transcripts into.

        The phone client tails this rather than scraping the terminal, so the
        two surfaces stay in sync without a scraping protocol.
        """

    @abc.abstractmethod
    def version_command(self) -> list[str]:
        """Command printing the installed harness version."""


_REGISTRY: dict[HarnessKind, Harness] = {}


def register(harness: Harness) -> Harness:
    _REGISTRY[harness.kind] = harness
    return harness


def get(kind: HarnessKind | str) -> Harness:
    if isinstance(kind, str):
        kind = HarnessKind(kind)
    try:
        return _REGISTRY[kind]
    except KeyError:
        raise ValueError(f"No harness registered for {kind!r}.") from None


def available() -> list[Harness]:
    # In the enum's order rather than the order modules happened to import in:
    # the first one is what a new project is offered by default, and that
    # should not change because an import line was sorted.
    return [_REGISTRY[kind] for kind in HarnessKind if kind in _REGISTRY]
