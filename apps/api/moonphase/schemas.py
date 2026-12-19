"""Request and response models for the HTTP API."""

from __future__ import annotations

import re
from datetime import datetime
from typing import Any, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator

from .push import InvalidPushEndpoint
from .push import validate_endpoint as _validate_push_endpoint

SshAuthMode = Literal["password_bootstrap", "managed_key", "provided_key"]
HarnessKindStr = Literal["claude_code", "opencode", "pydantic_ai", "antigravity"]
HarnessAuthModeStr = Literal["oauth", "api_key"]

# What you grant someone.
ShareRoleStr = Literal["viewer", "collaborator"]
# What they end up with. Computed by the database; see the sharing migration.
#   admin  everything, including deleting it and managing its shares
#   write  use it: start, stop, type into it, create projects on it
#   read   watch it
#   host   you own the machine a project runs on, but not the project
AccessStr = Literal["admin", "write", "read", "host"]


class ORMModel(BaseModel):
    model_config = ConfigDict(from_attributes=True)


# --- organizations ----------------------------------------------------------


class OrganizationOut(ORMModel):
    id: UUID
    name: str
    slug: str
    is_personal: bool
    role: str | None = None
    created_at: datetime


# --- servers ----------------------------------------------------------------


class ServerCreate(BaseModel):
    org_id: UUID | None = Field(
        default=None,
        description="Defaults to the caller's personal organization.",
    )
    name: str = Field(min_length=1, max_length=64)
    host: str = Field(min_length=1, max_length=255)
    port: int = Field(default=22, ge=1, le=65535)
    ssh_user: str = Field(min_length=1, max_length=64)
    auth_mode: SshAuthMode

    # password_bootstrap
    password: str | None = None
    # provided_key
    private_key: str | None = None
    passphrase: str | None = None

    auto_install_docker: bool = True

    # Off by default, unlike Docker itself: this installs a second piece of
    # software on the managed server (Sysbox) purely so a project can later
    # opt into running its own Docker safely. Most servers will never need
    # it, so nothing installs it unless asked.
    auto_install_sysbox: bool = False

    # Required to add a server at all when MOONPHASE_SSH_TRUST_ON_FIRST_USE is
    # disabled — otherwise there is nothing for the first connection's host
    # key to be checked against. Optional otherwise: the connection pins
    # whatever it first sees, same as before this existed.
    expected_host_key_fingerprint: str | None = Field(default=None, max_length=128)

    @field_validator("host")
    @classmethod
    def _clean_host(cls, v: str) -> str:
        v = v.strip()
        if not v or " " in v:
            raise ValueError("Host must be a hostname or IP address with no spaces.")
        return v

    @field_validator("expected_host_key_fingerprint")
    @classmethod
    def _clean_fingerprint(cls, v: str | None) -> str | None:
        if v is None:
            return None
        v = v.strip()
        if not v:
            return None
        if not v.startswith("SHA256:"):
            raise ValueError(
                "Expected a SHA256 host key fingerprint, the form `ssh-keyscan` "
                "and most SSH clients print (starting with 'SHA256:')."
            )
        return v

    def validate_credentials(self) -> None:
        """Cross-field checks the auth mode implies."""
        if self.auth_mode == "password_bootstrap" and not self.password:
            raise ValueError("A password is required for password bootstrap.")
        if self.auth_mode == "provided_key" and not self.private_key:
            raise ValueError("A private key is required for this auth mode.")


class ServerOut(ORMModel):
    id: UUID
    org_id: UUID
    name: str
    host: str
    port: int
    ssh_user: str
    ssh_auth_mode: SshAuthMode
    status: str
    status_detail: str | None
    host_key_fingerprint: str | None
    docker_version: str | None
    sysbox_version: str | None = None
    sysbox_status_detail: str | None = None
    managed_public_key: str | None
    last_seen_at: datetime | None
    created_at: datetime
    project_count: int = 0
    # What this caller may do with it, and whether it reached them through a
    # share rather than their own organization.
    access: AccessStr = "admin"
    shared: bool = False
    share_count: int = 0


class UserNamespacesOut(BaseModel):
    # None on a kernel with no such restriction at all.
    restricted: bool | None
    lifted_by_moonphase: bool


class UserNamespacesIn(BaseModel):
    allow: bool


class ServerBootstrapOut(BaseModel):
    server: ServerOut
    status: str
    detail: str | None = None
    # Present when the user must install a key manually.
    public_key_to_install: str | None = None


# --- projects ---------------------------------------------------------------


class ProjectCreate(BaseModel):
    server_id: UUID
    name: str = Field(min_length=1, max_length=64)
    harness: HarnessKindStr = "claude_code"
    # Base distribution for the container. Validated against the catalogue.
    environment: str = "debian"
    repo_url: str | None = None
    cpus: str | None = None
    memory: str | None = None
    # Off by default. Starts the container under Sysbox instead of the
    # default runtime, so the project can safely install and run its own
    # Docker — see docs/guides/docker-access.md. Requires the chosen server
    # to have Sysbox installed; checked in the route handler, not here,
    # since that needs a database lookup.
    docker_access: bool = False

    @field_validator("repo_url")
    @classmethod
    def _clean_repo(cls, v: str | None) -> str | None:
        if v is None:
            return None
        v = v.strip()
        if not v:
            return None
        if not (v.startswith(("https://", "http://", "git@", "ssh://"))):
            raise ValueError("Repository URL must be an http(s), ssh:// or git@ URL.")
        return v


class ProjectOut(ORMModel):
    id: UUID
    org_id: UUID
    server_id: UUID
    server_name: str | None = None
    name: str
    slug: str
    harness: HarnessKindStr
    environment: str = "debian"
    repo_url: str | None
    container_name: str | None
    status: str
    status_detail: str | None
    preview_port: int | None
    preview_url: str | None
    created_at: datetime
    docker_access: bool = False
    # The Claude account the owner's sessions here run on, unless a session
    # names its own. Null means the owner's default account.
    harness_credential_id: UUID | None = None
    # What the agent is doing right now, so the sidebar means something.
    activity: str = "unknown"
    activity_detail: str | None = None
    activity_at: datetime | None = None
    # When that was last confirmed; see SessionOut for why it matters.
    checked_at: datetime | None = None
    access: AccessStr = "admin"
    shared: bool = False
    share_count: int = 0


# --- sharing ------------------------------------------------------------------


class ShareIn(BaseModel):
    email: str = Field(min_length=3, max_length=320)
    role: ShareRoleStr = "collaborator"

    @field_validator("email")
    @classmethod
    def _clean_email(cls, v: str) -> str:
        v = v.strip().lower()
        # Deliberately not RFC-complete: the address either matches an account
        # here or it does not, and over-strict validation rejects real ones.
        if v.count("@") != 1 or v.startswith("@") or v.endswith("@") or " " in v:
            raise ValueError("That does not look like an email address.")
        return v


class ShareRoleIn(BaseModel):
    role: ShareRoleStr


class ShareOut(BaseModel):
    id: UUID
    email: str
    role: ShareRoleStr
    # False until the invitee has signed up and the grant has been claimed.
    accepted: bool = False
    created_at: datetime
    # True for the row describing the caller, so the UI can offer "leave"
    # instead of "revoke".
    is_you: bool = False


class PushSubscriptionIn(BaseModel):
    endpoint: str = Field(min_length=8, max_length=2048)
    p256dh: str = Field(min_length=8, max_length=512)
    auth: str = Field(min_length=8, max_length=512)
    user_agent: str | None = None

    @field_validator("endpoint")
    @classmethod
    def _real_push_service(cls, v: str) -> str:
        # Otherwise this is a way to make the server POST to any URL of an
        # authenticated caller's choosing — see push.validate_endpoint.
        try:
            _validate_push_endpoint(v)
        except InvalidPushEndpoint as exc:
            raise ValueError(str(exc)) from exc
        return v


class PushRenewIn(PushSubscriptionIn):
    """A subscription the browser replaced on its own, from the service worker.

    The worker has no sign-in to send, so the old subscription's endpoint and
    auth secret are the proof instead: only the browser that subscribed and
    this server ever knew both. The new endpoint is still checked like any
    other (see PushSubscriptionIn).
    """

    old_endpoint: str = Field(min_length=8, max_length=2048)
    old_auth: str = Field(min_length=8, max_length=512)


class PushStatusIn(BaseModel):
    # This device's own subscription, or None when the browser has none. Push
    # is per device, so "is anyone subscribed" is the wrong question: a second
    # phone was told it was already on and could never turn itself on.
    endpoint: str | None = Field(default=None, max_length=2048)


class PushStatusOut(BaseModel):
    configured: bool
    public_key: str | None = None
    # Whether the device that asked is subscribed. Never "any of yours".
    subscribed: bool = False


class ActivityOut(BaseModel):
    state: str = "unknown"
    detail: str | None = None
    changed_at: datetime | None = None


class SessionOut(ORMModel):
    id: UUID
    project_id: UUID
    tmux_session: str
    # What to call it. `tmux_session` names the actual tmux session and
    # derives the worktree and branch it can never safely be renamed to match
    # (see the rename endpoint); this is the editable label shown instead.
    # Falls back to tmux_session until someone sets one.
    display_name: str | None = None
    harness: HarnessKindStr
    state: str
    started_at: datetime | None
    last_attached_at: datetime | None
    transcript_path: str | None
    activity: str = "unknown"
    activity_detail: str | None = None
    # When the state last changed, and when it was last confirmed. The second
    # is what says whether the first is news or a guess: a session the monitor
    # cannot reach keeps its old state, and presenting that as current is how
    # an agent that stopped hours ago goes on looking busy.
    activity_at: datetime | None = None
    checked_at: datetime | None = None
    # Who it runs as. A session is one person's: their credentials, their
    # branch, their commits.
    user_id: UUID | None = None
    owner: str | None = None
    is_mine: bool = False
    # Present when listed across projects, so a session can be named somewhere
    # its project is not already on screen.
    project_name: str | None = None
    # The git worktree this session works in, and the branch it is on.
    workdir: str = "/workspace"
    branch: str | None = None
    # The account this session was told to run on. Null means it follows the
    # project's account, then the owner's default.
    harness_credential_id: UUID | None = None
    # Devices currently viewing this session. Live from tmux, not stored:
    # a stale count would be worse than none.
    attached_clients: int = 0
    # True when it exists in tmux right now.
    alive: bool = False
    # Set only on the response that created the worktree, when where it started
    # is worth a word: origin could not be reached, local commits won over
    # origin's, or the requested branch was not used. Not stored.
    start_note: str | None = None


class SessionStartIn(BaseModel):
    restart: bool = False
    # Ask the harness to reopen its previous conversation rather than start a
    # new one. What makes a session survive its container being restarted.
    resume: bool = False
    # Which tmux session. Left out, it resolves to the caller's own — never
    # somebody else's, which would run their subscription on your keystrokes.
    session: str | None = None
    # Which harness to run on restart. Left out, it keeps the session's current harness.
    harness: HarnessKindStr | None = None


class SessionCreateIn(BaseModel):
    # Optional: left out, the name is derived from who is asking, which is now
    # the useful default because names identify people in a shared project.
    name: str | None = Field(default=None, max_length=48)
    # Optional: which branch the session's worktree should start from. Only
    # matters the first time a session by this name is created — a branch
    # already on disk from an earlier session of the same name is resumed as
    # it is, not rebased onto this. Left out, it starts from the branch
    # `/workspace` itself is on, refreshed from origin first.
    # Constrained rather than merely length-capped: this value reaches a git
    # command line, where an argument beginning with `-` is read as an option
    # no matter how it is quoted, and `--upload-pack=` runs a command. Must
    # begin with a letter or digit for that reason.
    branch: str | None = Field(
        default=None, max_length=255, pattern=r"^[A-Za-z0-9][A-Za-z0-9._/-]*$"
    )
    # Which of the caller's accounts to run on. Left out, the project's
    # account, then the caller's default.
    account_id: UUID | None = None
    # Which harness to run in this session. Left out, defaults to the project's harness.
    harness: HarnessKindStr | None = None


class DiffLineOut(BaseModel):
    sign: str
    text: str


class TodoItemOut(BaseModel):
    content: str
    status: str


class QuestionOptionOut(BaseModel):
    label: str
    description: str = ""


class QuestionOut(BaseModel):
    question: str
    header: str = ""
    multi_select: bool = False
    options: list[QuestionOptionOut] = Field(default_factory=list)
    answer: str | None = None


class TranscriptEventOut(BaseModel):
    id: str
    kind: str
    text: str = ""
    at: datetime | None = None
    tool: str | None = None
    ok: bool | None = None
    sidechain: bool = False
    # Everything below used to be silently dropped on the REST polling
    # fallback (the live WebSocket path sends the full dataclass and was
    # never affected) — this model validates every field `TranscriptEvent`
    # actually carries now, so polling stops losing diffs, screenshots and
    # todo checklists it always claimed to have.
    diff: list[DiffLineOut] | None = None
    added: int = 0
    removed: int = 0
    truncated: bool = False
    image_media_type: str | None = None
    image_data: str | None = None
    todos: list[TodoItemOut] | None = None
    plan: str | None = None
    questions: list[QuestionOut] | None = None


class PromptOptionOut(BaseModel):
    key: str
    label: str


class PromptOut(BaseModel):
    question: str
    options: list[PromptOptionOut] = Field(default_factory=list)
    # A question only the terminal can answer — one picked with the arrow
    # keys — so there is nothing to tap and nothing typed is sent to it.
    terminal_only: bool = False
    # What the screen says above a list picked by highlight: the warnings
    # that go with Claude Code's folder trust question, say.
    context: str | None = None


class FeedOut(BaseModel):
    """One poll's worth of everything the phone client needs."""

    events: list[TranscriptEventOut] = Field(default_factory=list)
    cursor: str = ""
    # False until the harness has written a transcript.
    available: bool = True
    activity: str = "unknown"
    # Present only while the agent is blocked on a question.
    prompt: PromptOut | None = None
    # Whether the session's harness has a key that stops it mid-turn, and so
    # whether `feed/interrupt` can ever do anything here.
    can_interrupt: bool = False


class InterruptOut(BaseModel):
    """What came of a Stop that was sent."""

    # Whether the terminal went still after the Escape, which is the feed's
    # sign that the agent stopped. The activity says so only once the pane
    # has been still for a while, too late to tell the button to go.
    stopped: bool


class AnswerIn(BaseModel):
    """A tapped option, or typed text, for a waiting prompt.

    `max_length` matches `SendKeysIn` rather than an option key's usual
    length: this same field carries a typed chat message, and now an attached
    image's path within it, either of which can run well past a couple of
    characters.
    """

    key: str = Field(min_length=1, max_length=8192)
    # The tapped option's label, sent with its number so the server can refuse
    # when that number means something else on screen by now.
    label: str | None = Field(default=None, max_length=400)


class UploadOut(BaseModel):
    """Where an uploaded image landed inside the session's container.

    The path is what the caller sends back through `feed/answer`, so the
    agent sees it exactly as it would a path typed by hand.
    """

    path: str


class SendKeysIn(BaseModel):
    keys: str = Field(min_length=1, max_length=8192)
    enter: bool = True


class HarnessCredentialIn(BaseModel):
    org_id: UUID | None = None
    project_id: UUID | None = None
    harness: HarnessKindStr = "claude_code"
    auth_mode: HarnessAuthModeStr
    label: str | None = None
    api_key: str | None = None
    oauth_blob: str | None = None

    def validate_material(self) -> None:
        if self.auth_mode == "api_key" and not self.api_key:
            raise ValueError("An API key is required for api_key mode.")
        if self.auth_mode == "oauth" and not self.oauth_blob:
            raise ValueError("OAuth credentials are required for oauth mode.")


class HarnessCredentialOut(BaseModel):
    id: UUID
    org_id: UUID
    project_id: UUID | None
    harness: HarnessKindStr
    auth_mode: HarnessAuthModeStr
    label: str | None
    is_default: bool = False
    created_at: datetime


class HarnessAccountOut(BaseModel):
    """One of a person's accounts for a harness. Never the material itself."""

    id: UUID
    label: str | None
    auth_mode: HarnessAuthModeStr
    is_default: bool
    created_at: datetime
    updated_at: datetime


class HarnessAccountUpdateIn(BaseModel):
    label: str | None = Field(default=None, min_length=1, max_length=80)
    # Only `true` means anything: an account stops being the default by
    # another one becoming it.
    is_default: bool | None = None


class AccountChoiceIn(BaseModel):
    """Which account to run on. Null means "follow the default"."""

    account_id: UUID | None = None


class HarnessInfoOut(BaseModel):
    kind: str
    display_name: str
    supported_auth_modes: list[str]
    # Implemented by this build of Moonphase.
    available: bool = True
    # Signed in, so projects using it will actually work.
    configured: bool = False
    login_supported: bool = False


class EnvironmentOut(BaseModel):
    key: str
    display_name: str
    description: str
    base_image: str
    setup_script: str | None = None
    # Ships with Moonphase, so it cannot be deleted (only shadowed).
    builtin: bool = True
    # Projects currently using it, so the UI can warn before deleting.
    project_count: int = 0


class EnvironmentIn(BaseModel):
    org_id: UUID | None = None
    key: str = Field(min_length=2, max_length=40)
    display_name: str = Field(min_length=1, max_length=64)
    description: str | None = None
    base_image: str = Field(min_length=1, max_length=200)
    setup_script: str | None = None

    @field_validator("key")
    @classmethod
    def _slug(cls, v: str) -> str:
        v = v.strip().lower()
        if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,38}[a-z0-9]", v):
            raise ValueError(
                "Key must be lowercase letters, digits and hyphens, and start "
                "and end with a letter or digit."
            )
        return v

    @field_validator("base_image")
    @classmethod
    def _image(cls, v: str) -> str:
        v = v.strip()
        if " " in v:
            raise ValueError("Base image must not contain spaces.")
        return v


# --- workspace profile ------------------------------------------------------


def _valid_json_object(v: str | None) -> str | None:
    """Reject malformed JSON here rather than letting the harness choke.

    An object specifically, not merely valid JSON: `settings.json` and
    `.mcp.json` are both objects, and a bare string or list parses fine while
    producing a container where the harness silently ignores the file.
    Failing at the point someone can still fix it is the whole value of
    checking at all.
    """
    if v is None or not v.strip():
        return None
    import json

    try:
        parsed = json.loads(v)
    except json.JSONDecodeError as exc:
        raise ValueError(f"Must be valid JSON: {exc}") from exc
    if not isinstance(parsed, dict):
        raise ValueError("Must be a JSON object.")
    return v


# A skill's name becomes a directory name (`~/.claude/skills/<name>/SKILL.md`),
# so it is restricted to what is safe there — the same pattern profile.py
# checks again server-side before it ever reaches a shell command.
_SKILL_NAME_PATTERN = r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$"


def _valid_skills(v: dict[str, str]) -> dict[str, str]:
    import re

    for name in v:
        if not re.match(_SKILL_NAME_PATTERN, name):
            raise ValueError(
                f"Skill name {name!r} must be letters, numbers, - or _, starting "
                "with a letter or number."
            )
    return v


# An env var key becomes a literal `KEY=value` line in a file that gets
# `.`-sourced as bash (profile.py's apply() and sessions.py's launcher script
# and is_authenticated() all do this) — so it is restricted to what a POSIX
# shell itself accepts as a variable name. Only the *value* is shell-quoted
# when that file is written; an unrestricted key would let a newline, `;` or
# backtick in it become literal shell syntax the moment the file is sourced.
_ENV_KEY_PATTERN = r"^[A-Za-z_][A-Za-z0-9_]*$"


def _valid_env_vars(v: dict[str, str]) -> dict[str, str]:
    import re

    for key in v:
        if not re.match(_ENV_KEY_PATTERN, key):
            raise ValueError(
                f"Environment variable name {key!r} must be letters, numbers or "
                "_, and can't start with a number."
            )
    return v


class WorkspaceProfileIn(BaseModel):
    org_id: UUID | None = None
    claude_settings_json: str | None = None
    claude_md: str | None = None
    mcp_json: str | None = None
    skills: dict[str, str] = Field(default_factory=dict)
    env_vars: dict[str, str] = Field(default_factory=dict)
    git_user_name: str | None = None
    git_user_email: str | None = None

    @field_validator("claude_settings_json", "mcp_json")
    @classmethod
    def _valid_json(cls, v: str | None) -> str | None:
        return _valid_json_object(v)

    @field_validator("skills")
    @classmethod
    def _valid_skill_names(cls, v: dict[str, str]) -> dict[str, str]:
        return _valid_skills(v)

    @field_validator("env_vars")
    @classmethod
    def _valid_env_var_names(cls, v: dict[str, str]) -> dict[str, str]:
        return _valid_env_vars(v)


class WorkspaceProfileOut(BaseModel):
    org_id: UUID
    claude_settings_json: str | None
    claude_md: str | None
    mcp_json: str | None
    skills: dict[str, str] = Field(default_factory=dict)
    env_vars: dict[str, str]
    git_user_name: str | None
    git_user_email: str | None
    # Antigravity's first-run questions Moonphase may answer for you; see
    # WorkspaceProfile.
    antigravity_accept_terms: bool = False
    antigravity_trust_folders: bool = False
    # agy's own settings.json keys every session starts with — Moonphase's
    # defaults until the person saves their own.
    antigravity_settings: dict[str, Any] = Field(default_factory=dict)
    # Whether an agent cut off by a server restart is told to carry on; see
    # WorkspaceProfile.
    continue_after_restart: bool = False
    # Connection state, never the credentials themselves.
    harness_connected: bool = False
    harness_auth_mode: str | None = None
    github_connected: bool = False
    github_account: str | None = None
    github_scopes: str | None = None


class AntigravitySettingsIn(BaseModel):
    org_id: UUID | None = None
    # agy's settings.json keys. Null goes back to Moonphase's defaults.
    settings: dict[str, Any] | None


class AntigravityFirstRunIn(BaseModel):
    org_id: UUID | None = None
    accept_terms: bool
    trust_folders: bool


class ContinueAfterRestartIn(BaseModel):
    org_id: UUID | None = None
    enabled: bool


# --- project / session Claude config ----------------------------------------
#
# Same fields as the workspace profile, scoped to one project or one session
# instead of the whole org — see moonphase/harness/claude_code.py's
# `compose_project_layers` for how the Claude-specific ones combine, and
# `runtime.load_session_profile` for env_vars, which is harness-agnostic and
# combines the same way (most specific scope wins a key) regardless.


class ClaudeConfigIn(BaseModel):
    claude_settings_json: str | None = None
    claude_md: str | None = None
    mcp_json: str | None = None
    skills: dict[str, str] = Field(default_factory=dict)
    env_vars: dict[str, str] = Field(default_factory=dict)

    @field_validator("claude_settings_json", "mcp_json")
    @classmethod
    def _valid_json(cls, v: str | None) -> str | None:
        return _valid_json_object(v)

    @field_validator("skills")
    @classmethod
    def _valid_skill_names(cls, v: dict[str, str]) -> dict[str, str]:
        return _valid_skills(v)

    @field_validator("env_vars")
    @classmethod
    def _valid_env_var_names(cls, v: dict[str, str]) -> dict[str, str]:
        return _valid_env_vars(v)


class ClaudeConfigOut(BaseModel):
    claude_settings_json: str | None
    claude_md: str | None
    mcp_json: str | None
    skills: dict[str, str] = Field(default_factory=dict)
    env_vars: dict[str, str] = Field(default_factory=dict)


# --- harness sign-in --------------------------------------------------------


class HarnessLoginStart(BaseModel):
    org_id: UUID | None = None
    harness: HarnessKindStr = "claude_code"
    # Which server runs the throwaway login container. Defaults to any online one.
    server_id: UUID | None = None
    # Sign in to an account that already exists, replacing its credential...
    account_id: UUID | None = None
    # ...or add a new one under this name. With neither, the default account
    # is replaced, which is what signing in meant before there could be more
    # than one.
    label: str | None = Field(default=None, min_length=1, max_length=80)


class HarnessLoginOut(BaseModel):
    session_id: str
    state: str
    url: str | None = None
    detail: str | None = None
    # Live terminal contents. Shown while verifying and on failure, so a flow
    # that stalls is diagnosable instead of opaque.
    pane: str | None = None


class HarnessLoginCode(BaseModel):
    session_id: str
    code: str = Field(min_length=1, max_length=4096)


class HarnessApiKeyIn(BaseModel):
    org_id: UUID | None = None
    harness: HarnessKindStr = "claude_code"
    api_key: str = Field(min_length=8, max_length=512)
    # Same meaning as on HarnessLoginStart.
    account_id: UUID | None = None
    label: str | None = Field(default=None, min_length=1, max_length=80)


# --- MCP server OAuth ---------------------------------------------------------
#
# The same relayed-flow shape as HarnessLogin*, one level down: a specific MCP
# server rather than the harness's own account, driven inside a project's
# session rather than a throwaway container. See mcp_login.py.


class McpOAuthStartIn(BaseModel):
    server_name: str = Field(min_length=1, max_length=128)


class McpOAuthOut(BaseModel):
    session_id: str
    # Which project's session the relay is actually running through — the
    # caller does not always know this in advance (Connect offered from a
    # project's or the org's own Configure dialog auto-picks one), so it is
    # reported back rather than assumed, and used for every subsequent poll
    # and paste call.
    project_id: str
    state: str
    url: str | None = None
    detail: str | None = None
    pane: str | None = None


class McpOAuthPasteIn(BaseModel):
    # No session id: it is a path parameter on the only route that takes this,
    # and the handler reads it from there. Requiring it here as well meant
    # every paste was refused with "Field required" — the client had nothing
    # to put in it, because the id was already in the URL.
    redirect_url: str = Field(min_length=1, max_length=4096)


class McpOAuthConnectionOut(BaseModel):
    id: UUID
    server_name: str
    created_at: datetime
    updated_at: datetime


class McpHealthOut(BaseModel):
    name: str
    ok: bool
    detail: str


# --- github -----------------------------------------------------------------


class GitHubDeviceStart(BaseModel):
    org_id: UUID | None = None


class GitHubDeviceOut(BaseModel):
    session_id: str
    state: str
    user_code: str | None = None
    verification_uri: str | None = None
    interval: int = 5
    detail: str | None = None
    account: str | None = None


class GitHubTokenIn(BaseModel):
    org_id: UUID | None = None
    token: str = Field(min_length=8, max_length=512)


class GitHubRepoOut(BaseModel):
    full_name: str
    clone_url: str
    private: bool
    description: str | None = None
    pushed_at: str | None = None


# --- previews ---------------------------------------------------------------


class DetectedPortOut(BaseModel):
    port: int
    bind: str
    process: str | None = None
    loopback_only: bool = False
    shared: bool = False
    url: str | None = None


class PreviewServiceOut(BaseModel):
    """One thing listening in the container, and what it appears to be."""

    port: int
    # 'page' serves HTML and is what someone means by "open the app"; 'api'
    # answers JSON; 'unknown' did not respond to an HTTP request at all.
    kind: Literal["page", "api", "unknown"] = "unknown"
    # The page's <title>, which names it far better than a port number does.
    title: str | None = None
    process: str | None = None


class PreviewOut(BaseModel):
    """Where to point a browser so the container's own addresses resolve."""

    proxy_host: str
    # Ordered by what a person most likely meant to open. Not a declaration and
    # not exhaustive: the proxy carries whatever is asked for, including ports
    # that appear after this was built.
    services: list[PreviewServiceOut] = Field(default_factory=list)
    container: str


class PortShareIn(BaseModel):
    port: int = Field(ge=1, le=65535)


class InstanceConfigOut(BaseModel):
    """What a client needs to reach this instance, discovered from its URL."""

    supabase_url: str
    # Public by design: it is shipped to every browser and grants nothing on
    # its own, because every table behind it has row level security.
    supabase_anon_key: str
    # Public half of the push signing pair. Null when push is not configured,
    # which the client should say rather than silently offering notifications.
    vapid_public_key: str | None = None
    version: str
    # Whether this instance is taking new accounts. The sign-in page has no
    # token and no other way to know, so without this it offered a "create one"
    # link that could only ever fail.
    signup_open: bool = True


# --- usage --------------------------------------------------------------------


class UsageSliceOut(BaseModel):
    """One model's share of a period."""

    model: str
    tokens: int
    input_tokens: int = 0
    output_tokens: int = 0
    cache_read_tokens: int = 0
    cache_write_tokens: int = 0
    thinking_tokens: int = 0
    # Null when no rate is known for this model. Distinct from zero: showing
    # $0.00 for an unpriced model is a confident lie about someone's bill.
    cost: float | None = None
    priced: bool = False


class UsageProjectOut(BaseModel):
    project_id: UUID | None = None
    project_name: str
    tokens: int = 0
    cost: float | None = None


class AttentionOut(BaseModel):
    """A question waiting on you, ready to answer without opening anything."""

    project_id: UUID
    project_name: str
    session: str
    activity_at: datetime | None = None
    question: str = ""
    # Null when the pane could not be parsed into buttons; the tail is still
    # there, so the answer is typed rather than tapped.
    prompt: PromptOut | None = None
    tail: str = ""


class ChangedFileOut(BaseModel):
    path: str
    added: int = 0
    removed: int = 0
    # 'untracked' is a file git has never seen, 'renamed' one git matched to
    # the file it used to be, which is `previous_path`.
    status: str = "modified"
    previous_path: str | None = None


class ChangesOut(BaseModel):
    """What a session has done to the code, committed or not."""

    branch: str = ""
    base: str = ""
    added: int = 0
    removed: int = 0
    files: list[ChangedFileOut] = Field(default_factory=list)
    patch: str = ""
    truncated: bool = False
    # The new files were too many or too large to read on every poll, so they
    # are listed without their lines.
    untracked_capped: bool = False
    # Set when the worktree is not a repository, which is a state to render
    # rather than an error to raise.
    detail: str | None = None
    # A hash of all of the above. Sent back as `since`, it gets `unchanged`
    # and nothing else when nothing has changed.
    version: str = ""
    unchanged: bool = False


class CheckpointOut(BaseModel):
    """One save point, named by whoever made it."""

    id: str
    at: str
    label: str
    # True when the files on disk still match this point.
    current: bool = False
    # Made by Moonphase on the way to somewhere else, not chosen by a person.
    automatic: bool = False


class CheckpointsOut(BaseModel):
    points: list[CheckpointOut] = Field(default_factory=list)
    # Files changed since the newest point, so "you have unsaved work" is a
    # fact rather than a guess.
    unsaved: int = 0
    detail: str | None = None


class SaveCheckpointIn(BaseModel):
    label: str | None = Field(default=None, max_length=120)


class DigestOut(BaseModel):
    """What the agent did, counted."""

    created: list[str] = Field(default_factory=list)
    edited: list[str] = Field(default_factory=list)
    commands: int = 0
    installs: int = 0
    tests: int = 0
    searches: int = 0
    last_said: str = ""
    detail: str | None = None


class SearchHitOut(BaseModel):
    project_id: UUID
    project_name: str
    session: str
    at: str = ""
    role: str = ""
    text: str = ""


class SearchOut(BaseModel):
    query: str
    hits: list[SearchHitOut] = Field(default_factory=list)
    # True when a machine did not answer in time, so the list is incomplete
    # rather than empty.
    partial: bool = False


class UsageWindowOut(BaseModel):
    """One limit period, anchored to when it actually opened."""

    label: str
    hours: int
    # Null when nothing has opened a window: no work, no clock running.
    started_at: datetime | None = None
    resets_at: datetime | None = None
    tokens: int = 0
    cost: float | None = None
    # What the plan allows, if the person has said. Null renders as no bar
    # rather than as a full one or an empty one, both of which would be claims.
    limit_tokens: int | None = None
    percent: float | None = None


class UsageOut(BaseModel):
    """Consumption, framed by how the caller pays for it."""

    # 'oauth' for a subscription, 'api_key' for metered billing. Decides which
    # number leads: how much of the window has gone, or how much it cost.
    billing: str
    hours: int
    tokens: int
    cost: float | None = None
    session_window: UsageWindowOut
    week_window: UsageWindowOut
    models: list[UsageSliceOut] = Field(default_factory=list)
    projects: list[UsageProjectOut] = Field(default_factory=list)
    series: list[dict] = Field(default_factory=list)


class UsageLimitsIn(BaseModel):
    session_tokens: int | None = Field(default=None, gt=0, le=10_000_000_000)
    weekly_tokens: int | None = Field(default=None, gt=0, le=100_000_000_000)
    # Push once per window when usage crosses this share of the allowance.
    alert_percent: int | None = Field(default=None, ge=1, le=100)


class UsageLimitsOut(BaseModel):
    session_tokens: int | None = None
    weekly_tokens: int | None = None
    alert_percent: int | None = None


class ModelPriceIn(BaseModel):
    org_id: UUID | None = None
    model: str = Field(min_length=1, max_length=100)
    input_per_m: float = Field(ge=0, le=10_000)
    output_per_m: float = Field(ge=0, le=10_000)


class ModelPriceOut(BaseModel):
    model: str
    input_per_m: float
    output_per_m: float
    # Ships with Moonphase rather than set here, so the UI can say which
    # numbers are assumptions and which someone actually chose.
    builtin: bool = False

    model_config = ConfigDict(protected_namespaces=())


class SetupStateOut(BaseModel):
    """What the client needs to decide between a setup screen and a sign-in."""

    needs_setup: bool
    signup_open: bool = True
    # The domain this instance was told to serve on, so the settings screen can
    # show what is configured rather than an empty box. Not a secret: it is the
    # address whoever is asking already used to get here.
    public_url: str | None = None


class SetupIn(BaseModel):
    # The address people will use. Decides which hostname the proxy may get a
    # certificate for, so it is load-bearing rather than cosmetic.
    public_url: str | None = Field(default=None, max_length=255)
    signup_open: bool = False


class AuthMethodsOut(BaseModel):
    """How people may sign in. Never carries a secret."""

    # Enabled *and* working. A provider switched on without its credentials
    # would render a button that fails somewhere the person has never heard of.
    enabled: list[str] = Field(default_factory=list)
    password_enabled: bool = True
    magic_link_enabled: bool = False
    google_enabled: bool = False
    microsoft_enabled: bool = False
    smtp_host: str = ""
    smtp_port: int = 587
    smtp_user: str = ""
    smtp_sender: str = ""
    google_client_id: str = ""
    microsoft_client_id: str = ""
    microsoft_tenant: str = "common"
    # What to paste into Google's and Microsoft's consoles.
    redirect_uri: str = ""
    problems: list[str] = Field(default_factory=list)


class AuthMethodsIn(BaseModel):
    password_enabled: bool = True
    magic_link_enabled: bool = False
    smtp_host: str | None = None
    smtp_port: int | None = Field(default=587, ge=1, le=65535)
    smtp_user: str | None = None
    smtp_sender: str | None = None
    google_enabled: bool = False
    google_client_id: str | None = None
    microsoft_enabled: bool = False
    microsoft_client_id: str | None = None
    microsoft_tenant: str | None = "common"
    # Omitted rather than blanked to keep an existing one: a form cannot show a
    # secret back, so an empty field must not mean "erase it".
    google_client_secret: str | None = None
    microsoft_client_secret: str | None = None
    smtp_password: str | None = None

    @field_validator("microsoft_tenant")
    @classmethod
    def _clean_tenant(cls, v: str | None) -> str | None:
        if v is None:
            return None
        v = v.strip()
        if not v:
            return None
        # It becomes a path segment in the Azure authorization URL
        # (authconfig.render), not a host — so it cannot redirect anyone
        # anywhere else — but any of these characters means it was pasted as
        # a URL or a path rather than the bare value Microsoft expects
        # (`common`/`organizations`/`consumers`, a tenant ID, or a verified
        # domain), and would otherwise fail with a confusing error from
        # Microsoft's side instead of this one.
        if any(c in v for c in " /?#\\"):
            raise ValueError(
                "Tenant should be `common`, `organizations`, `consumers`, a "
                "tenant ID, or a verified domain — not a URL or a path."
            )
        return v


class HealthOut(BaseModel):
    status: str
    version: str
    database: str

class PersonOut(BaseModel):
    """An account on this instance, as an administrator sees it."""

    id: str
    email: str
    created_at: datetime | None = None
    last_sign_in_at: datetime | None = None
    # Administers the instance — distinct from owning an organization, which
    # every account does by default and which grants nothing over anyone else.
    is_admin: bool = False
    # Why a removal may be refused: deleting the account would take these with
    # it, and leave their containers running with nothing pointing at them.
    owned_projects: int = 0
    is_you: bool = False


class PersonInviteIn(BaseModel):
    email: str
    admin: bool = False


class PersonInviteOut(BaseModel):
    id: str
    email: str
    # Shown once, at creation. Nothing stores it: the row holds a hash, and
    # there is nowhere to look it up afterwards.
    password: str
    is_admin: bool = False


class InstanceSettingsOut(BaseModel):
    """What this instance is set to, for the people who administer it."""

    public_url: str | None = None
    signup_open: bool = True


class InstanceSettingsIn(BaseModel):
    public_url: str | None = None
    signup_open: bool = False


class UpdateStateOut(BaseModel):
    """Whether a newer Moonphase has been released than the one running."""

    running_version: str | None = None
    running_commit: str | None = None
    latest_version: str | None = None
    release_url: str | None = None
    release_notes: str | None = None
    published_at: str | None = None
    # Null when the question could not be answered — GitHub unreachable, no
    # releases yet, or a development build, none of which mean "up to date".
    update_available: bool | None = None
    detail: str | None = None
    # Whether an updater is running, which decides between a button and a
    # command to copy.
    can_apply: bool = False
    # What the updater is doing or last did: running, ok, failed.
    status: str | None = None
    status_detail: str | None = None
    command: str = ""


class DockerAccessIn(BaseModel):
    enabled: bool


class RenameIn(BaseModel):
    """A new display name, and nothing else.

    Deliberately not a general update: a project's slug, container and volumes
    are derived from its name when it is created and are load-bearing
    afterwards. Renaming changes what you call it, not what it is.
    """

    name: str


class LeftoverSessionOut(BaseModel):
    name: str
    bytes: int
    modified_at: datetime


class LeftoversOut(BaseModel):
    sessions: list[LeftoverSessionOut]
    total_bytes: int


class LeftoversCleanIn(BaseModel):
    """The directories the person was shown and agreed to delete.

    Re-checked on the server: only names that are still left over at the
    moment of deleting are removed, so a session started in between is safe.
    """

    names: list[str] = Field(max_length=1000)
    # Delete even the ones whose uncommitted work could not be saved, after the
    # person was told which and why.
    force: bool = False


class LeftoverKeptOut(BaseModel):
    name: str
    reason: str


class LeftoversCleanOut(BaseModel):
    removed: list[str]
    freed_bytes: int
    # Not deleted, because their uncommitted work could not be saved first.
    kept: list[LeftoverKeptOut] = Field(default_factory=list)
    # Deleted after their uncommitted work went into a hidden snapshot, which a
    # session of the same name gets back.
    saved: list[str] = Field(default_factory=list)


class UncommittedOut(BaseModel):
    """What closing a session would have to keep, for its confirmation."""

    files: int
    bytes: int
    # Above this, a closing session's work is too big for a hidden snapshot.
    limit_bytes: int
    too_big: bool
    # Git repositories of their own inside the checkout, counted in `files`. A
    # snapshot cannot keep what is in them, so closing asks before deleting.
    nested: list[str] = Field(default_factory=list)
    # The project's container is not running, so closing touches nothing on
    # disk and nothing was counted: the folder stays, as a leftover.
    stopped: bool = False


class LiveWindowOut(BaseModel):
    key: str
    label: str
    percent: float
    resets_at: datetime | None = None


class AccountUsageOut(BaseModel):
    """One account's limits as the provider reports them, like `/usage`."""

    account_id: UUID
    label: str | None
    auth_mode: HarnessAuthModeStr
    is_default: bool
    # ok, api_key (no plan limits to show), waiting (nothing written down
    # yet), or why the last attempt to read it failed: expired, unsupported,
    # rate_limited, unreachable, error.
    status: str
    detail: str | None = None
    windows: list[LiveWindowOut] = []
    # When the windows were true — when a session's status line wrote them,
    # or Anthropic answered. `stale`: the last good reading, shown because a
    # later attempt failed.
    fetched_at: datetime | None = None
    stale: bool = False
    # When it is worth asking again, after the provider said to slow down.
    retry_at: datetime | None = None
    # Where the reading came from: statusline, stored (the sign-in kept at
    # sign-in) or session (a token borrowed from a running session).
    source: str | None = None
