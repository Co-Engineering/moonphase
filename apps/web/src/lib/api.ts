import { currentHost } from './host'
import { accessToken } from './supabase'

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /**
     * Set when the server refused in a way the person can overrule, such as
     * closing a session whose uncommitted work cannot be kept. `info` carries
     * the rest of what it said, for the question that follows.
     */
    readonly code?: string,
    readonly info?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

/** The code of a refusal the person can overrule, if that is what `err` is. */
export function refusalCode(err: unknown): string | undefined {
  return err instanceof ApiError && err.status === 409 ? err.code : undefined
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = await accessToken()
  if (!token) throw new ApiError(401, 'Not signed in.')

  // FormData bodies (image uploads) set their own multipart boundary; a fixed
  // 'application/json' header would silently drop the boundary and break the
  // parse on the way in.
  const isForm = init.body instanceof FormData

  const response = await fetch(`${currentHost()}${path}`, {
    ...init,
    headers: {
      ...(isForm ? {} : { 'Content-Type': 'application/json' }),
      Authorization: `Bearer ${token}`,
      ...(init.headers ?? {}),
    },
  })

  if (response.status === 204) return undefined as T

  const text = await response.text()
  const body = text ? JSON.parse(text) : null

  if (!response.ok) {
    // FastAPI puts the message in `detail`, but validation errors make it an
    // array of objects — flatten so the UI always has a string to show.
    const detail = body?.detail
    // A refusal the person can overrule comes as an object with a code.
    if (detail && typeof detail === 'object' && typeof detail.message === 'string') {
      throw new ApiError(response.status, detail.message, detail.code, detail)
    }
    const message =
      typeof detail === 'string'
        ? detail
        : Array.isArray(detail)
          ? detail.map((d: { msg?: string }) => d.msg ?? JSON.stringify(d)).join('; ')
          : `Request failed with status ${response.status}`
    throw new ApiError(response.status, message)
  }

  return body as T
}

// --- types ------------------------------------------------------------------

export type SshAuthMode = 'password_bootstrap' | 'managed_key' | 'provided_key'
export type HarnessKind = 'claude_code' | 'opencode' | 'pydantic_ai' | 'antigravity'

/** What you grant someone. */
export type ShareRole = 'viewer' | 'collaborator'

/**
 * What you end up with. Decided by the database, not the client.
 *
 * `host` is the odd one: you own the machine a project runs on but not the
 * project, so you can see that it exists and reclaim it, and nothing else.
 */
export type Access = 'admin' | 'write' | 'read' | 'host'

export interface Share {
  id: string
  email: string
  role: ShareRole
  /** False until the invitee has signed up and the grant has been claimed. */
  accepted: boolean
  created_at: string
  is_you: boolean
}

export const canControl = (access: Access) => access === 'admin' || access === 'write'
export const canObserve = (access: Access) =>
  access === 'admin' || access === 'write' || access === 'read'

export interface Organization {
  id: string
  name: string
  slug: string
  is_personal: boolean
  role: string | null
  created_at: string
}

/** Whether a server's kernel lets containers create user namespaces. */
export interface UserNamespaces {
  /** Null on a kernel with no such restriction at all. */
  restricted: boolean | null
  lifted_by_moonphase: boolean
}

export interface Server {
  id: string
  org_id: string
  name: string
  host: string
  port: number
  ssh_user: string
  ssh_auth_mode: SshAuthMode
  status: 'pending' | 'bootstrapping' | 'online' | 'offline' | 'error'
  status_detail: string | null
  host_key_fingerprint: string | null
  docker_version: string | null
  sysbox_version: string | null
  sysbox_status_detail: string | null
  managed_public_key: string | null
  last_seen_at: string | null
  created_at: string
  project_count: number
  access: Access
  /** Reached through a share rather than your own organization. */
  shared: boolean
  share_count: number
}

export interface ServerProjectResourceUsage {
  project_id: string
  name: string
  workspace_bytes: number
  /** Written outside both volumes: /tmp, and whatever was installed into the container. */
  container_bytes?: number
  home_bytes: number
  cpu_percent: number | null
  mem_bytes: number | null
}

export interface ServerPendingCleanup {
  volume_name: string
  project_name: string | null
  reason: 'project_deleted' | 'cleanup_failed' | 'discovered'
  delete_after: string
}

export interface LeftoverSession {
  name: string
  bytes: number
  modified_at: string
}

export interface Leftovers {
  sessions: LeftoverSession[]
  total_bytes: number
}

export interface LeftoversCleaned {
  removed: string[]
  freed_bytes: number
  /** Not deleted, because their uncommitted work could not be saved first. */
  kept: { name: string; reason: string }[]
  /** Deleted after their uncommitted work went into a hidden snapshot. */
  saved: string[]
}

/** What a session's checkout holds that is not committed. */
export interface Uncommitted {
  files: number
  bytes: number
  /** Above this, closing cannot keep it in a hidden snapshot. */
  limit_bytes: number
  too_big: boolean
  /**
   * Git repositories of their own inside the checkout, counted in `files`. A
   * snapshot cannot keep what is in them, so closing asks before deleting.
   */
  nested?: string[]
  /** The project is stopped: closing touches nothing on disk, and nothing was counted. */
  stopped?: boolean
}

export interface ServerResources {
  /** Null until the background monitor has swept this server at least once. */
  disk_total_bytes: number | null
  disk_used_bytes: number | null
  sampled_at: string | null
  by_project: ServerProjectResourceUsage[]
  pending_cleanup: ServerPendingCleanup[]
}

export interface ServerBootstrap {
  server: Server
  /**
   * 'bootstrapping' is the answer to creating one: the work happens in the
   * background and the client watches the server's own status, because a key
   * install and a Docker install take longer than a request should be held
   * open for.
   */
  status: 'bootstrapping' | 'online' | 'error' | 'awaiting_key_install' | 'pending' | 'offline'
  detail: string | null
  public_key_to_install: string | null
}

export interface Project {
  id: string
  org_id: string
  server_id: string
  server_name: string | null
  name: string
  slug: string
  harness: HarnessKind
  environment: string
  repo_url: string | null
  container_name: string | null
  status: 'creating' | 'running' | 'stopped' | 'error'
  status_detail: string | null
  preview_port: number | null
  preview_url: string | null
  created_at: string
  activity: ActivityState
  activity_detail: string | null
  activity_at: string | null
  /** When the activity above was last confirmed. Null means never. */
  checked_at: string | null
  access: Access
  shared: boolean
  share_count: number
  /** Runs under Sysbox, so it can safely install and run its own Docker. */
  docker_access: boolean
  /** The owner's account their sessions here run on. Null: their default. */
  harness_credential_id: string | null
}

/** One of your Claude accounts. Never the credential itself. */
export interface HarnessAccount {
  id: string
  label: string | null
  auth_mode: 'oauth' | 'api_key'
  is_default: boolean
  created_at: string
  updated_at: string
}

/** One limit window, as the provider reports it — the same numbers as `/usage`. */
export interface LiveWindow {
  key: string
  label: string
  percent: number
  resets_at: string | null
}

export interface AccountUsage {
  account_id: string
  label: string | null
  auth_mode: 'oauth' | 'api_key'
  is_default: boolean
  status:
    | 'ok'
    | 'api_key'
    | 'waiting'
    | 'expired'
    | 'unsupported'
    | 'rate_limited'
    | 'unreachable'
    | 'error'
  detail: string | null
  windows: LiveWindow[]
  fetched_at: string | null
  /** The last good reading, shown because the current one failed. */
  stale: boolean
  /** After being told to slow down: when it will ask again. */
  retry_at: string | null
  /** Where the reading came from. */
  source: 'statusline' | 'stored' | 'session' | null
}

/** Where a sign-in goes: an account to replace, or a name for a new one. */
export type AccountTarget = { accountId: string } | { label: string }

const targetBody = (target?: AccountTarget) =>
  !target ? {} : 'accountId' in target ? { account_id: target.accountId } : { label: target.label }

export interface Session {
  id: string
  project_id: string
  tmux_session: string
  /**
   * What to call it. `tmux_session` names the actual tmux session and can
   * never safely change — it derives the worktree and branch — so this is
   * the editable label. Falls back to tmux_session until someone sets one.
   */
  display_name: string | null
  harness: HarnessKind
  state: string
  started_at: string | null
  last_attached_at: string | null
  transcript_path: string | null
  activity: ActivityState
  activity_detail: string | null
  activity_at: string | null
  /** When the activity above was last confirmed. Null means never. */
  checked_at: string | null
  /**
   * Who this session runs as. A session is one person's — their Claude
   * account, their git identity, their branch — so only its owner can type
   * into it. Everyone else in the project can watch.
   */
  user_id: string | null
  owner: string | null
  is_mine: boolean
  /** Present when listed across projects, so it can be named on its own. */
  project_name: string | null
  /** The git worktree this session works in, and the branch it is on. */
  workdir: string
  branch: string | null
  /** The account this session was told to run on. Null: the project's, then the default. */
  harness_credential_id: string | null
  /** Devices currently viewing this session, live from tmux. */
  attached_clients: number
  alive: boolean
  /**
   * Only on the response that created its worktree, and only when where it
   * started is worth saying: origin was unreachable, local commits won over
   * origin's, or the requested branch was not used. Never stored.
   */
  start_note?: string | null
}

export interface HarnessInfo {
  kind: string
  display_name: string
  supported_auth_modes: string[]
  available: boolean
  /** Signed in, so projects using it will actually work. */
  configured: boolean
  login_supported: boolean
}

export interface CreateServerInput {
  name: string
  host: string
  port: number
  ssh_user: string
  auth_mode: SshAuthMode
  password?: string
  private_key?: string
  passphrase?: string
  auto_install_docker: boolean
  auto_install_sysbox?: boolean
  org_id?: string
  expected_host_key_fingerprint?: string
}

export interface CreateProjectInput {
  server_id: string
  name: string
  harness: HarnessKind
  environment: string
  repo_url?: string | null
  docker_access?: boolean
}

export interface Environment {
  key: string
  display_name: string
  description: string
  base_image: string
  setup_script: string | null
  /** Ships with Moonphase; cannot be deleted, only shadowed. */
  builtin: boolean
  project_count: number
}

export interface EnvironmentInput {
  key: string
  display_name: string
  description?: string | null
  base_image: string
  setup_script?: string | null
}

export interface WorkspaceProfile {
  org_id: string
  claude_settings_json: string | null
  claude_md: string | null
  mcp_json: string | null
  skills: Record<string, string>
  env_vars: Record<string, string>
  git_user_name: string | null
  git_user_email: string | null
  /** Whether Moonphase answers agy's terms and folder-trust questions in new sessions. */
  antigravity_accept_terms?: boolean
  antigravity_trust_folders?: boolean
  /** agy’s own settings.json keys every session starts with. */
  antigravity_settings?: Record<string, unknown>
  /** Whether a Claude Code session cut off by a server restart is told to carry on. */
  continue_after_restart?: boolean
  harness_connected: boolean
  harness_auth_mode: string | null
  github_connected: boolean
  github_account: string | null
  github_scopes: string | null
}

export interface WorkspaceProfileInput {
  claude_settings_json?: string | null
  claude_md?: string | null
  mcp_json?: string | null
  skills?: Record<string, string>
  env_vars: Record<string, string>
  git_user_name?: string | null
  git_user_email?: string | null
}

/**
 * The layer beneath the workspace profile: same fields, scoped to one
 * project (applies to every session in it) or one session (that person only).
 * See `moonphase.harness.claude_code.ClaudeCode.compose_project_layers` on
 * the backend for how the Claude-specific fields combine, and
 * `runtime.load_session_profile` for env_vars, which combines the same way
 * (most specific scope wins a key) but applies regardless of harness.
 */
export interface ClaudeConfig {
  claude_settings_json: string | null
  claude_md: string | null
  mcp_json: string | null
  skills: Record<string, string>
  env_vars: Record<string, string>
}

export type ClaudeConfigInput = ClaudeConfig

export interface McpOAuthConnection {
  session_id: string
  /**
   * Which project's session the relay is actually running through. Connect
   * offered from a project's or the org's own Configure dialog auto-picks
   * one server-side, so this is not always known until the connection
   * starts — read it back from here for every poll and paste call.
   */
  project_id: string
  state: 'starting' | 'awaiting_paste' | 'verifying' | 'complete' | 'error'
  url: string | null
  detail: string | null
  pane: string | null
}

export interface McpOAuthConnectionInfo {
  id: string
  server_name: string
  created_at: string
  updated_at: string
}

export interface McpHealth {
  name: string
  ok: boolean
  detail: string
}

export interface HarnessLogin {
  session_id: string
  state: 'starting' | 'awaiting_code' | 'verifying' | 'complete' | 'error'
  url: string | null
  detail: string | null
  /** Live terminal output, shown while verifying and on failure. */
  pane: string | null
}

export interface GitHubRepo {
  full_name: string
  clone_url: string
  private: boolean
  description: string | null
  pushed_at: string | null
}

export interface GitHubDevice {
  session_id: string
  state: 'awaiting_authorization' | 'complete' | 'error'
  user_code: string | null
  verification_uri: string | null
  interval: number
  detail: string | null
  account: string | null
}

/**
 * How long a reported activity stays believable.
 *
 * The monitor sweeps every 20 seconds, so anything it confirmed within a
 * couple of sweeps is current. Past that it has not been able to look, and the
 * last thing it saw is a guess — showing it as fact is how a finished agent
 * goes on displaying a confident "working" overnight.
 */
export const ACTIVITY_STALE_AFTER_MS = 120_000

export function liveActivity(item: {
  activity: ActivityState
  checked_at?: string | null
}): ActivityState {
  if (!item.checked_at) return 'unknown'
  if (Date.now() - Date.parse(item.checked_at) > ACTIVITY_STALE_AFTER_MS) return 'unknown'
  return item.activity
}

export function checkedAgo(item: { checked_at?: string | null }): string {
  if (!item.checked_at) return 'never checked'
  const seconds = Math.round((Date.now() - Date.parse(item.checked_at)) / 1000)
  if (seconds < 90) return `checked ${seconds}s ago`
  const minutes = Math.round(seconds / 60)
  if (minutes < 90) return `last checked ${minutes} min ago`
  return `last checked ${Math.round(minutes / 60)}h ago`
}

/** How long since the session's state last actually changed — "since when",
 *  not "is that still true" (which is what `checkedAgo` answers). This is
 *  what belongs next to a session in a list: an always-idle session's
 *  `checked_at` ticks up every poll and says nothing, while `activity_at`
 *  says how recently it was really used. */
export function activityAgo(item: { activity_at?: string | null }): string {
  if (!item.activity_at) return 'no activity yet'
  const seconds = Math.round((Date.now() - Date.parse(item.activity_at)) / 1000)
  if (seconds < 90) return `${seconds}s ago`
  const minutes = Math.round(seconds / 60)
  if (minutes < 90) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  if (hours < 36) return `${hours}h ago`
  return `${Math.round(hours / 24)}d ago`
}

export type ActivityState =
  | 'unknown'
  | 'working'
  | 'awaiting_input'
  | 'idle'
  | 'stopped'

export interface PushStatus {
  configured: boolean
  public_key: string | null
  /** Whether the device that asked is subscribed. Never "any of yours". */
  subscribed: boolean
}

export interface PushSubscriptionInput {
  endpoint: string
  p256dh: string
  auth: string
  user_agent?: string
}

export interface DiffLine {
  /** ' ' context, '+' added, '-' removed, '@' hunk header. */
  sign: string
  text: string
}

export interface FeedEvent {
  id: string
  /**
   * `system` is a note from the harness itself (a background task finished,
   * an interruption), `command` a command typed at the harness's own prompt
   * (`/compact`, `! git status`), and `compaction` where the harness
   * summarised the conversation to make room. None of them is a request.
   */
  kind: 'user' | 'assistant' | 'thinking' | 'tool' | 'result' | 'system' | 'command' | 'compaction'
  text: string
  at: string | null
  tool: string | null
  ok: boolean | null
  /** Subagent traffic, dimmed rather than hidden. */
  sidechain: boolean
  /** Present on Edit and Write, so a change can be judged on a phone. */
  diff: DiffLine[] | null
  added: number
  removed: number
  truncated: boolean
  /** A screenshot the tool returned — a browser MCP server, most often. */
  image_media_type: string | null
  image_data: string | null
  /** A TodoWrite call's own checklist, so the feed can pin the current plan. */
  todos: TodoItem[] | null
  /** The plan an ExitPlanMode call asks to have approved, as markdown.
   *  Absent from older servers. */
  plan?: string | null
  /** An AskUserQuestion call's questions; on its result, the same questions
   *  with `answer` filled in. Absent from older servers. */
  questions?: FeedQuestion[] | null
}

export interface FeedQuestion {
  question: string
  /** The short tag the harness shows above the question. */
  header: string
  multi_select: boolean
  options: { label: string; description: string }[]
  /** Only on a result's copy: what was picked, or typed instead. */
  answer: string | null
}

export interface TodoItem {
  content: string
  status: 'pending' | 'in_progress' | 'completed'
}

export interface Prompt {
  question: string
  options: { key: string; label: string }[]
  /**
   * Picked with the arrow keys (folder trust, a terms screen), so there is
   * nothing to tap, and the server refuses anything typed at it: its Enter
   * would choose whatever is highlighted. Absent from older servers.
   */
  terminal_only?: boolean
  /**
   * What the screen says above a list picked by highlight — the warnings
   * that go with Claude Code's folder trust question, say. Absent otherwise.
   */
  context?: string | null
}

export interface FeedPage {
  events: FeedEvent[]
  cursor: string
  available: boolean
  activity: ActivityState
  prompt: Prompt | null
  /**
   * Whether the session's harness has a key that stops it mid-turn, so the
   * feed may offer Stop at all. Absent from older servers, which have no
   * route to stop with.
   */
  can_interrupt?: boolean
}

export interface FeedUpload {
  /** Where the image landed inside the session — fold it into the next message. */
  path: string
}

export interface FeedInterrupt {
  /**
   * Whether the terminal went still after the Escape: the sign the agent
   * stopped, long before its activity stops saying "working".
   */
  stopped: boolean
}

export interface SessionUpload {
  /** Name the file landed under in the session's working directory — typed
   *  by hand, this is what you'd `cat`. Renamed from what was sent if that
   *  name was already taken (see `sessions.unique_filename`). */
  path: string
}

export interface PreviewService {
  port: number
  /** 'page' serves HTML and is what "open the app" means; 'api' answers JSON. */
  kind: 'page' | 'api' | 'unknown'
  /** The page's <title> — a better label than a port number. */
  title: string | null
  process: string | null
}

export interface Preview {
  proxy_host: string
  /** Ordered by what you most likely meant to open. */
  services: PreviewService[]
  container: string
}

export interface DetectedPort {
  port: number
  bind: string
  process: string | null
  loopback_only: boolean
  shared: boolean
  url: string | null
}

// --- endpoints --------------------------------------------------------------

export const api = {
  organizations: () => request<Organization[]>('/api/organizations'),
  harnesses: () => request<HarnessInfo[]>('/api/harnesses'),
  environments: () => request<Environment[]>('/api/environments'),
  saveEnvironment: (input: EnvironmentInput) =>
    request<Environment>('/api/environments', {
      method: 'PUT',
      body: JSON.stringify(input),
    }),
  deleteEnvironment: (key: string) =>
    request<void>(`/api/environments/${key}`, { method: 'DELETE' }),

  servers: () => request<Server[]>('/api/servers'),
  server: (id: string) => request<Server>(`/api/servers/${id}`),
  createServer: (input: CreateServerInput) =>
    request<ServerBootstrap>('/api/servers', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  bootstrapServer: (id: string) =>
    request<ServerBootstrap>(`/api/servers/${id}/bootstrap`, { method: 'POST' }),
  // Kept distinct from bootstrapServer so the plain "Re-bootstrap" action
  // never triggers a Sysbox install nobody asked for.
  installSysbox: (id: string) =>
    request<ServerBootstrap>(`/api/servers/${id}/bootstrap?install_sysbox=true`, {
      method: 'POST',
    }),
  testServer: (id: string) => request<Server>(`/api/servers/${id}/test`, { method: 'POST' }),
  userNamespaces: (id: string) =>
    request<UserNamespaces>(`/api/servers/${id}/user-namespaces`),
  setUserNamespaces: (id: string, allow: boolean) =>
    request<UserNamespaces>(`/api/servers/${id}/user-namespaces`, {
      method: 'PUT',
      body: JSON.stringify({ allow }),
    }),
  setDockerAccess: (projectId: string, enabled: boolean) =>
    request<Project>(`/api/projects/${projectId}/docker-access`, {
      method: 'PUT',
      body: JSON.stringify({ enabled }),
    }),
  rebootServer: (id: string) =>
    request<{ detail: string }>(`/api/servers/${id}/reboot`, { method: 'POST' }),
  serverResources: (id: string) =>
    request<ServerResources>(`/api/servers/${id}/resources`),
  /** The display name only — see the endpoint for why nothing else. */
  renameServer: (id: string, name: string) =>
    request<Server>(`/api/servers/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ name }),
    }),
  deleteServer: (id: string) =>
    request<void>(`/api/servers/${id}`, { method: 'DELETE' }),

  projects: (serverId?: string) =>
    request<Project[]>(`/api/projects${serverId ? `?server_id=${serverId}` : ''}`),
  project: (id: string) => request<Project>(`/api/projects/${id}`),
  createProject: (input: CreateProjectInput) =>
    request<Project>('/api/projects', { method: 'POST', body: JSON.stringify(input) }),
  startProject: (id: string) =>
    request<Project>(`/api/projects/${id}/start`, { method: 'POST' }),
  stopProject: (id: string) =>
    request<Project>(`/api/projects/${id}/stop`, { method: 'POST' }),
  renameProject: (id: string, name: string) =>
    request<Project>(`/api/projects/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ name }),
    }),
  deleteProject: (id: string, deleteVolumes = false) =>
    request<void>(`/api/projects/${id}?delete_volumes=${deleteVolumes}`, {
      method: 'DELETE',
    }),

  /**
   * Sessions in one project. `live` costs an SSH round trip for the attached
   * device count, so it is off unless you are actually looking at a session.
   */
  sessions: (projectId: string, live = false) =>
    request<Session[]>(`/api/projects/${projectId}/sessions${live ? '?live=true' : ''}`),
  /** Every session the caller can see, in one query. For the sidebar. */
  allSessions: () => request<Session[]>('/api/sessions'),
  /**
   * `resume` asks the harness to reopen its previous conversation instead of
   * starting a new one — what makes a session survive its container being
   * restarted under it, rather than coming back to an empty prompt.
   */
  startSession: (projectId: string, restart = false, session?: string, resume = false) =>
    request<Session>(`/api/projects/${projectId}/sessions/start`, {
      method: 'POST',
      body: JSON.stringify({ restart, session: session ?? null, resume }),
    }),
  /**
   * Omit the name and it is derived from you, which is the useful default.
   * Omit the branch and the worktree starts from the branch `/workspace` is on,
   * refreshed from origin first.
   * Omit the harness and it defaults to the project's harness.
   */
  createSession: (
    projectId: string,
    name?: string,
    branch?: string,
    accountId?: string,
    harness?: HarnessKind,
  ) =>
    request<Session>(`/api/projects/${projectId}/sessions`, {
      method: 'POST',
      body: JSON.stringify({
        name: name ?? null,
        branch: branch ?? null,
        account_id: accountId ?? null,
        harness: harness ?? null,
      }),
    }),
  /** Branches worth offering as a new session's starting point. */
  branches: (projectId: string) => request<string[]>(`/api/projects/${projectId}/branches`),
  /** Directories of sessions that no longer exist. Scans the disk, so slow. */
  leftovers: (projectId: string) =>
    request<Leftovers>(`/api/projects/${projectId}/leftovers`),
  /**
   * Folders whose uncommitted work cannot be saved first are kept, and listed
   * with why, unless `force`.
   */
  cleanLeftovers: (projectId: string, names: string[], force = false) =>
    request<LeftoversCleaned>(`/api/projects/${projectId}/leftovers/clean`, {
      method: 'POST',
      body: JSON.stringify({ names, force }),
    }),
  /**
   * Refused with a 409 carrying a `code` when its uncommitted work cannot be
   * kept; `force` closes it anyway, once the person has been told.
   */
  deleteSession: (projectId: string, name: string, force = false) =>
    request<void>(
      `/api/projects/${projectId}/sessions/${encodeURIComponent(name)}${force ? '?force=true' : ''}`,
      { method: 'DELETE' },
    ),
  /** What closing it would keep in a hidden snapshot, for the confirmation. */
  sessionUncommitted: (projectId: string, name: string) =>
    request<Uncommitted>(
      `/api/projects/${projectId}/sessions/${encodeURIComponent(name)}/uncommitted`,
    ),
  /** The display name only — tmux_session, its worktree and its branch stay put. */
  renameSession: (projectId: string, name: string, displayName: string) =>
    request<Session>(
      `/api/projects/${projectId}/sessions/${encodeURIComponent(name)}/rename`,
      { method: 'PATCH', body: JSON.stringify({ name: displayName }) },
    ),
  /** A new session in the same project: same conversation, same changes so far. */
  duplicateSession: (projectId: string, name: string) =>
    request<Session>(
      `/api/projects/${projectId}/sessions/${encodeURIComponent(name)}/duplicate`,
      { method: 'POST' },
    ),
  detachClients: (projectId: string, name: string) =>
    request<{ detached: number }>(
      `/api/projects/${projectId}/sessions/${encodeURIComponent(name)}/detach-clients`,
      { method: 'POST' },
    ),
  sendKeys: (projectId: string, keys: string, enter = true, session?: string) =>
    request<void>(
      `/api/projects/${projectId}/sessions/keys${
        session ? `?session=${encodeURIComponent(session)}` : ''
      }`,
      { method: 'POST', body: JSON.stringify({ keys, enter }) },
    ),

  // --- Claude config, scoped to a project or a session -----------------------
  /** Applies to every session in this project. */
  projectConfig: (projectId: string) =>
    request<ClaudeConfig>(`/api/projects/${projectId}/config`),
  saveProjectConfig: (projectId: string, input: ClaudeConfigInput) =>
    request<ClaudeConfig>(`/api/projects/${projectId}/config`, {
      method: 'PUT',
      body: JSON.stringify(input),
    }),
  /** One person's own session. Only its owner (or a project admin) can see it. */
  sessionConfig: (projectId: string, session: string) =>
    request<ClaudeConfig>(
      `/api/projects/${projectId}/sessions/${encodeURIComponent(session)}/config`,
    ),
  saveSessionConfig: (projectId: string, session: string, input: ClaudeConfigInput) =>
    request<ClaudeConfig>(
      `/api/projects/${projectId}/sessions/${encodeURIComponent(session)}/config`,
      { method: 'PUT', body: JSON.stringify(input) },
    ),

  // --- MCP server OAuth, relayed through a running session -------------------
  /**
   * Claude Code's own OAuth for an MCP server redirects to
   * `http://localhost:PORT/callback`, which is meaningless from a container
   * on a remote server. `--no-browser` mode also accepts the resulting
   * redirect URL typed back at a prompt, so this relays exactly that: open
   * the link yourself, then paste back wherever your browser lands.
   */
  startMcpOAuth: (projectId: string, session: string, serverName: string) =>
    request<McpOAuthConnection>(
      `/api/projects/${projectId}/sessions/${encodeURIComponent(session)}/mcp-oauth/start`,
      { method: 'POST', body: JSON.stringify({ server_name: serverName }) },
    ),
  /**
   * Same, offered from a project's own Configure dialog rather than one
   * session's — there is a server to authenticate but no specific session in
   * hand, so the backend picks any one of the caller's own running sessions
   * in this project to carry the relay.
   */
  startMcpOAuthForProject: (projectId: string, serverName: string) =>
    request<McpOAuthConnection>(`/api/projects/${projectId}/mcp-oauth/start`, {
      method: 'POST',
      body: JSON.stringify({ server_name: serverName }),
    }),
  /** Same again, offered from Settings — no project in hand at all, so this
   * picks any one of the caller's own running sessions anywhere. */
  startMcpOAuthForOrg: (serverName: string) =>
    request<McpOAuthConnection>('/api/profile/mcp-oauth/start', {
      method: 'POST',
      body: JSON.stringify({ server_name: serverName }),
    }),
  pollMcpOAuth: (projectId: string, sessionId: string) =>
    request<McpOAuthConnection>(`/api/projects/${projectId}/mcp-oauth/${sessionId}`),
  pasteMcpOAuth: (projectId: string, sessionId: string, redirectUrl: string) =>
    request<McpOAuthConnection>(
      `/api/projects/${projectId}/mcp-oauth/${sessionId}/paste`,
      { method: 'POST', body: JSON.stringify({ redirect_url: redirectUrl }) },
    ),
  /** Every MCP server the org has connected via OAuth. */
  mcpOAuthConnections: () => request<McpOAuthConnectionInfo[]>('/api/profile/mcp-oauth'),
  disconnectMcpOAuth: (serverName: string) =>
    request<void>(`/api/profile/mcp-oauth/${encodeURIComponent(serverName)}`, {
      method: 'DELETE',
    }),
  /**
   * A real per-server connectivity check — `claude mcp list` run inside a
   * live container, not an inference from config or a stored credential.
   * Claude Code only; needs a running session to check inside, so these
   * mirror the mcp-oauth start endpoints' three scopes exactly.
   */
  checkMcpHealth: (projectId: string, session: string) =>
    request<McpHealth[]>(
      `/api/projects/${projectId}/sessions/${encodeURIComponent(session)}/mcp/check`,
      { method: 'POST' },
    ),
  checkMcpHealthForProject: (projectId: string) =>
    request<McpHealth[]>(`/api/projects/${projectId}/mcp/check`, { method: 'POST' }),
  checkMcpHealthForOrg: () =>
    request<McpHealth[]>('/api/profile/mcp/check', { method: 'POST' }),

  // --- global profile -------------------------------------------------------
  profile: () => request<WorkspaceProfile>('/api/profile'),
  saveProfile: (input: WorkspaceProfileInput) =>
    request<WorkspaceProfile>('/api/profile', {
      method: 'PUT',
      body: JSON.stringify(input),
    }),
  setAntigravitySettings: (settings: Record<string, unknown> | null) =>
    request<WorkspaceProfile>('/api/profile/antigravity-settings', {
      method: 'PUT',
      body: JSON.stringify({ settings }),
    }),
  setAntigravityFirstRun: (input: { accept_terms: boolean; trust_folders: boolean }) =>
    request<WorkspaceProfile>('/api/profile/antigravity-first-run', {
      method: 'PUT',
      body: JSON.stringify(input),
    }),
  setContinueAfterRestart: (enabled: boolean) =>
    request<WorkspaceProfile>('/api/profile/continue-after-restart', {
      method: 'PUT',
      body: JSON.stringify({ enabled }),
    }),

  startHarnessLogin: (target?: AccountTarget, harness: HarnessKind = 'claude_code') =>
    request<HarnessLogin>('/api/profile/harness/login/start', {
      method: 'POST',
      body: JSON.stringify({ harness, ...targetBody(target) }),
    }),
  pollHarnessLogin: (sessionId: string) =>
    request<HarnessLogin>(`/api/profile/harness/login/${sessionId}`),
  submitHarnessCode: (sessionId: string, code: string) =>
    request<HarnessLogin>('/api/profile/harness/login/code', {
      method: 'POST',
      body: JSON.stringify({ session_id: sessionId, code }),
    }),
  setHarnessApiKey: (
    apiKey: string,
    target?: AccountTarget,
    harness: HarnessKind = 'claude_code',
  ) =>
    request<WorkspaceProfile>('/api/profile/harness/api-key', {
      method: 'POST',
      body: JSON.stringify({ api_key: apiKey, harness, ...targetBody(target) }),
    }),
  accountUsage: () => request<AccountUsage[]>('/api/usage/accounts'),
  harnessAccounts: (harness: HarnessKind = 'claude_code') =>
    request<HarnessAccount[]>(`/api/profile/harness/accounts?harness=${harness}`),
  updateHarnessAccount: (id: string, change: { label?: string; is_default?: boolean }) =>
    request<HarnessAccount[]>(`/api/profile/harness/accounts/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(change),
    }),
  deleteHarnessAccount: (id: string) =>
    request<HarnessAccount[]>(`/api/profile/harness/accounts/${id}`, { method: 'DELETE' }),
  /** Restarts the session on the other account and resumes its conversation. */
  switchSessionAccount: (projectId: string, session: string, accountId: string | null) =>
    request<Session>(
      `/api/projects/${projectId}/sessions/${encodeURIComponent(session)}/account`,
      { method: 'PUT', body: JSON.stringify({ account_id: accountId }) },
    ),
  setProjectAccount: (projectId: string, accountId: string | null) =>
    request<Project>(`/api/projects/${projectId}/account`, {
      method: 'PUT',
      body: JSON.stringify({ account_id: accountId }),
    }),

  githubAvailable: () => request<{ device_flow: boolean }>('/api/profile/github/available'),
  startGitHubDevice: () =>
    request<GitHubDevice>('/api/profile/github/device/start', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  pollGitHubDevice: (sessionId: string) =>
    request<GitHubDevice>(`/api/profile/github/device/${sessionId}`),
  setGitHubToken: (token: string) =>
    request<WorkspaceProfile>('/api/profile/github/token', {
      method: 'POST',
      body: JSON.stringify({ token }),
    }),
  disconnectGitHub: () =>
    request<WorkspaceProfile>('/api/profile/github', { method: 'DELETE' }),
  githubRepos: () => request<GitHubRepo[]>('/api/profile/github/repos'),

  // --- notifications --------------------------------------------------------
  /** Push is per device, so the device names itself by its own endpoint (null
   *  when the browser holds no subscription). In the body, not the URL. */
  pushStatus: (endpoint: string | null) =>
    request<PushStatus>('/api/notifications/status', {
      method: 'POST',
      body: JSON.stringify({ endpoint }),
    }),
  subscribePush: (input: PushSubscriptionInput) =>
    request<PushStatus>('/api/notifications/subscribe', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  unsubscribePush: (input: PushSubscriptionInput) =>
    request<void>('/api/notifications/unsubscribe', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  testPush: () =>
    request<{ delivered: number; subscriptions: number; errors: string[] }>(
      '/api/notifications/test',
      { method: 'POST' },
    ),

  // --- phone feed -----------------------------------------------------------
  feed: (projectId: string, session?: string, cursor?: string) => {
    const params = new URLSearchParams()
    if (session) params.set('session', session)
    if (cursor) params.set('cursor', cursor)
    const query = params.toString()
    return request<FeedPage>(`/api/projects/${projectId}/feed${query ? `?${query}` : ''}`)
  },
  /** `label`, with a tapped option, lets the server refuse if that number means something else on screen by now. */
  answerFeed: (projectId: string, key: string, session?: string, label?: string) =>
    request<void>(
      `/api/projects/${projectId}/feed/answer${session ? `?session=${encodeURIComponent(session)}` : ''}`,
      { method: 'POST', body: JSON.stringify(label === undefined ? { key } : { key, label }) },
    ),
  /**
   * Stops the agent mid-turn, as Esc in the terminal would. Refused (409)
   * while a question is showing or the agent is not working, and (429) while
   * another Stop is on its way or within a few seconds of the last.
   */
  interruptFeed: (projectId: string, session?: string) =>
    request<FeedInterrupt>(
      `/api/projects/${projectId}/feed/interrupt${session ? `?session=${encodeURIComponent(session)}` : ''}`,
      { method: 'POST' },
    ),
  /** Drops an image into the session so a message can point at it by path. */
  uploadFeedImage: (projectId: string, file: File, session?: string) => {
    const form = new FormData()
    form.append('file', file)
    return request<FeedUpload>(
      `/api/projects/${projectId}/feed/upload${session ? `?session=${encodeURIComponent(session)}` : ''}`,
      { method: 'POST', body: form },
    )
  },

  // --- sharing --------------------------------------------------------------
  shares: (kind: 'servers' | 'projects', id: string) =>
    request<Share[]>(`/api/${kind}/${id}/shares`),
  addShare: (kind: 'servers' | 'projects', id: string, email: string, role: ShareRole) =>
    request<Share>(`/api/${kind}/${id}/shares`, {
      method: 'POST',
      body: JSON.stringify({ email, role }),
    }),
  setShareRole: (
    kind: 'servers' | 'projects',
    id: string,
    shareId: string,
    role: ShareRole,
  ) =>
    request<Share>(`/api/${kind}/${id}/shares/${shareId}`, {
      method: 'PATCH',
      body: JSON.stringify({ role }),
    }),
  removeShare: (kind: 'servers' | 'projects', id: string, shareId: string) =>
    request<void>(`/api/${kind}/${id}/shares/${shareId}`, { method: 'DELETE' }),

  // --- previews -------------------------------------------------------------
  openPreview: (projectId: string) =>
    request<Preview>(`/api/projects/${projectId}/preview`, { method: 'POST' }),
  closePreview: (projectId: string) =>
    request<void>(`/api/projects/${projectId}/preview`, { method: 'DELETE' }),
  ports: (projectId: string) => request<DetectedPort[]>(`/api/projects/${projectId}/ports`),
  sharePort: (projectId: string, port: number) =>
    request<DetectedPort>(`/api/projects/${projectId}/ports/${port}/share`, {
      method: 'POST',
    }),
  unsharePort: (projectId: string, port: number) =>
    request<void>(`/api/projects/${projectId}/ports/${port}/share`, { method: 'DELETE' }),
}

/** Live feed socket. Falls back to `api.feed` polling if this cannot open. */
export async function feedUrl(projectId: string, session?: string) {
  // A ticket rather than the access token, for the same reason the terminal
  // uses one: a query parameter lands in every proxy's access log, and this
  // socket opens on every project you look at — so it was the token that
  // leaked most often, not the terminal's. See tickets.py.
  const { ticket } = await request<{ ticket: string }>(
    `/api/projects/${projectId}/sessions/ticket`,
    { method: 'POST' },
  )
  const base = currentHost().replace(/^http/, 'ws')
  const params = new URLSearchParams({ ticket })
  if (session) params.set('session', session)
  return `${base}/ws/projects/${projectId}/feed?${params}`
}

export async function terminalUrl(
  projectId: string,
  cols: number,
  rows: number,
  session?: string,
) {
  // A short-lived, single-use ticket rather than the real access token:
  // query parameters land in proxy/load-balancer access logs, and a ticket
  // minted just for this connection is worthless there. See tickets.py.
  const { ticket } = await request<{ ticket: string }>(
    `/api/projects/${projectId}/sessions/ticket`,
    { method: 'POST' },
  )
  const base = currentHost().replace(/^http/, 'ws')
  const params = new URLSearchParams({
    ticket,
    cols: String(cols),
    rows: String(rows),
    ...(session ? { session } : {}),
  })
  return `${base}/ws/projects/${projectId}/terminal?${params}`
}

/** Drops a file into the session's working directory, for the agent (and
 *  anyone reviewing Changes) to find sitting there like any other file. */
export function uploadSessionFile(projectId: string, file: File, session?: string) {
  const form = new FormData()
  form.append('file', file)
  return request<SessionUpload>(
    `/api/projects/${projectId}/sessions/upload${session ? `?session=${encodeURIComponent(session)}` : ''}`,
    { method: 'POST', body: form },
  )
}


export interface UsageSlice {
  model: string
  tokens: number
  input_tokens: number
  output_tokens: number
  cache_read_tokens: number
  cache_write_tokens: number
  thinking_tokens: number
  /** Null when no rate is known for this model — not the same as free. */
  cost: number | null
  priced: boolean
}

export interface UsageProject {
  project_id: string | null
  project_name: string
  tokens: number
  cost: number | null
}

export interface UsageWindow {
  label: string
  hours: number
  /** Null when nothing has opened a window: no work, no clock running. */
  started_at: string | null
  resets_at: string | null
  tokens: number
  cost: number | null
  /** What the plan allows, if the user has said. Null means no bar is drawn. */
  limit_tokens: number | null
  percent: number | null
}

export interface Usage {
  /** 'oauth' for a subscription, 'api_key' for metered billing. */
  billing: 'oauth' | 'api_key' | 'unknown'
  hours: number
  tokens: number
  cost: number | null
  session_window: UsageWindow
  week_window: UsageWindow
  models: UsageSlice[]
  projects: UsageProject[]
  series: { at: string; tokens: number }[]
}

export interface UsageLimits {
  session_tokens: number | null
  weekly_tokens: number | null
  /** Push once per window when usage crosses this share of the allowance. */
  alert_percent?: number | null
}

export async function usageLimits() {
  return request<UsageLimits>('/api/usage/limits')
}

export async function setUsageLimits(input: UsageLimits) {
  return request<UsageLimits>('/api/usage/limits', {
    method: 'PUT',
    body: JSON.stringify(input),
  })
}

export interface ModelPrice {
  model: string
  input_per_m: number
  output_per_m: number
  /** Ships with Moonphase rather than set here. */
  builtin: boolean
}

export async function usage(hours = 24 * 7) {
  return request<Usage>(`/api/usage?hours=${hours}`)
}

export async function modelPrices() {
  return request<ModelPrice[]>('/api/usage/prices')
}

export async function setModelPrice(input: {
  model: string
  input_per_m: number
  output_per_m: number
}) {
  return request<ModelPrice>('/api/usage/prices', {
    method: 'PUT',
    body: JSON.stringify(input),
  })
}

export async function clearModelPrice(model: string) {
  return request<void>(`/api/usage/prices/${encodeURIComponent(model)}`, {
    method: 'DELETE',
  })
}

// --- attention, changes, search ---------------------------------------------

export interface PromptOption {
  key: string
  label: string
}

export interface Waiting {
  project_id: string
  project_name: string
  session: string
  activity_at: string | null
  question: string
  /** Null when the pane could not be parsed into buttons. */
  prompt: {
    question: string
    options: PromptOption[]
    terminal_only?: boolean
    context?: string | null
  } | null
  tail: string
}

export async function attention() {
  return request<Waiting[]>('/api/attention')
}

export async function answerSession(
  projectId: string,
  session: string,
  key: string,
  label?: string,
) {
  return request<void>(
    `/api/projects/${projectId}/sessions/${encodeURIComponent(session)}/answer`,
    { method: 'POST', body: JSON.stringify(label === undefined ? { key } : { key, label }) },
  )
}

export interface ChangedFile {
  path: string
  added: number
  removed: number
  // 'untracked' (a file git has never seen), 'renamed', 'binary' or 'modified'.
  status: string
  // What a renamed file used to be called.
  previous_path: string | null
}

export interface Changes {
  branch: string
  base: string
  added: number
  removed: number
  files: ChangedFile[]
  patch: string
  truncated: boolean
  // The new files were too many or too large to read every time, so they are
  // listed without their lines.
  untracked_capped: boolean
  detail: string | null
  // Send `version` back as `since` and an unchanged worktree answers with
  // `unchanged` and nothing else, rather than the whole patch again.
  version: string
  unchanged: boolean
}

export async function changes(projectId: string, session: string, since?: string) {
  const query = since ? `?since=${encodeURIComponent(since)}` : ''
  return request<Changes>(
    `/api/projects/${projectId}/sessions/${encodeURIComponent(session)}/changes${query}`,
  )
}

export interface SearchHit {
  project_id: string
  project_name: string
  session: string
  at: string
  role: string
  text: string
}

export interface SearchResult {
  query: string
  hits: SearchHit[]
  /** True when a machine did not answer in time, so the list is incomplete. */
  partial: boolean
}

export async function searchTranscripts(q: string) {
  return request<SearchResult>(`/api/search?q=${encodeURIComponent(q)}`)
}

// --- save points and summaries ----------------------------------------------

export interface Checkpoint {
  id: string
  at: string
  label: string
  /** True when the files on disk still match this point. */
  current: boolean
  /** Made on the way to somewhere else, not chosen by a person. */
  automatic: boolean
}

export interface Checkpoints {
  points: Checkpoint[]
  unsaved: number
  detail: string | null
}

export async function checkpoints(projectId: string, session: string) {
  return request<Checkpoints>(
    `/api/projects/${projectId}/sessions/${encodeURIComponent(session)}/checkpoints`,
  )
}

export async function saveCheckpoint(projectId: string, session: string, label?: string) {
  return request<Checkpoints>(
    `/api/projects/${projectId}/sessions/${encodeURIComponent(session)}/checkpoints`,
    { method: 'POST', body: JSON.stringify({ label: label ?? null }) },
  )
}

/**
 * Refused with a 409 coded `agent_working` while the agent is working; `force`
 * goes back anyway.
 */
export async function restoreCheckpoint(
  projectId: string,
  session: string,
  checkpoint: string,
  force = false,
) {
  return request<Checkpoints>(
    `/api/projects/${projectId}/sessions/${encodeURIComponent(session)}/checkpoints/${checkpoint}/restore${force ? '?force=true' : ''}`,
    { method: 'POST' },
  )
}

export interface Digest {
  created: string[]
  edited: string[]
  commands: number
  installs: number
  tests: number
  searches: number
  last_said: string
  detail: string | null
}

export async function sessionSummary(projectId: string, session: string) {
  return request<Digest>(
    `/api/projects/${projectId}/sessions/${encodeURIComponent(session)}/summary`,
  )
}

// --- first run ---------------------------------------------------------------

export interface SetupState {
  needs_setup: boolean
  signup_open: boolean
}

/** Unauthenticated: the client must know whether to show setup or sign-in. */
export async function setupState() {
  const response = await fetch(`${currentHost()}/api/setup`)
  if (!response.ok) throw new ApiError(response.status, 'Could not reach this host.')
  return (await response.json()) as SetupState
}

export async function completeSetup(input: {
  public_url: string | null
  signup_open: boolean
}) {
  return request<SetupState>('/api/setup', {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export interface AuthMethods {
  /** Enabled *and* working — what the sign-in screen should offer. */
  enabled: string[]
  password_enabled: boolean
  magic_link_enabled: boolean
  google_enabled: boolean
  microsoft_enabled: boolean
  smtp_host: string
  smtp_port: number
  smtp_user: string
  smtp_sender: string
  google_client_id: string
  microsoft_client_id: string
  microsoft_tenant: string
  /** What to paste into Google's and Microsoft's consoles. */
  redirect_uri: string
  problems: string[]
}

/**
 * Whether this instance is taking new accounts.
 *
 * Unauthenticated, because the only page that needs it is the one nobody has
 * signed in to yet. An instance too old to answer is treated as open, which is
 * what it was.
 */
export async function signupOpen(): Promise<boolean> {
  const response = await fetch(`${currentHost()}/api/config`)
  if (!response.ok) return true
  const config = (await response.json()) as { signup_open?: boolean }
  return config.signup_open !== false
}

/** Unauthenticated: the sign-in screen must know which buttons to draw. */
export async function authMethods() {
  const response = await fetch(`${currentHost()}/api/setup/methods`)
  if (!response.ok) throw new ApiError(response.status, 'Could not reach this host.')
  return (await response.json()) as AuthMethods
}

export async function saveAuthMethods(input: Partial<AuthMethods> & {
  google_client_secret?: string | null
  microsoft_client_secret?: string | null
  smtp_password?: string | null
}) {
  return request<AuthMethods>('/api/setup/methods', {
    method: 'PUT',
    body: JSON.stringify(input),
  })
}

// --- the instance, for whoever administers it -------------------------------

export interface Person {
  id: string
  email: string
  created_at: string | null
  last_sign_in_at: string | null
  /** Administers the instance — not the same as owning an organization. */
  is_admin: boolean
  /** Why a removal may be refused: these would go with the account. */
  owned_projects: number
  is_you: boolean
}

export interface InstanceSettings {
  public_url: string | null
  signup_open: boolean
}

export interface UpdateState {
  running_version: string | null
  running_commit: string | null
  latest_version: string | null
  release_url: string | null
  release_notes: string | null
  published_at: string | null
  /** Null means the question could not be answered — not "up to date". */
  update_available: boolean | null
  detail: string | null
  /** Whether an updater is running, which decides button or command. */
  can_apply: boolean
  status: string | null
  status_detail: string | null
  command: string
}

export const instance = {
  /** Whether the caller may see any of the rest of this. */
  me: () => request<{ is_instance_admin: boolean }>('/api/instance/me'),
  people: () => request<Person[]>('/api/instance/people'),
  invite: (email: string, admin = false) =>
    request<{ id: string; email: string; password: string; is_admin: boolean }>(
      '/api/instance/people',
      { method: 'POST', body: JSON.stringify({ email, admin }) },
    ),
  remove: (id: string) =>
    request<void>(`/api/instance/people/${id}`, { method: 'DELETE' }),
  setAdmin: (id: string, makeAdmin: boolean) =>
    request<Person>(
      `/api/instance/people/${id}/admin?make_admin=${makeAdmin}`,
      { method: 'PUT' },
    ),
  update: (force = false) =>
    request<UpdateState>(`/api/instance/update${force ? '?force=true' : ''}`),
  applyUpdate: () =>
    request<UpdateState>('/api/instance/update', { method: 'POST' }),
  settings: () => request<InstanceSettings>('/api/instance/settings'),
  saveSettings: (input: InstanceSettings) =>
    request<InstanceSettings>('/api/instance/settings', {
      method: 'PUT',
      body: JSON.stringify(input),
    }),
}
