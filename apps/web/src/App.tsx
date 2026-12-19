import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Session as AuthSession } from '@supabase/supabase-js'
import { client, configure } from './lib/supabase'
import {
  activityAgo,
  api,
  canControl,
  checkedAgo,
  liveActivity,
  type ActivityState,
  type HarnessAccount,
  type HarnessInfo,
  type HarnessKind,
  type Project,
  type Server,
  type ServerProjectResourceUsage,
  type ServerResources,
  type Session,
  setupState,
} from './lib/api'
import { useResource } from './lib/useResource'
import { harnessCopy } from './lib/harness'
import { UserNamespacesCard } from './components/UserNamespacesCard'
import { useHarnessAccounts } from './lib/useHarnessAccounts'
import { useCollapsed, useCollapsedFlag } from './lib/collapsed'
import { useSessionOrder } from './lib/sessionOrder'
import { playAlertSound } from './lib/sound'
import { formatBytes } from './lib/bytes'
import { LeftoverCleanup } from './components/LeftoverCleanup'
import { Dashboard } from './components/Dashboard'
import {
  AccountDialog,
  accountName,
  projectAccount,
  ProjectAccountSelect,
  SessionAccountSwitcher,
} from './components/AccountPicker'
import { readSoundAlertPreference } from './lib/soundAlertPreference'
import { forgetDrafts } from './lib/feedDraft'
import { alertsFor, withLastKnown } from './lib/sessionActivity'
import {
  closeSessionNotification,
  closeStaleNotifications,
  mayNotifyFromPage,
  notifySession,
  pageNotificationsAllowed,
  titleWithCount,
  whereToOpen,
} from './lib/pageNotifications'
import { Logo } from './components/Logo'
import { ProjectTerminal } from './components/Terminal'
import { Auth } from './routes/Auth'
import { Connect } from './routes/Connect'
import { Setup } from './routes/Setup'
import { forgetDevice, keepSubscribed, tidyNotifications } from './lib/notifications'
import {
  currentHost,
  fetchConfig,
  rememberHost,
  servedByInstance,
  storedHost,
  type InstanceConfig,
} from './lib/host'
import { AddServer } from './routes/AddServer'
import { NewProject } from './routes/NewProject'
import { Settings } from './routes/Settings'
import { Usage, UsageStrip } from './components/Usage'
import { Changes } from './components/Changes'
import { ErrorBoundary } from './components/ErrorBoundary'
import { SavePoints } from './components/SavePoints'
import { Summary } from './components/Summary'
import { YourApp } from './components/YourApp'
import { Search } from './components/Search'
import { Feed } from './components/Feed'
import { Share } from './components/Share'
import { Attention, waiting } from './components/Attention'
import { SessionWindow } from './routes/SessionWindow'
import {
  announceApiHost,
  appHasFocus,
  isMacDesktop,
  openSessionWindow,
  sessionWindowUrl,
  setDockBadge,
} from './lib/desktop'
import { HostDialog } from './components/HostDialog'
import { RowMenu } from './components/RowMenu'
import { RenameDialog } from './components/RenameDialog'
import { Toasts } from './components/Toasts'
import { showError, showToast } from './lib/toast'
import { CLOSE_CHECKING, closeAnywayQuestion, loadCloseDetail } from './lib/closing'
import { ClaudeConfigDialog } from './components/ClaudeConfigDialog'

export function App() {
  const [session, setSession] = useState<AuthSession | null>(null)
  const [ready, setReady] = useState(false)
  // Null until we have asked a host who it is. Everything else waits on this,
  // because the auth client cannot be built without it.
  const [config, setConfig] = useState<InstanceConfig | null>(null)
  const [hostProblem, setHostProblem] = useState<string | null>(null)
  // Served by the instance, and the instance is not answering — during an
  // update, most likely. Waiting, rather than asking where it lives.
  const [reconnecting, setReconnecting] = useState(false)
  // Null until asked. An instance with no accounts shows setup rather than a
  // sign-in form nobody could satisfy.
  const [needsSetup, setNeedsSetup] = useState<boolean | null>(null)

  const attach = useCallback((next: InstanceConfig) => {
    // Only once the host has actually answered with a real config — the
    // desktop shell uses this to know which apiUrl a later preview request
    // is allowed to relay a bearer token to, so it should track a host that
    // is confirmed to work, not every address a retry loop happened to try.
    announceApiHost(currentHost())
    const supabase = configure(next)
    setConfig(next)
    void supabase.auth.getSession().then(({ data }) => {
      setSession(data.session)
      setReady(true)
    })
    supabase.auth.onAuthStateChange((event, updated) => {
      // Unsent Feed drafts are kept by project and session, not by person, so
      // on a shared computer the next person to sign in would find them.
      // Here rather than at the button, so a sign-out from anywhere counts.
      if (event === 'SIGNED_OUT') forgetDrafts()
      setSession(updated)
    })
  }, [])

  useEffect(() => {
    if (config) return
    // The host we were served from is right whenever the API serves the app,
    // so a fresh install usually needs no setup at all. Asking is the fallback.
    let cancelled = false
    let attempt = 0

    // Being served by the instance means its address is not in question: the
    // page came from it. So a failed config fetch there is "it is unwell",
    // not "where is it?", and asking again is the only sensible answer.
    //
    // Presenting the host picker instead is what an update looked like from
    // the outside — the API is replaced, one request fails, and the app threw
    // away a working instance to show an empty box asking for an address the
    // person never typed and has no reason to know.
    const servedFromHost = servedByInstance()

    // Nowhere to ask yet: a desktop app on its first launch has no instance
    // until it is told one. Its own page's address is a file on disk, and
    // trying that only puts "Failed to fetch" above an empty address field.
    if (!servedFromHost && !storedHost() && !import.meta.env.VITE_API_URL) {
      setReady(true)
      return
    }

    const load = () => {
      void fetchConfig(currentHost())
        .then((found) => {
          if (!cancelled) attach(found)
        })
        .catch((err: unknown) => {
          if (cancelled) return
          if (servedFromHost) {
            attempt += 1
            setHostProblem(null)
            setReconnecting(true)
            // Backing off to five seconds: a restart is over in about that,
            // and hammering an instance that is coming up does not help it.
            window.setTimeout(load, Math.min(1000 * attempt, 5000))
            return
          }
          setHostProblem(String(err instanceof Error ? err.message : err))
          setReady(true)
        })
    }
    load()

    return () => {
      cancelled = true
    }
  }, [config, attach])

  // Asked once the host is known, and again after setup finishes. Kept above
  // every early return for the same reason as the effect below.
  useEffect(() => {
    if (!config) return
    let cancelled = false
    void setupState()
      .then((state) => {
        if (!cancelled) setNeedsSetup(state.needs_setup)
      })
      .catch(() => {
        // An instance too old to answer is an instance that is already set up.
        if (!cancelled) setNeedsSetup(false)
      })
    return () => {
      cancelled = true
    }
  }, [config])

  if (!config) {
    if (reconnecting) {
      return (
        <div className="auth-shell">
          <p>Waiting for Moonphase to come back…</p>
          <p className="hint">
            The services are restarting, which is what an update looks like from
            here. This reconnects on its own.
          </p>
        </div>
      )
    }
    if (!ready) return <div className="auth-shell">Connecting…</div>
    return (
      <Connect
        initial={storedHost() ?? undefined}
        problem={hostProblem}
        onConnected={(host, found) => {
          rememberHost(host)
          setHostProblem(null)
          attach(found)
        }}
      />
    )
  }

  if (!ready) return <div className="auth-shell">Loading…</div>
  // Before anyone has an account, a sign-in form is a door with no key
  // behind it. Setup makes the first one, and it owns the instance.
  if (needsSetup === null) return <div className="auth-shell">Loading…</div>
  if (needsSetup) return <Setup onDone={() => setNeedsSetup(false)} />
  if (!session) return <Auth />

  // A session opened in its own window renders only that session. Same app,
  // same components, no second implementation — the window is just a different
  // entry point, which is also what makes it work as a plain browser popup.
  const params = new URLSearchParams(window.location.search)
  if (params.get('window') === 'session') {
    const projectId = params.get('project')
    const name = params.get('session')
    if (projectId && name) {
      return <SessionWindow projectId={projectId} session={name} />
    }
  }

  return (
    <Shell email={session.user.email ?? ''} />
  )
}

/**
 * Sign out, after taking this device off the push list: a signed-out phone
 * used to go on receiving its last user's questions. In that order because
 * removing the subscription is an API call, which needs the sign-in.
 */
async function signOut(): Promise<void> {
  await forgetDevice()
  await client().auth.signOut()
}

type ShareTarget = { kind: 'servers' | 'projects'; id: string; name: string }
type ConfigureTarget = { projectId: string; projectName: string; session?: string }

export function Shell({ email }: { email: string }) {
  // A session is part of the selection rather than a tab inside a project:
  // it is the thing you are actually looking at, so it belongs in the place
  // that says what you are looking at.
  const [selected, setSelected] = useState<
    | { kind: 'server'; id: string }
    | { kind: 'project'; id: string; session?: string }
    | { kind: 'dashboard' }
    | null
  >(null)
  const [showAddServer, setShowAddServer] = useState(false)
  const [showNewProject, setShowNewProject] = useState(false)
  const [showSidebar, setShowSidebar] = useState(false)
  const [sidebarCollapsed, toggleSidebarCollapsed] = useCollapsedFlag('moonphase.sidebarCollapsed')
  // One button, two jobs depending on how much room there is: on a phone it
  // opens and closes the sidebar as an overlay (never remembered — starting
  // a fresh visit with it pinned open would cover the content); on a wider
  // window there is room for both at once, so this collapses/expands the
  // sidebar in place instead, and that choice *is* remembered, the same as
  // the per-project and per-server collapse already are.
  const toggleSidebar = useCallback(() => {
    if (typeof window !== 'undefined' && window.matchMedia('(max-width: 720px)').matches) {
      setShowSidebar((v) => !v)
    } else {
      toggleSidebarCollapsed()
    }
  }, [toggleSidebarCollapsed])
  const [showSettings, setShowSettings] = useState(false)
  const [showHost, setShowHost] = useState(false)
  const [renaming, setRenaming] = useState<
    | { kind: 'server' | 'project'; id: string; name: string }
    // `id` is the tmux session name — the identifier `renameSession` needs
    // alongside the project it belongs to, not something being changed.
    | { kind: 'session'; id: string; name: string; projectId: string }
    | null
  >(null)
  const [showUsage, setShowUsage] = useState(false)
  const [showSearch, setShowSearch] = useState(false)
  const [collapsedServers, toggleServerCollapsed] = useCollapsed('moonphase.collapsedServers')
  const [collapsedProjects, toggleProjectCollapsed] = useCollapsed('moonphase.collapsedProjects')
  const { orderedSessions, moveSession } = useSessionOrder()

  // ⌘K / Ctrl-K. Registered here rather than inside the modal because its
  // whole job is opening the modal when it is not mounted.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        setShowSearch(true)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  const [shareTarget, setShareTarget] = useState<ShareTarget | null>(null)
  const [configureTarget, setConfigureTarget] = useState<ConfigureTarget | null>(null)
  const [accountTarget, setAccountTarget] = useState<{
    projectId: string
    session?: string
  } | null>(null)
  // What the server said about where a new session's worktree started, if
  // anything. Tied to its project so it does not follow you to another one.
  const [startNote, setStartNote] = useState<{ projectId: string; note: string } | null>(null)

  // Servers are polled: bootstrap and Docker installs finish out of band, and
  // a stale "bootstrapping" chip is the most confusing thing the UI can show.
  const servers = useResource<Server[]>(() => api.servers(), [], { pollMs: 15000 })
  const projects = useResource<Project[]>(() => api.projects(), [], { pollMs: 8000 })
  const harnesses = useResource(() => api.harnesses(), [])
  const profile = useResource(() => api.profile(), [])
  // Every session, in one query and without touching a server. Listing what
  // exists must not cost a connection to a machine that may be asleep.
  //
  // With the sound alert or the page's own notifications on, this keeps
  // polling while the window is hidden: both are driven by it, and they
  // matter most when this window is out of sight, such as in the desktop app,
  // which has no push, with a session popped out into its own window and this
  // one minimised.
  const sessions = useResource(() => api.allSessions(), [], {
    pollMs: 10000,
    pollWhileHidden: () => readSoundAlertPreference().enabled || mayNotifyFromPage(),
  })
  // Per harness: an Antigravity project or session gets Antigravity accounts,
  // never Claude's, which the backend would refuse for it.
  const accounts = useHarnessAccounts(projects.data, sessions.data, harnesses.data)
  const { accountsFor } = accounts
  // Which harness the Configure dialog is for. Its editors are Claude Code's,
  // and not all of them mean anything to another harness.
  const configureHarness: HarnessKind =
    (configureTarget &&
      (configureTarget.session
        ? sessions.data?.find(
            (s) =>
              s.project_id === configureTarget.projectId &&
              s.tmux_session === configureTarget.session,
          )?.harness
        : projects.data?.find((p) => p.id === configureTarget.projectId)?.harness)) ||
    'claude_code'
  const environments = useResource(() => api.environments(), [])

  // Opening the app, or coming back to it, tidies the notification shade:
  // notifications for sessions that have moved on are closed and the icon's
  // count is recomputed from what is left (see tidyNotifications). Only ever
  // with a list fetched after that moment, never the one from before the app
  // was put away, which can be older than the notifications it would judge.
  const tidyPending = useRef(true)
  const reloadSessions = sessions.reload
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return
      tidyPending.current = true
      void reloadSessions(true)
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [reloadSessions])
  useEffect(() => {
    if (!sessions.data || !tidyPending.current) return
    tidyPending.current = false
    void tidyNotifications(sessions.data)
  }, [sessions.data])

  // Where notification permission is already granted, keep this device
  // subscribed: a subscription the browser replaced or the server forgot is
  // renewed on start, rather than notifications just stopping until someone
  // thinks to look in Settings.
  useEffect(() => {
    void keepSubscribed().catch(() => undefined)
  }, [])

  const reloadAll = useCallback(() => {
    void servers.reload(true)
    void projects.reload(true)
    void profile.reload(true)
    // Signing in changes which harnesses are usable, so this must refresh too.
    void harnesses.reload(true)
    void sessions.reload(true)
    void accounts.reload(true)
  }, [servers, projects, profile, harnesses, sessions, accounts])

  const selectProject = useCallback((id: string, session?: string) => {
    setSelected({ kind: 'project', id, session })
    setShowSidebar(false)
  }, [])

  // What this poll says that the previous one did not, told the ways push
  // does not cover. A sound for sitting right here while one of your sessions
  // starts waiting — but not the one already in front of you, whose question
  // you can watch appear. And where push cannot reach at all (the desktop
  // app, or a computer never enrolled), a notification from the page while
  // the window is in the background. Null on the first poll, deliberately,
  // so opening the app to a session that was already waiting doesn't
  // announce itself as new.
  const previousActivityRef = useRef<Map<string, ActivityState> | null>(null)
  // Read through refs rather than listed as dependencies: picking a session
  // is not a poll, and re-running this on it would compare a poll with itself.
  const selectedRef = useRef(selected)
  selectedRef.current = selected
  // The latest list, for a notification clicked long after it went up.
  const sessionsRef = useRef(sessions.data)
  sessionsRef.current = sessions.data
  useEffect(() => {
    const list = sessions.data
    if (!list) return
    const previous = previousActivityRef.current
    const current = new Map(list.map((s) => [s.id, liveActivity(s)]))
    previousActivityRef.current = withLastKnown(previous, current)
    closeStaleNotifications(current)

    // Selected is not enough: a minimised window or a background tab shows
    // nothing, and a window beside the one you are typing in is not being
    // watched either. Then the sound is the way to find out.
    const shown = selectedRef.current
    const onScreen =
      document.visibilityState === 'visible' &&
      document.hasFocus() &&
      shown?.kind === 'project' &&
      shown.session
        ? { projectId: shown.id, session: shown.session }
        : null
    const preference = readSoundAlertPreference()
    const alerts = alertsFor(previous, current, list, {
      onScreen,
      soundOn: preference.enabled,
    })
    if (alerts.chime) playAlertSound(preference.choice)

    // With Moonphase in front the sidebar and the sound already said it.
    if (alerts.notify.length === 0) return
    void (async () => {
      if ((await appHasFocus()) || !(await pageNotificationsAllowed())) return
      for (const { transition, silent } of alerts.notify) {
        notifySession(transition, {
          onOpen: (ref) => {
            const target = whereToOpen(ref, sessionsRef.current)
            selectProject(target.projectId, target.session)
          },
          silent,
        })
      }
    })()
  }, [sessions.data, selectProject])

  // Opening a session is reading whatever notification it raised.
  useEffect(() => {
    if (selected?.kind === 'project' && selected.session) {
      closeSessionNotification({ projectId: selected.id, session: selected.session })
    }
  }, [selected])

  // The count of sessions waiting on you, wherever there is room to show it
  // outside the page: the app's icon in the desktop app (which hides it while
  // the app has focus), and the title, which is what a background tab or a
  // Windows taskbar entry, with no count of its own, still shows.
  const waitingCount = waiting(sessions.data ?? []).length
  useEffect(() => {
    setDockBadge(waitingCount)
    document.title = titleWithCount(waitingCount)
    return () => {
      setDockBadge(0)
      document.title = titleWithCount(0)
    }
  }, [waitingCount])

  // Closing a session you are currently looking at must drop you back at the
  // project rather than leaving `selected` pointing at a session that no
  // longer exists: the terminal view stayed up for a session that was gone,
  // with no way back to "New session" short of picking a different project
  // and back. Worse, reattaching in that state asked the server for a session
  // by that name again, and since a closed session's branch is deliberately
  // kept, the server quietly started a new one right back on it — so closing
  // your only session never actually let you start a clean one.
  //
  // A close the server refused because the session's uncommitted work could
  // not be kept turns into a question, asked where the menu was: the menu has
  // closed by the time the answer comes back.
  const closeSession = useCallback(
    (projectId: string, tmuxSession: string) => {
      const attempt = (force: boolean) =>
        api.deleteSession(projectId, tmuxSession, force).then(
          () => {
            setSelected((current) =>
              current?.kind === 'project' &&
              current.id === projectId &&
              current.session === tmuxSession
                ? { kind: 'project', id: projectId }
                : current,
            )
            reloadAll()
          },
          (err) => {
            const question = force ? null : closeAnywayQuestion(err, tmuxSession)
            if (question) {
              showToast(question, {
                tone: 'error',
                action: { label: 'Close anyway', danger: true, run: () => void attempt(true) },
              })
            } else {
              showError(`Could not close ${tmuxSession}`, err)
            }
            // The agent may have been stopped before the refusal.
            reloadAll()
          },
        )
      void attempt(false)
    },
    [reloadAll],
  )

  // Said on the project's page, where the start notes go: the switch itself
  // changes nothing visible until a session starts, which is when the
  // container is recreated.
  const toggleDockerAccess = useCallback(
    (project: Project) => {
      const on = !project.docker_access
      void api.setDockerAccess(project.id, on).then(
        () => {
          setStartNote({
            projectId: project.id,
            note: on
              ? 'Docker access is on. The container moves to Sysbox the next time a ' +
                'session starts here, which also lets Antigravity’s Auto Mode run; ' +
                'sessions running now carry on until then, and the files are kept.'
              : 'Docker access is off. The container moves off Sysbox the next time a ' +
                'session starts here; the files are kept.',
          })
          selectProject(project.id)
          reloadAll()
        },
        (err) =>
          setStartNote({
            projectId: project.id,
            note: err instanceof Error ? err.message : String(err),
          }),
      )
    },
    [reloadAll, selectProject],
  )

  // Landing in the copy is the point of duplicating — nobody duplicates a
  // session to then go find it themselves.
  const duplicateSession = useCallback(
    (projectId: string, tmuxSession: string) => {
      void api.duplicateSession(projectId, tmuxSession).then(
        (created) => {
          setStartNote(created.start_note ? { projectId, note: created.start_note } : null)
          selectProject(projectId, created.tmux_session)
          reloadAll()
        },
        (err) => showError(`Could not duplicate ${tmuxSession}`, err),
      )
    },
    [reloadAll, selectProject],
  )

  // Said in a toast, because the menu it was chosen from has already closed.
  const deleteProject = useCallback(
    (project: Project) => {
      void api.deleteProject(project.id).then(reloadAll, (err) => {
        showError(`Could not remove ${project.name}`, err)
        reloadAll()
      })
    },
    [reloadAll],
  )

  // A notification names the thing that needs answering, and tapping it has to
  // land there. It arrives two ways: as query parameters when the app is
  // opened cold, and as a message from the service worker when a window is
  // already up.
  useEffect(() => {
    const open = (search: string) => {
      const params = new URLSearchParams(search)
      const project = params.get('project')
      if (!project) return
      selectProject(project, params.get('session') ?? undefined)
    }
    open(window.location.search)

    const onMessage = (event: MessageEvent) => {
      if (event.data?.type !== 'navigate' || typeof event.data.url !== 'string') return
      const url = new URL(event.data.url, window.location.origin)
      open(url.search)
    }
    navigator.serviceWorker?.addEventListener('message', onMessage)
    return () => navigator.serviceWorker?.removeEventListener('message', onMessage)
  }, [selectProject])

  const activeProject =
    selected?.kind === 'project'
      ? (projects.data?.find((p) => p.id === selected.id) ?? null)
      : null
  const activeServer =
    selected?.kind === 'server'
      ? (servers.data?.find((s) => s.id === selected.id) ?? null)
      : null

  // A project shared with you directly usually sits on a machine you cannot
  // see at all, so it has nowhere to nest. Giving those their own group is
  // also the honest picture: they are not part of your infrastructure.
  const { grouped, loose } = useMemo(() => {
    const visible = new Set((servers.data ?? []).map((s) => s.id))
    const all = projects.data ?? []
    return {
      grouped: all.filter((p) => visible.has(p.server_id)),
      loose: all.filter((p) => !visible.has(p.server_id)),
    }
  }, [servers.data, projects.data])

  return (
    <div
      className={`app${showSidebar ? ' show-sidebar' : ''}${
        sidebarCollapsed ? ' sidebar-collapsed' : ''
      }${isMacDesktop() ? ' mac-inset' : ''}`}
    >
      <aside className="sidebar">
        <div className="brand">
          <span className="glyph">
            <Logo />
          </span>{' '}
          Moonphase
        </div>

        <div className="sidebar-scroll">
          {waiting(sessions.data ?? []).length > 0 && (
            <button
              className="attention-chip"
              onClick={() => setSelected(null)}
              title="Sessions waiting for an answer"
            >
              <span className="dot activity-awaiting_input" />
              {waiting(sessions.data ?? []).length} waiting for you
            </button>
          )}
          <div className="section-label">
            Servers
            <button className="ghost" onClick={() => setShowAddServer(true)} title="Add server">
              +
            </button>
          </div>

          {servers.error && <div className="banner error">{servers.error}</div>}
          {servers.data?.length === 0 && loose.length === 0 && (
            <p className="hint" style={{ padding: '4px 8px' }}>
              No servers yet.
            </p>
          )}

          {servers.data?.map((server) => {
            const serverProjects = grouped.filter((p) => p.server_id === server.id)
            const serverCollapsed = collapsedServers.has(server.id)
            return (
              <div className="tree-server" key={server.id}>
                {/* The server's own row, so hovering it reveals its menu and
                    not every menu in the block underneath it. */}
                <div className="tree-server-row">
                  {serverProjects.length > 0 && (
                    <button
                      className={`tree-toggle${serverCollapsed ? '' : ' open'}`}
                      onClick={() => toggleServerCollapsed(server.id)}
                      aria-expanded={!serverCollapsed}
                      aria-label={serverCollapsed ? 'Expand' : 'Collapse'}
                      title={serverCollapsed ? 'Expand' : 'Collapse'}
                    >
                      <span className="disclose" aria-hidden="true" />
                    </button>
                  )}
                  <button
                    className={`tree-row status-${server.status}${
                      activeServer?.id === server.id ? ' active' : ''
                    }`}
                    onClick={() => {
                      setSelected({ kind: 'server', id: server.id })
                      setShowSidebar(false)
                    }}
                  >
                    <span className="dot" />
                    <span className="name">{server.name}</span>
                    {server.shared && (
                      <span className="shared-tag" title="Shared with you">
                        shared
                      </span>
                    )}
                  </button>
                  <RowMenu
                    label={server.name}
                    actions={[
                      ...(server.access === 'admin'
                        ? [
                            {
                              label: 'Share',
                              onSelect: () =>
                                setShareTarget({
                                  kind: 'servers',
                                  id: server.id,
                                  name: server.name,
                                }),
                            },
                          ]
                        : []),
                      {
                        label: 'Rename',
                        disabledReason:
                          server.access === 'admin' ? undefined : 'not yours',
                        onSelect: () =>
                          setRenaming({
                            kind: 'server',
                            id: server.id,
                            name: server.name,
                          }),
                      },
                      {
                        label: 'Remove server',
                        danger: true,
                        detail:
                          'Deletes its projects from Moonphase and revokes the key. ' +
                          'Volumes on the machine are left alone.',
                        disabledReason:
                          server.access === 'admin' ? undefined : 'not yours',
                        onSelect: () =>
                          void api.deleteServer(server.id).then(reloadAll, (err) => {
                            showError(`Could not remove ${server.name}`, err)
                            reloadAll()
                          }),
                      },
                    ]}
                  />
                </div>
  
                {!serverCollapsed &&
                  serverProjects.map((project) => (
                    <ProjectRow
                      key={project.id}
                      project={project}
                      active={activeProject?.id === project.id}
                      activeSession={
                        selected?.kind === 'project' && selected.id === project.id
                          ? selected.session
                          : undefined
                      }
                      sessions={orderedSessions(
                        project.id,
                        (sessions.data ?? []).filter((s) => s.project_id === project.id),
                      )}
                      onReorderSession={(dragged, before) =>
                        moveSession(
                          project.id,
                          (sessions.data ?? []).filter((s) => s.project_id === project.id),
                          dragged,
                          before,
                        )
                      }
                      onSelect={selectProject}
                      collapsed={collapsedProjects.has(project.id)}
                      onToggleCollapse={() => toggleProjectCollapsed(project.id)}
                      onShare={(project) =>
                        setShareTarget({
                          kind: 'projects',
                          id: project.id,
                          name: project.name,
                        })
                      }
                      onRemove={deleteProject}
                      onRename={(item) =>
                        setRenaming({
                          kind: 'project',
                          id: item.id,
                          name: item.name,
                        })
                      }
                      onRenameSession={(item) =>
                        setRenaming({
                          kind: 'session',
                          id: item.tmux_session,
                          name: item.display_name ?? item.tmux_session,
                          projectId: project.id,
                        })
                      }
                      onCloseSession={(item) => closeSession(project.id, item.tmux_session)}
                      onDuplicateSession={(item) =>
                        duplicateSession(project.id, item.tmux_session)
                      }
                      onConfigure={(item) =>
                        setConfigureTarget({ projectId: item.id, projectName: item.name })
                      }
                      onConfigureSession={(item) =>
                        setConfigureTarget({
                          projectId: project.id,
                          projectName: project.name,
                          session: item.tmux_session,
                        })
                      }
                      onChooseAccount={(item, session) =>
                        setAccountTarget({ projectId: item.id, session: session?.tmux_session })
                      }
                      onToggleDockerAccess={toggleDockerAccess}
                      harnesses={harnesses.data}
                    />
                  ))}
              </div>
            )
          })}

          {loose.length > 0 && (
            <>
              <div className="section-label" style={{ marginTop: 12 }}>
                Shared with you
              </div>
              {loose.map((project) => (
                <ProjectRow
                  key={project.id}
                  project={project}
                  active={activeProject?.id === project.id}
                  activeSession={
                    selected?.kind === 'project' && selected.id === project.id
                      ? selected.session
                      : undefined
                  }
                  sessions={orderedSessions(
                    project.id,
                    (sessions.data ?? []).filter((s) => s.project_id === project.id),
                  )}
                  onReorderSession={(dragged, before) =>
                    moveSession(
                      project.id,
                      (sessions.data ?? []).filter((s) => s.project_id === project.id),
                      dragged,
                      before,
                    )
                  }
                  onSelect={selectProject}
                  subtitle={project.server_name ?? undefined}
                  collapsed={collapsedProjects.has(project.id)}
                  onToggleCollapse={() => toggleProjectCollapsed(project.id)}
                  onShare={(item) =>
                    setShareTarget({
                      kind: 'projects',
                      id: item.id,
                      name: item.name,
                    })
                  }
                  onRemove={deleteProject}
                  onRename={(item) =>
                    setRenaming({ kind: 'project', id: item.id, name: item.name })
                  }
                  onRenameSession={(item) =>
                    setRenaming({
                      kind: 'session',
                      id: item.tmux_session,
                      name: item.display_name ?? item.tmux_session,
                      projectId: project.id,
                    })
                  }
                  onCloseSession={(item) => closeSession(project.id, item.tmux_session)}
                  onDuplicateSession={(item) =>
                    duplicateSession(project.id, item.tmux_session)
                  }
                  onConfigure={(item) =>
                    setConfigureTarget({ projectId: item.id, projectName: item.name })
                  }
                  onConfigureSession={(item) =>
                    setConfigureTarget({
                      projectId: project.id,
                      projectName: project.name,
                      session: item.tmux_session,
                    })
                  }
                  onChooseAccount={(item, session) =>
                    setAccountTarget({ projectId: item.id, session: session?.tmux_session })
                  }
                  onToggleDockerAccess={toggleDockerAccess}
                  harnesses={harnesses.data}
                />
              ))}
            </>
          )}

          <div className="section-label" style={{ marginTop: 12 }}>
            <button
              className="ghost"
              onClick={() => setShowNewProject(true)}
              disabled={
                !servers.data?.some((s) => s.status === 'online' && canControl(s.access))
              }
            >
              + New project
            </button>
          </div>
        </div>

        <div className="sidebar-foot">
          <span className="who" title={email}>
            {email}
          </span>
          <button
            className="ghost"
            onClick={() => setShowSearch(true)}
            title="Search every session you own (⌘K)"
          >
            Search
          </button>
          <button
            className="ghost"
            onClick={() => {
              setSelected({ kind: 'dashboard' })
              setShowSidebar(false)
            }}
            title="Plan limits for every connected Claude account"
          >
            Dashboard
          </button>
          <button className="ghost" onClick={() => setShowUsage(true)} title="Token usage and spend">
            Usage
          </button>
          <button className="ghost" onClick={() => setShowSettings(true)} title="Settings">
            Settings
          </button>
          <button className="ghost" onClick={() => void signOut()}>
            Sign out
          </button>
          <button
            className="ghost"
            onClick={() => setShowHost(true)}
            title={currentHost()}
          >
            Host
          </button>
        </div>
      </aside>

      <main className="main">
        {selected?.kind === 'dashboard' ? (
          <Dashboard onToggleSidebar={toggleSidebar} />
        ) : activeProject ? (
          <ErrorBoundary
            key={`${activeProject.id}:${selected?.kind === 'project' ? (selected.session ?? '') : ''}`}
            what="This session"
          >
          <ProjectView
            project={activeProject}
            session={selected?.kind === 'project' ? (selected.session ?? null) : null}
            sessions={(sessions.data ?? []).filter((s) => s.project_id === activeProject.id)}
            accounts={accountsFor(activeProject)}
            accountsFor={accountsFor}
            harnesses={harnesses.data}
            startNote={startNote?.projectId === activeProject.id ? startNote.note : null}
            onStartNote={(note) =>
              setStartNote(note ? { projectId: activeProject.id, note } : null)
            }
            onEnter={(name) => selectProject(activeProject.id, name)}
            onChanged={reloadAll}
            onToggleSidebar={toggleSidebar}
            onShare={() =>
              setShareTarget({
                kind: 'projects',
                id: activeProject.id,
                name: activeProject.name,
              })
            }
            onRemoved={() => {
              setSelected(null)
              reloadAll()
            }}
          />
          </ErrorBoundary>
        ) : activeServer ? (
          <ServerView
            server={activeServer}
            adminProjectIds={
              new Set(
                (projects.data ?? []).filter((p) => p.access === 'admin').map((p) => p.id),
              )
            }
            onChanged={reloadAll}
            onNewProject={() => setShowNewProject(true)}
            onToggleSidebar={toggleSidebar}
            onShare={() =>
              setShareTarget({
                kind: 'servers',
                id: activeServer.id,
                name: activeServer.name,
              })
            }
          />
        ) : (
          <>
            <div className="topbar">
              <button
                className="ghost"
                onClick={toggleSidebar}
                title="Toggle sidebar"
                aria-label="Toggle sidebar"
              >
                ☰
              </button>
              <h1>Moonphase</h1>
            </div>
            <div className="content">
              <Attention
                sessions={sessions.data ?? []}
                onOpen={(project, session) => selectProject(project, session)}
              />
              <UsageStrip onOpen={() => setShowUsage(true)} />
              {waiting(sessions.data ?? []).length === 0 && (
                <div className="empty">
                  <h3>Nothing is waiting for you</h3>
                  Close this and go somewhere. You will be told when an agent
                  <br />
                  needs an answer, whether or not this window is open.
                </div>
              )}
            </div>
          </>
        )}
      </main>

      <Toasts />

      {showHost && <HostDialog onClose={() => setShowHost(false)} />}

      {renaming && (
        <RenameDialog
          what={renaming.kind}
          current={renaming.name}
          note={
            renaming.kind === 'project'
              ? 'The display name only. The container and its volumes keep the name they were created with.'
              : renaming.kind === 'session'
                ? 'The display name only. Its home directory, worktree and branch keep the name they were created with.'
                : undefined
          }
          onRename={async (name) => {
            if (renaming.kind === 'server') await api.renameServer(renaming.id, name)
            else if (renaming.kind === 'session')
              await api.renameSession(renaming.projectId, renaming.id, name)
            else await api.renameProject(renaming.id, name)
            reloadAll()
          }}
          onClose={() => setRenaming(null)}
        />
      )}

      {showSettings && (
        <Settings onClose={() => setShowSettings(false)} onSaved={reloadAll} />
      )}
      {showUsage && <Usage onClose={() => setShowUsage(false)} />}
      {showSearch && (
        <Search
          onClose={() => setShowSearch(false)}
          onOpen={(project, session) => {
            setShowSearch(false)
            selectProject(project, session)
          }}
        />
      )}
      {showAddServer && (
        <AddServer onClose={() => setShowAddServer(false)} onCreated={reloadAll} />
      )}
      {shareTarget && (
        <Share
          kind={shareTarget.kind}
          id={shareTarget.id}
          name={shareTarget.name}
          onClose={() => setShareTarget(null)}
          onChanged={reloadAll}
        />
      )}
      {accountTarget &&
        (() => {
          const project = projects.data?.find((p) => p.id === accountTarget.projectId)
          if (!project) return null
          const session = accountTarget.session
            ? (sessions.data ?? []).find(
                (s) => s.project_id === project.id && s.tmux_session === accountTarget.session,
              )
            : undefined
          return (
            <AccountDialog
              project={project}
              session={session}
              accounts={accountsFor(session ? session.harness : project.harness)}
              harnesses={harnesses.data}
              onChanged={reloadAll}
              onClose={() => setAccountTarget(null)}
            />
          )
        })()}
      {configureTarget && (
        <ClaudeConfigDialog
          harness={configureHarness}
          harnesses={harnesses.data}
          title={
            configureTarget.session
              ? `Configure ${configureTarget.session} — ${configureTarget.projectName}`
              : `Configure ${configureTarget.projectName}`
          }
          note={
            configureTarget.session
              ? 'Applies to this session only, on top of the project and your global settings.'
              : 'Applies to every session in this project, for everyone who can drive one.'
          }
          load={() =>
            configureTarget.session
              ? api.sessionConfig(configureTarget.projectId, configureTarget.session)
              : api.projectConfig(configureTarget.projectId)
          }
          save={(input) =>
            configureTarget.session
              ? api.saveSessionConfig(
                  configureTarget.projectId,
                  configureTarget.session,
                  input,
                )
              : api.saveProjectConfig(configureTarget.projectId, input)
          }
          onClose={() => setConfigureTarget(null)}
          // Connecting a server relays OAuth through a running session, so it
          // needs one — but a server is normally defined for the whole
          // project, and the project's own dialog has no session in hand.
          // Picking one is the backend's job (any of the caller's own running
          // sessions in this project will do, since the credential that comes
          // out is org-wide regardless), not something to guess at here from
          // whichever session list happens to be loaded and however fresh its
          // liveness is.
          //
          // Both Connect and the connection check run `claude mcp …` inside a
          // session, so they mean nothing to another harness's session.
          mcpConnect={
            configureHarness !== 'claude_code'
              ? undefined
              : configureTarget.session
                ? {
                    scope: 'session',
                    projectId: configureTarget.projectId,
                    session: configureTarget.session,
                  }
                : { scope: 'project', projectId: configureTarget.projectId }
          }
        />
      )}
      {showNewProject && (
        <NewProject
          servers={(servers.data ?? []).filter((s) => canControl(s.access))}
          harnesses={harnesses.data ?? []}
          environments={environments.data ?? []}
          profile={profile.data}
          defaultServerId={activeServer?.id ?? activeProject?.server_id}
          onOpenSettings={() => {
            setShowNewProject(false)
            setShowSettings(true)
          }}
          onClose={() => setShowNewProject(false)}
          onCreated={(id) => {
            reloadAll()
            selectProject(id)
          }}
        />
      )}
    </div>
  )
}

/**
 * What Configure edits, for the menu's one-line description of it. Claude
 * Code's settings.json permissions are Claude's alone, so another harness's
 * dialog does not offer them and its menu does not promise them.
 */
function configureDetail(harness: HarnessKind | undefined): string {
  if ((harness ?? 'claude_code') === 'claude_code') {
    return 'MCP servers, skills, permissions and CLAUDE.md'
  }
  return harness === 'antigravity' ? 'MCP servers, skills and instructions (AGENTS.md)' : 'Settings'
}

function ProjectRow({
  project,
  active,
  activeSession,
  sessions,
  onSelect,
  subtitle,
  collapsed,
  onToggleCollapse,
  onShare,
  onRemove,
  onRename,
  onRenameSession,
  onCloseSession,
  onDuplicateSession,
  onConfigure,
  onConfigureSession,
  onChooseAccount,
  onToggleDockerAccess,
  onReorderSession,
  harnesses,
}: {
  project: Project
  active: boolean
  activeSession?: string
  sessions: Session[]
  onSelect: (id: string, session?: string) => void
  subtitle?: string
  collapsed: boolean
  onToggleCollapse: () => void
  onShare?: (project: Project) => void
  onRemove?: (project: Project) => void
  onRename?: (project: Project) => void
  onRenameSession?: (session: Session) => void
  onCloseSession?: (session: Session) => void
  onDuplicateSession?: (session: Session) => void
  onConfigure?: (project: Project) => void
  onConfigureSession?: (session: Session) => void
  /** Pick which account the project, or one session, runs on. */
  onChooseAccount?: (project: Project, session?: Session) => void
  /** Docker access, which recreates the container under Sysbox at the next start. */
  onToggleDockerAccess?: (project: Project) => void
  /** `beforeName` is null when dropped after the last session. */
  onReorderSession?: (draggedName: string, beforeName: string | null) => void
  /** For the harness's display name; the built-in one is used until it loads. */
  harnesses?: HarnessInfo[] | null
}) {
  const hasSessions = project.status === 'running' && sessions.length > 0
  const copy = harnessCopy(project.harness, harnesses)
  const configures = configureDetail(project.harness)
  const [draggingOver, setDraggingOver] = useState<string | null>(null)
  return (
    <>
      {/* The row and its menu together, so the menu is positioned
          against this row rather than against the server block it sits
          in — where every project's menu landed on the same few pixels,
          stacked on the server's own. Sessions have always been wrapped
          like this; projects were the one kind that was not. */}
      <div className="tree-project-row">
        {hasSessions && (
          <button
            className={`tree-toggle${collapsed ? '' : ' open'}`}
            onClick={onToggleCollapse}
            aria-expanded={!collapsed}
            aria-label={collapsed ? 'Expand' : 'Collapse'}
            title={collapsed ? 'Expand' : 'Collapse'}
          >
            <span className="disclose" aria-hidden="true" />
          </button>
        )}
        <button
          // One class, one meaning. It used to carry both `status-*` and
          // `activity-*`, which style the same dot with different vocabularies —
          // whichever rule came later in the stylesheet won, so a container
          // mid-build showed its session's colour rather than its own.
          className={`tree-row tree-project ${
            project.status === 'running'
              ? `activity-${liveActivity(project)}`
              : `status-${project.status}`
          }${active && !activeSession ? ' active' : ''}`}
          onClick={() => onSelect(project.id)}
          title={project.activity_detail ?? subtitle}
        >
          <span className="dot" />
          <span className="name">
            {project.name}
            {subtitle && <span className="tree-sub">{subtitle}</span>}
          </span>
          {project.access === 'read' && (
            <span className="shared-tag" title="View only">
              view
            </span>
          )}
          {project.access === 'host' && (
            <span className="shared-tag" title="Runs on your server; not yours">
              guest
            </span>
          )}
          {project.status === 'running' && liveActivity(project) === 'awaiting_input' && (
            <span className="needs-you" title="Waiting for you">
              ●
            </span>
          )}
        </button>
        <RowMenu
          label={project.name}
          actions={[
            ...(project.access === 'admin' && onShare
              ? [{ label: 'Share', onSelect: () => onShare(project) }]
              : []),
            {
              label: 'Rename',
              disabledReason: canControl(project.access) ? undefined : 'view only',
              onSelect: () => onRename?.(project),
            },
            {
              label: 'Configure',
              detail: `${configures} for this project.`,
              disabledReason: canControl(project.access) ? undefined : 'view only',
              onSelect: () => onConfigure?.(project),
            },
            ...(onChooseAccount
              ? [
                  {
                    label: copy.account,
                    detail: 'Which of your accounts your sessions here run on.',
                    disabledReason: project.access === 'admin' ? undefined : 'not yours',
                    onSelect: () => onChooseAccount(project),
                  },
                ]
              : []),
            ...(onToggleDockerAccess
              ? [
                  {
                    label: project.docker_access ? 'Turn off Docker access' : 'Turn on Docker access',
                    detail: project.docker_access
                      ? 'Stop running under Sysbox. The container is recreated at the next session start; files are kept.'
                      : 'Run under Sysbox: Docker inside the project, and Antigravity’s Auto Mode. The container is recreated at the next session start; files are kept.',
                    disabledReason: project.access === 'admin' ? undefined : 'not yours',
                    onSelect: () => onToggleDockerAccess(project),
                  },
                ]
              : []),
            {
              label: 'Remove project',
              danger: true,
              detail:
                'Stops the container and removes the project. The volumes, and ' +
                'so the work in them, are kept for a grace period before being ' +
                'removed automatically.',
              disabledReason: canControl(project.access) ? undefined : 'view only',
              onSelect: () => onRemove?.(project),
            },
          ]}
        />
      </div>

      {/* Sessions belong here rather than in a tab strip: a session is the
          thing you are actually looking at, so it should be navigable in the
          same place as everything else, and several projects' sessions should
          be visible at once. Nothing connects until one is opened. */}
      {hasSessions &&
        !collapsed &&
        sessions.map((session) => {
          const sessionCopy = harnessCopy(session.harness || project.harness, harnesses)
          const sessionConfigures = configureDetail(session.harness || project.harness)
          return (
          <div
            className={`tree-session-row${
              draggingOver === session.tmux_session ? ' drag-over' : ''
            }`}
            key={session.id}
            draggable={Boolean(onReorderSession)}
            onDragStart={(e) => {
              e.dataTransfer.effectAllowed = 'move'
              e.dataTransfer.setData('text/plain', session.tmux_session)
            }}
            onDragOver={(e) => {
              if (!onReorderSession) return
              e.preventDefault()
              setDraggingOver(session.tmux_session)
            }}
            onDragLeave={() =>
              setDraggingOver((current) => (current === session.tmux_session ? null : current))
            }
            onDrop={(e) => {
              if (!onReorderSession) return
              e.preventDefault()
              setDraggingOver(null)
              const draggedName = e.dataTransfer.getData('text/plain')
              if (!draggedName) return
              // Which half of the row it landed on decides before-vs-after —
              // dropping below the last session is the only way to reach
              // "last", so that half has to mean something.
              const rect = e.currentTarget.getBoundingClientRect()
              const droppedBelow = e.clientY - rect.top > rect.height / 2
              const index = sessions.findIndex((s) => s.tmux_session === session.tmux_session)
              const beforeName = droppedBelow
                ? (sessions[index + 1]?.tmux_session ?? null)
                : session.tmux_session
              onReorderSession(draggedName, beforeName)
            }}
          >
          <button
            className={`tree-row tree-session activity-${liveActivity(session)}${
              active && activeSession === session.tmux_session ? ' active' : ''
            }`}
            onClick={() => onSelect(project.id, session.tmux_session)}
            title={[
              session.is_mine ? null : `${session.owner ?? 'Someone else'}'s session`,
              session.activity_detail ?? session.branch,
              checkedAgo(session),
            ]
              .filter(Boolean)
              .join(' · ')}
          >
            <span className="dot" />
            <span className="name">{session.display_name ?? session.tmux_session}</span>
            {!session.is_mine && (
              <span className="session-theirs">
                {session.owner?.split('@')[0] ?? 'shared'}
              </span>
            )}
            {session.activity_at && (
              // `activity_at`, not `checked_at`: this is "how long since it was
              // last actually used", not "how long since we last looked" — an
              // idle session's checked_at ticks up every poll and says nothing.
              <span className="session-ago" title={checkedAgo(session)}>
                {activityAgo(session)}
              </span>
            )}
            {liveActivity(session) === 'awaiting_input' && (
              <span className="needs-you" title="Waiting for you">
                ●
              </span>
            )}
          </button>
          <RowMenu
            label={session.display_name ?? session.tmux_session}
            actions={[
              {
                label: 'Rename',
                // Just the label: tmux_session — and the home directory,
                // worktree and branch it derives — stays exactly as created.
                disabledReason: session.is_mine ? undefined : 'not yours',
                onSelect: () => onRenameSession?.(session),
              },
              {
                label: 'Configure',
                detail: `${sessionConfigures} for this session only.`,
                disabledReason:
                  session.is_mine || project.access === 'admin'
                    ? undefined
                    : "someone else's",
                onSelect: () => onConfigureSession?.(session),
              },
              ...(onChooseAccount
                ? [
                    {
                      label: sessionCopy.account,
                      detail: 'Restart this session on another of your accounts.',
                      disabledReason:
                        session.is_mine && canControl(project.access) ? undefined : 'not yours',
                      onSelect: () => onChooseAccount(project, session),
                    },
                  ]
                : []),
              {
                label: 'Duplicate',
                detail: 'Copies the conversation and everything changed so far.',
                disabledReason: session.is_mine ? undefined : 'not yours',
                onSelect: () => onDuplicateSession?.(session),
              },
              {
                label: 'Close session',
                danger: true,
                detail: CLOSE_CHECKING,
                confirmDetail: () => loadCloseDetail(project.id, session.tmux_session),
                disabledReason:
                  session.is_mine || project.access === 'admin'
                    ? undefined
                    : "someone else's",
                onSelect: () => onCloseSession?.(session),
              },
            ]}
          />
          </div>
        )})}
    </>
  )
}

export function ProjectView({
  project,
  session,
  sessions,
  accounts = [],
  accountsFor,
  harnesses,
  startNote = null,
  onStartNote,
  onEnter,
  onChanged,
  onToggleSidebar,
  onShare,
  onRemoved,
}: {
  project: Project
  /** Null until a session is entered — and nothing connects before that. */
  session: string | null
  sessions: Session[]
  /**
   * Your accounts on this project's harness, and only that harness's: an
   * account of another harness's is refused. Choosing between them only
   * appears once there are two.
   */
  accounts?: HarnessAccount[]
  accountsFor?: (target: Pick<Project, 'harness'> | HarnessKind | string) => HarnessAccount[]
  /** For the harness's display name; the built-in one is used until it loads. */
  harnesses?: HarnessInfo[] | null
  /** What the server said about where the latest session here started, if anything. */
  startNote?: string | null
  onStartNote?: (note: string | null) => void
  onEnter: (name: string) => void
  onChanged: () => void
  onToggleSidebar: () => void
  onShare: () => void
  onRemoved: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Optional: blank names itself after you, then -2, -3. Naming is worth
  // offering once there is more than one to tell apart.
  const [newSession, setNewSession] = useState('')
  // Blank means the branch /workspace is on, refreshed from origin. Fetched
  // lazily, and only while there is somewhere to show it: it costs a round
  // trip to the server, and nobody is picking a starting branch while they
  // are already inside a session.
  const [newBranch, setNewBranch] = useState('')
  // Blank means the project's account, which is what nearly everyone wants.
  const [newAccount, setNewAccount] = useState('')
  const [choosingAccount, setChoosingAccount] = useState(false)
  // Remembered with the project it was picked in: this view stays mounted
  // from one project to the next, and a harness picked in one is no choice
  // made for another.
  const [newHarness, setNewHarnessFor] = useState<{ project: string; kind: HarnessKind } | null>(
    null,
  )
  const setNewHarness = (kind: HarnessKind) => setNewHarnessFor({ project: project.id, kind })
  const effectiveNewHarness =
    newHarness?.project === project.id ? newHarness.kind : project.harness
  const newSessionAccounts = accountsFor ? accountsFor(effectiveNewHarness) : accounts
  const choosingNewAccounts = newSessionAccounts.length > 1
  const choosingAccounts = accounts.length > 1

  // Every harness this instance runs, signed in to or not: one you have not
  // signed in to yet is listed, disabled, rather than missing — when only the
  // signed-in ones were offered, the choice did not exist at all until you
  // happened to add a second account, and nothing said it ever would.
  const availableHarnesses = useMemo(() => {
    const list = (harnesses ?? []).filter((h) => h.available)
    if (!list.some((h) => h.kind === project.harness)) {
      list.unshift({
        kind: project.harness,
        display_name: harnessCopy(project.harness, harnesses).agent,
        supported_auth_modes: [],
        available: true,
        configured: true,
        login_supported: false,
      })
    }
    return list
  }, [harnesses, project.harness])

  const active = sessions.find((s) => s.tmux_session === session) ?? null
  const activeHarness = active?.harness ?? project.harness
  const copy = harnessCopy(activeHarness, harnesses)
  const newCopy = harnessCopy(effectiveNewHarness, harnesses)
  const hasMultipleHarnesses = sessions.some((s) => s.harness !== project.harness)
  const branches = useResource<string[]>(
    () =>
      session === null && project.status === 'running' && canControl(project.access)
        ? api.branches(project.id)
        : Promise.resolve([]),
    [project.id, project.status, project.access, session === null],
  )
  const mine = sessions.filter((s) => s.is_mine)
  // Set briefly when a keystroke is refused, so the explanation reacts to the
  // attempt instead of sitting there having already been read and dismissed.
  const [nudged, setNudged] = useState(false)
  // A terminal is unusable on a phone, and attaching one would also drag the
  // desktop's tmux window down to phone width. Default by screen size, but
  // leave it switchable: the feed is genuinely nicer for catching up, and the
  // terminal is still the only way to do anything unusual.
  const [view, setView] = useState<'terminal' | 'feed' | 'changes'>(() =>
    typeof window !== 'undefined' && window.matchMedia('(max-width: 720px)').matches
      ? 'feed'
      : 'terminal',
  )

  const nudge = useCallback(() => {
    setNudged(true)
    window.setTimeout(() => setNudged(false), 1200)
  }, [])

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true)
    setError(null)
    try {
      await fn()
      onChanged()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  // Closing deletes the checkout, so it asks first and says what is kept —
  // the bare button used to close on a single tap, which is a lot of work to
  // lose to a thumb on the way to "window". When the server could not keep the
  // uncommitted work, the same place asks whether to close anyway.
  const [closing, setClosing] = useState<{
    session: string
    text: string
    anyway: boolean
  } | null>(null)
  const askToClose = (name: string) => {
    setClosing({ session: name, text: CLOSE_CHECKING, anyway: false })
    void loadCloseDetail(project.id, name).then((text) =>
      setClosing((current) =>
        current?.session === name && !current.anyway ? { ...current, text } : current,
      ),
    )
  }
  const confirmClose = (name: string, force: boolean) =>
    act(async () => {
      try {
        await api.deleteSession(project.id, name, force)
      } catch (err) {
        const question = force ? null : closeAnywayQuestion(err, name)
        setClosing(question ? { session: name, text: question, anyway: true } : null)
        if (!question) throw err
        return
      }
      setClosing(null)
    })

  // Replaced on every start, so it never describes some other session.
  const noteStart = (started: Session) => {
    onStartNote?.(started.start_note ?? null)
    return started
  }

  // Two conditions, and they are different questions. Project access decides
  // whether you may run anything here at all; session ownership decides whether
  // this particular agent is yours to type into.
  //
  // Note which way the unknown case falls. Until the session list resolves we
  // do not know whose session this is, and treating that as read-only meant
  // every keystroke in the first second after opening a project — and after
  // any failed refresh — was swallowed by the client with no explanation. The
  // server is the gate and enforces ownership on every byte; this flag only
  // decides whether to explain. So it fails open, and closes only once we
  // positively know the session belongs to someone else.
  const watching = active !== null && !active.is_mine
  const drivable = canControl(project.access) && !watching

  // Someone else's project on your machine. You are told it is there and can
  // take the resources back; the conversation is not yours to read.
  if (project.access === 'host') {
    return (
      <>
        <div className="topbar">
          <button className="ghost" onClick={onToggleSidebar} title="Toggle sidebar" aria-label="Toggle sidebar">
            ☰
          </button>
          <h1>{project.name}</h1>
          <span className="sub">{project.server_name}</span>
          <span className="shared-tag">guest</span>
          <div className="spacer" />
        </div>
        <div className="content">
          {error && <div className="banner error">{error}</div>}
          <div className="card">
            <h2>Running on your server</h2>
            <p className="hint">
              Someone you shared <strong>{project.server_name}</strong> with created this
              project. It is theirs: Moonphase will not show you its terminal, its feed or
              its transcript.
            </p>
            <dl className="meta-grid">
              <dt>Status</dt>
              <dd className={`status-${project.status}`}>{project.status}</dd>
              <dt>Environment</dt>
              <dd>{project.environment}</dd>
              <dt>Created</dt>
              <dd>{new Date(project.created_at).toLocaleString()}</dd>
            </dl>
          </div>
          <div className="card">
            <h2>Reclaim</h2>
            <p className="hint">
              Removing it stops the container and frees its resources on your machine. The
              volumes are kept for a grace period, so the work itself survives an accidental
              delete — see the server's Resources card for anything still waiting on its
              grace period. To stop new projects appearing, revoke the server share instead.
            </p>
            <button
              className="danger"
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  await api.deleteProject(project.id)
                  onRemoved()
                })
              }
            >
              Remove project
            </button>
          </div>
        </div>
      </>
    )
  }

  return (
    <>
      {choosingAccount && active && (
        <AccountDialog
          project={project}
          session={active}
          accounts={accounts}
          harnesses={harnesses}
          onChanged={onChanged}
          onClose={() => setChoosingAccount(false)}
        />
      )}
      <div className="topbar">
        <button className="ghost" onClick={onToggleSidebar} title="Toggle sidebar" aria-label="Toggle sidebar">
          ☰
        </button>
        <h1>{project.name}</h1>
        <span className="sub">
          {project.server_name} · {project.environment}
        </span>
        {project.status === 'running' && <ActivityChip project={project} />}
        {watching ? (
          <span
            className="shared-tag"
            title={`This session runs on ${active?.owner ?? 'someone else'}'s account, so only they can type into it`}
          >
            watching {active?.owner?.split('@')[0] ?? 'someone else'}
          </span>
        ) : (
          active?.branch && <span className="shared-tag">{active.branch}</span>
        )}
        <div className="spacer" />
        <div className="view-toggle" role="group" aria-label="View">
          <button
            className={view === 'feed' ? 'active' : ''}
            onClick={() => setView('feed')}
            title="Readable feed — works on a phone, and never resizes the terminal"
          >
            Feed
          </button>
          <button
            className={view === 'terminal' ? 'active' : ''}
            onClick={() => setView('terminal')}
            title="The real terminal"
          >
            Terminal
          </button>
          <button
            className={view === 'changes' ? 'active' : ''}
            onClick={() => setView('changes')}
            title="What this session has changed, committed or not"
          >
            Changes
          </button>
        </div>
        <div className="topbar-actions">
          {choosingAccounts && drivable && active?.is_mine && (
            <SessionAccountSwitcher
              project={project}
              session={active}
              accounts={accounts}
              harnesses={harnesses}
              onSwitched={onChanged}
            />
          )}
          {project.access === 'admin' && (
            <button onClick={onShare} title="Give someone else access to this session">
              Share{project.share_count > 0 ? ` (${project.share_count})` : ''}
            </button>
          )}
          {session && (
            <button
              disabled={busy}
              title="Open this session in its own window — one per monitor, tiled by your window manager"
              onClick={() =>
                void act(() =>
                  openSessionWindow({
                    projectId: project.id,
                    session,
                    title: `${session} — ${project.name}`,
                    url: sessionWindowUrl(project.id, session),
                  }),
                )
              }
            >
              Window
            </button>
          )}
          {drivable && (
            <button
              disabled={busy}
              onClick={() =>
                void act(() =>
                  api.startSession(project.id, true, session ?? undefined).then(noteStart),
                )
              }
              title="Kill this session and start the harness fresh"
            >
              Restart harness
            </button>
          )}
          {drivable &&
            (project.status === 'running' ? (
              <button disabled={busy} onClick={() => void act(() => api.stopProject(project.id))}>
                Stop
              </button>
            ) : (
              <button
                className="primary"
                disabled={busy}
                onClick={() => void act(() => api.startProject(project.id))}
              >
                Start
              </button>
            ))}
        </div>
        {/* Same actions, one tap behind a menu instead of a row of buttons —
            a phone-width topbar has no room for four buttons beside the view
            tabs without wrapping into a second row of chrome above content
            someone very likely opened this to answer right now. Folding
            Stop and Restart harness in here also means they pick up
            RowMenu's own confirm-before-danger-actions step, which the bare
            buttons never had — a real mis-tap risk when they used to sit
            exactly where a thumb reaching to scroll would land. */}
        <div className="topbar-actions-menu">
          <RowMenu
            label={project.name}
            actions={[
              ...(project.access === 'admin'
                ? [
                    {
                      label: `Share${project.share_count > 0 ? ` (${project.share_count})` : ''}`,
                      disabledReason: busy ? 'Busy…' : undefined,
                      onSelect: () => onShare(),
                    },
                  ]
                : []),
              ...(session
                ? [
                    {
                      label: 'Window',
                      disabledReason: busy ? 'Busy…' : undefined,
                      onSelect: () =>
                        void act(() =>
                          openSessionWindow({
                            projectId: project.id,
                            session,
                            title: `${session} — ${project.name}`,
                            url: sessionWindowUrl(project.id, session),
                          }),
                        ),
                    },
                  ]
                : []),
              ...(drivable && active?.is_mine
                ? [
                    {
                      label: copy.account,
                      detail: 'Restart this session on another of your accounts.',
                      onSelect: () => setChoosingAccount(true),
                    },
                  ]
                : []),
              ...(drivable
                ? [
                    {
                      label: 'Restart harness',
                      danger: true,
                      detail: 'Kills this session and starts the harness fresh.',
                      disabledReason: busy ? 'Busy…' : undefined,
                      onSelect: () =>
                        void act(() =>
                          api.startSession(project.id, true, session ?? undefined).then(noteStart),
                        ),
                    },
                  ]
                : []),
              ...(drivable
                ? [
                    project.status === 'running'
                      ? {
                          label: 'Stop',
                          danger: true,
                          detail: 'Stops the container. Nothing is lost — start it again anytime.',
                          disabledReason: busy ? 'Busy…' : undefined,
                          onSelect: () => void act(() => api.stopProject(project.id)),
                        }
                      : {
                          label: 'Start',
                          disabledReason: busy ? 'Busy…' : undefined,
                          onSelect: () => void act(() => api.startProject(project.id)),
                        },
                  ]
                : []),
            ]}
          />
        </div>
      </div>

      {error && (
        <div style={{ padding: '10px 16px 0' }}>
          <div className="banner error">{error}</div>
        </div>
      )}
      {startNote && (
        <div style={{ padding: '10px 16px 0' }}>
          <div className="banner info start-note" role="status">
            <span>{startNote}</span>
            <button className="ghost" onClick={() => onStartNote?.(null)}>
              Dismiss
            </button>
          </div>
        </div>
      )}
      {project.status === 'running' && project.status_detail && (
        <div style={{ padding: '10px 16px 0' }}>
          <div className="banner info">{project.status_detail}</div>
        </div>
      )}

      {project.status !== 'running' ? (
        <div className="content">
          <div className="empty">
            <h3>Container is {project.status}</h3>
            {project.status_detail ??
              (canControl(project.access)
                ? 'Start it to open a session.'
                : 'Whoever owns this project needs to start it.')}
          </div>
        </div>
      ) : !session ? (
        // No session entered, so nothing is connected. Opening a project used
        // to attach a terminal and a feed immediately, which cost a channel
        // and a tmux client before anyone had asked to look at anything.
        <div className="content">
          <div className="card">
            <h2>Sessions</h2>
            <p className="hint">
              A session is one person&rsquo;s agent — their account, their branch, their
              commits. Open one to connect; nothing is attached until you do.
            </p>
            {choosingAccounts && project.access === 'admin' && (
              <ProjectAccountSelect project={project} accounts={accounts} onChanged={onChanged} />
            )}
            {sessions.length === 0 ? (
              <p className="hint">Nothing running here yet.</p>
            ) : (
              <div className="session-list">
                {sessions.map((item) => (
                  <div
                    className={`session-card${closing?.session === item.tmux_session ? ' closing' : ''}`}
                    key={item.id}
                  >
                    <button className="session-enter" onClick={() => onEnter(item.tmux_session)}>
                      <span className={`dot activity-${liveActivity(item)}`} />
                      <span className="session-name">{item.display_name ?? item.tmux_session}</span>
                      <span className="session-meta">
                        {item.is_mine ? 'yours' : (item.owner ?? 'someone else')}
                        {item.branch ? ` · ${item.branch}` : ''}
                        {hasMultipleHarnesses ? ` · ${harnessCopy(item.harness, harnesses).agent}` : ''}
                      </span>
                      {liveActivity(item) === 'awaiting_input' && (
                        <span className="needs-you" title="Waiting for you">
                          ●
                        </span>
                      )}
                    </button>
                    {item.state !== 'running' && canControl(project.access) && item.is_mine && (
                      <button
                        className="primary"
                        disabled={busy}
                        title="Reopen the conversation this session was having"
                        onClick={() =>
                          void act(async () => {
                            noteStart(
                              await api.startSession(project.id, false, item.tmux_session, true),
                            )
                            onEnter(item.tmux_session)
                          })
                        }
                      >
                        Resume
                      </button>
                    )}
                    {(() => {
                      const itemAccounts = accountsFor
                        ? accountsFor(item.harness)
                        : (item.harness === project.harness ? accounts : [])
                      return itemAccounts.length > 1 && item.is_mine && canControl(project.access) ? (
                        <SessionAccountSwitcher
                          project={project}
                          session={item}
                          accounts={itemAccounts}
                          harnesses={harnesses}
                          onSwitched={onChanged}
                        />
                      ) : null
                    })()}
                    <button
                      className="ghost"
                      title="Open in its own window — one per monitor, tiled by your window manager"
                      onClick={() =>
                        void act(() =>
                          openSessionWindow({
                            projectId: project.id,
                            session: item.tmux_session,
                            title: `${item.display_name ?? item.tmux_session} — ${project.name}`,
                            url: sessionWindowUrl(project.id, item.tmux_session),
                          }),
                        )
                      }
                    >
                      window
                    </button>
                    {(item.is_mine || project.access === 'admin') && (
                      // The other half of being able to start several: a list
                      // that only ever grows is its own kind of stuck. The
                      // branch survives this — it may hold the only copy of the
                      // work — so what goes is the agent and its worktree.
                      <button
                        className="ghost danger"
                        disabled={busy}
                        title="Close this session. Its branch is kept."
                        onClick={() => askToClose(item.tmux_session)}
                      >
                        close
                      </button>
                    )}
                    {closing?.session === item.tmux_session && (
                      <div className="session-close-confirm">
                        <span className="hint">{closing.text}</span>
                        <span className="row-menu-confirm">
                          <button
                            className="danger"
                            disabled={busy}
                            onClick={() => void confirmClose(item.tmux_session, closing.anyway)}
                          >
                            {closing.anyway ? 'Close anyway' : 'Close session'}
                          </button>
                          <button disabled={busy} onClick={() => setClosing(null)}>
                            Cancel
                          </button>
                        </span>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
            {canControl(project.access) && (
              // More than one, and the button says so. A session is a whole
              // agent — its own home, its own worktree, its own branch — so
              // running two in a project is the ordinary way to have one
              // refactoring while another chases a bug. This used to disappear
              // once you had a session, which made one per project look like
              // the rule rather than the default.
              <div className="new-session">
                <input
                  value={newSession}
                  onChange={(e) => setNewSession(e.target.value)}
                  placeholder="Name it (optional)"
                  aria-label="New session name"
                  disabled={busy}
                />
                <select
                  value={newBranch}
                  onChange={(e) => setNewBranch(e.target.value)}
                  aria-label="Starting branch"
                  title="Which branch the session's worktree starts from"
                  disabled={busy || branches.loading}
                >
                  <option value="">
                    {branches.data?.[0] ? `${branches.data[0]} (default)` : 'Default branch'}
                  </option>
                  {(branches.data ?? []).slice(1).map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                </select>
                {availableHarnesses.length > 1 && (
                  <label className="harness-choice">
                    <span>Agent</span>
                    <select
                      value={effectiveNewHarness}
                      onChange={(e) => {
                        setNewHarness(e.target.value as HarnessKind)
                        setNewAccount('')
                      }}
                      aria-label="Agent harness"
                      title="Which agent this session runs. Each session has its own; the project's is only the default."
                      disabled={busy}
                    >
                      {availableHarnesses.map((h) => (
                        <option
                          key={h.kind}
                          value={h.kind}
                          disabled={!h.configured && h.kind !== project.harness}
                        >
                          {h.display_name}
                          {h.kind === project.harness
                            ? ' (project default)'
                            : h.configured
                              ? ''
                              : ' — sign in under Settings → Accounts'}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {choosingNewAccounts && (
                  <select
                    className="account-choice"
                    value={newAccount}
                    onChange={(e) => setNewAccount(e.target.value)}
                    aria-label={newCopy.account}
                    title={`Which of your ${newCopy.agent} accounts the session runs on`}
                    disabled={busy}
                  >
                    <option value="">
                      {effectiveNewHarness === project.harness &&
                      projectAccount(project, newSessionAccounts)
                        ? `${accountName(
                            projectAccount(project, newSessionAccounts)!,
                            effectiveNewHarness,
                          )} (project's)`
                        : `${newCopy.agent}'s default`}
                    </option>
                    {newSessionAccounts.map((a) => (
                      <option key={a.id} value={a.id}>
                        {accountName(a, effectiveNewHarness)}
                      </option>
                    ))}
                  </select>
                )}
                <button
                  className="primary"
                  disabled={busy}
                  onClick={() =>
                    void act(async () => {
                      const harnessArg =
                        effectiveNewHarness !== project.harness ? effectiveNewHarness : undefined
                      const created = noteStart(
                        harnessArg
                          ? await api.createSession(
                              project.id,
                              newSession.trim() || undefined,
                              newBranch.trim() || undefined,
                              newAccount || undefined,
                              harnessArg,
                            )
                          : await api.createSession(
                              project.id,
                              newSession.trim() || undefined,
                              newBranch.trim() || undefined,
                              newAccount || undefined,
                            ),
                      )
                      setNewSession('')
                      setNewBranch('')
                      setNewAccount('')
                      onEnter(created.tmux_session)
                    })
                  }
                >
                  {mine.length ? 'New session' : 'Start my session'}
                </button>
              </div>
            )}
          </div>
          <YourApp
            projectId={project.id}
            projectName={project.name}
            running
            readOnly={!canControl(project.access)}
            agent={copy.agent}
          />
        </div>
      ) : (
        <div className="content flush terminal-and-ports">
          {watching && (
            <div className={`readonly-bar${nudged ? ' nudged' : ''}`}>
              <span className="readonly-chip">Read-only</span>
              <span className="readonly-text">
                This is <strong>{active?.owner ?? 'someone else'}</strong>&rsquo;s session.
                It runs on their {copy.account}, so only they can type into it — you can
                watch it live.
              </span>
              {canControl(project.access) && (
                <button
                  className="primary"
                  disabled={busy}
                  onClick={() =>
                    void act(async () => {
                      const created = noteStart(await api.createSession(project.id))
                      onEnter(created.tmux_session)
                    })
                  }
                >
                  Start my own session
                </button>
              )}
            </div>
          )}
          {view === 'terminal' ? (
            <ProjectTerminal
              projectId={project.id}
              session={session}
              readOnly={!drivable}
              onRefusedInput={nudge}
            />
          ) : view === 'changes' ? (
            <div className="changes-pane">
              {drivable && <SavePoints projectId={project.id} session={session} />}
              <Changes projectId={project.id} session={session} />
            </div>
          ) : (
            <div className="feed-pane">
              <Summary projectId={project.id} session={session} />
              <Feed
                projectId={project.id}
                session={session}
                running
                readOnly={!drivable}
                onRefusedInput={nudge}
                agent={copy.agent}
              />
            </div>
          )}
          <YourApp
            projectId={project.id}
            projectName={project.name}
            running
            readOnly={!drivable}
            agent={copy.agent}
          />
        </div>
      )}
    </>
  )
}

const ACTIVITY_LABEL: Record<string, string> = {
  working: 'working',
  awaiting_input: 'waiting for you',
  idle: 'idle',
  stopped: 'stopped',
  unknown: '',
}

function ActivityChip({ project }: { project: Project }) {
  const state = liveActivity(project)
  const label = ACTIVITY_LABEL[state] ?? ''
  if (!label) return null
  return (
    <span
      className={`activity-chip activity-${state}`}
      title={[project.activity_detail, checkedAgo(project)].filter(Boolean).join(' · ')}
    >
      <span className="dot" />
      {label}
    </span>
  )
}

function ServerView({
  server,
  adminProjectIds,
  onChanged,
  onNewProject,
  onToggleSidebar,
  onShare,
}: {
  server: Server
  adminProjectIds: Set<string>
  onChanged: () => void
  onNewProject: () => void
  onToggleSidebar: () => void
  onShare: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirmingReboot, setConfirmingReboot] = useState(false)
  const [rebootNote, setRebootNote] = useState<string | null>(null)
  const resources = useResource<ServerResources>(
    () => api.serverResources(server.id),
    [server.id],
    // Collected by the background monitor every few minutes; polling faster
    // than that would just re-fetch the same reading.
    { pollMs: 60000 },
  )

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true)
    setError(null)
    try {
      await fn()
      onChanged()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const owned = server.access === 'admin'

  return (
    <>
      <div className="topbar">
        <button className="ghost" onClick={onToggleSidebar} title="Toggle sidebar" aria-label="Toggle sidebar">
          ☰
        </button>
        <h1>{server.name}</h1>
        <span className="sub">
          {server.ssh_user}@{server.host}:{server.port}
        </span>
        {server.shared && (
          <span className="shared-tag" title="Shared with you by its owner">
            shared with you
          </span>
        )}
        <div className="spacer" />
        {owned && (
          <>
            <button onClick={onShare} title="Let someone else run work on this machine">
              Share{server.share_count > 0 ? ` (${server.share_count})` : ''}
            </button>
            <button disabled={busy} onClick={() => void act(() => api.testServer(server.id))}>
              Test
            </button>
            <button
              disabled={busy || server.status !== 'online'}
              onClick={() => void act(() => api.bootstrapServer(server.id))}
            >
              Re-bootstrap
            </button>
            <button
              disabled={busy || server.status !== 'online'}
              onClick={() => void act(() => api.installSysbox(server.id))}
              title="Lets projects on this server opt into running their own Docker"
            >
              {server.sysbox_version ? 'Re-check Sysbox' : 'Install Sysbox'}
            </button>
          </>
        )}
        <button
          className="primary"
          disabled={server.status !== 'online' || !canControl(server.access)}
          onClick={onNewProject}
        >
          New project
        </button>
      </div>

      <div className="content">
        {error && <div className="banner error">{error}</div>}
        {server.status_detail && (
          <div className={`banner ${server.status === 'online' ? 'info' : 'error'}`}>
            {server.status_detail}
          </div>
        )}

        <div className="card">
          <h2>Server</h2>
          <dl className="meta-grid">
            <dt>Status</dt>
            <dd className={`status-${server.status}`}>{server.status}</dd>
            <dt>Docker</dt>
            <dd>{server.docker_version ?? '—'}</dd>
            <dt>Sysbox</dt>
            <dd>
              {server.sysbox_version ??
                (server.sysbox_status_detail
                  ? `unavailable — ${server.sysbox_status_detail}`
                  : 'not installed')}
            </dd>
            <dt>SSH auth</dt>
            <dd>{server.ssh_auth_mode}</dd>
            <dt>Host key</dt>
            <dd>{server.host_key_fingerprint ?? '—'}</dd>
            <dt>Projects</dt>
            <dd>{server.project_count}</dd>
            <dt>Last seen</dt>
            <dd>
              {server.last_seen_at ? new Date(server.last_seen_at).toLocaleString() : 'never'}
            </dd>
          </dl>
        </div>

        <div className="card">
          <h2>Resources</h2>
          {resources.data?.sampled_at ? (
            <ServerResourcesPanel data={resources.data} adminProjectIds={adminProjectIds} />
          ) : (
            <p className="hint">
              Not sampled yet — the background monitor reads this within a few minutes
              of a server coming online.
            </p>
          )}
        </div>

        {owned && server.status === 'online' && <UserNamespacesCard server={server} />}

        {!owned && (
          <div className="card">
            <h2>Shared with you</h2>
            <p className="hint">
              {canControl(server.access)
                ? 'You can create projects here. They belong to you — their owner sees that they exist and how much of the machine they are using, not what they are doing. Only the owner can administer the machine itself.'
                : 'You can see this machine but not run anything on it. Ask its owner for access if you need to.'}
            </p>
          </div>
        )}

        {owned && server.managed_public_key && (
          <div className="card">
            <h2>Moonphase public key</h2>
            <p className="hint">
              Installed in <code>~/.ssh/authorized_keys</code> for{' '}
              <code>{server.ssh_user}</code>. Removing this line revokes Moonphase's access
              to this server and nothing else.
            </p>
            <div className="keyblock">{server.managed_public_key}</div>
          </div>
        )}

        {owned && (
          <div className="card">
            <h2>Danger zone</h2>
            <p className="hint">
              A last resort for a server stuck the way a host-side Sysbox/procfs fault
              leaves it — <code>docker exec</code> failing into containers that still
              look up, with nothing short of a reboot seen to clear it. Every project on
              the server goes down and comes back on its own once it is back up.
              Requires passwordless sudo on the server, the same as installing Docker.
            </p>
            {confirmingReboot ? (
              <span className="row-menu-confirm">
                <button
                  className="danger"
                  disabled={busy}
                  onClick={() => {
                    setConfirmingReboot(false)
                    setRebootNote(null)
                    void act(async () => {
                      const result = await api.rebootServer(server.id)
                      setRebootNote(result.detail)
                    })
                  }}
                >
                  Reboot server
                </button>
                <button disabled={busy} onClick={() => setConfirmingReboot(false)}>
                  Cancel
                </button>
              </span>
            ) : (
              <button className="danger" disabled={busy} onClick={() => setConfirmingReboot(true)}>
                Reboot server
              </button>
            )}
            {rebootNote && <p className="hint">{rebootNote}</p>}
            <p className="hint">
              Removing the server deletes its projects from Moonphase and revokes the key
              above. Container volumes on the machine are left alone.
              {server.share_count > 0 &&
                ` ${server.share_count} ${
                  server.share_count === 1 ? 'person' : 'people'
                } will lose access.`}
            </p>
            <button
              className="danger"
              disabled={busy}
              onClick={() => void act(() => api.deleteServer(server.id))}
            >
              Remove server
            </button>
          </div>
        )}
      </div>
    </>
  )
}

function shareOf(value: number, top: number): number {
  if (top <= 0) return 0
  return Math.max(2, Math.round((value / top) * 100))
}

/**
 * Everything a project takes on the server: both volumes, and what its
 * container wrote outside them — /tmp above all, which once held more than
 * either volume and showed up nowhere.
 */
export function projectBytes(p: ServerProjectResourceUsage): number {
  return p.workspace_bytes + p.home_bytes + (p.container_bytes ?? 0)
}

function ServerResourcesPanel({
  data,
  adminProjectIds,
}: {
  data: ServerResources
  adminProjectIds: Set<string>
}) {
  const [cleaning, setCleaning] = useState<string | null>(null)
  const total = data.disk_total_bytes ?? 0
  const used = data.disk_used_bytes ?? 0
  const diskPercent = total > 0 ? Math.round((used / total) * 100) : 0
  const critical = diskPercent >= 90

  const topProjectBytes = Math.max(
    1,
    ...data.by_project.map(projectBytes),
  )

  return (
    <>
      <div className="usage-bars">
        <div className="usage-bar">
          <span className="usage-bar-name">Disk</span>
          <span className="usage-bar-track">
            <span
              className={`usage-bar-fill${critical ? ' usage-bar-fill-warn' : ''}`}
              style={{ width: `${Math.min(100, Math.max(2, diskPercent))}%` }}
            />
          </span>
          <span className="usage-bar-value">
            {formatBytes(used)} / {formatBytes(total)}
          </span>
        </div>
      </div>
      <p className="hint">
        Sampled {new Date(data.sampled_at as string).toLocaleString()}
        {critical && ' — this server is close to full.'}
      </p>

      {data.by_project.length > 0 && (
        <>
          <h3>By project</h3>
          <div className="usage-bars">
            {data.by_project.map((project) => {
              const bytes = projectBytes(project)
              return (
                <Fragment key={project.project_id}>
                  <div
                    className="usage-bar"
                    title={
                      `Workspace ${formatBytes(project.workspace_bytes)} · ` +
                      `home ${formatBytes(project.home_bytes)} · ` +
                      `container ${formatBytes(project.container_bytes ?? 0)}`
                    }
                  >
                    <span className="usage-bar-name">{project.name}</span>
                    <span className="usage-bar-track">
                      <span
                        className="usage-bar-fill"
                        style={{ width: `${shareOf(bytes, topProjectBytes)}%` }}
                      />
                    </span>
                    <span className="usage-bar-value">{formatBytes(bytes)}</span>
                    {adminProjectIds.has(project.project_id) && (
                      <button
                        className="link usage-bar-action"
                        onClick={() =>
                          setCleaning(cleaning === project.project_id ? null : project.project_id)
                        }
                      >
                        Clean up
                      </button>
                    )}
                    {!adminProjectIds.has(project.project_id) && adminProjectIds.size > 0 && (
                      <span className="usage-bar-action" />
                    )}
                  </div>
                  {cleaning === project.project_id && (
                    <LeftoverCleanup
                      projectId={project.project_id}
                      onClose={() => setCleaning(null)}
                    />
                  )}
                </Fragment>
              )
            })}
          </div>
        </>
      )}

      {data.pending_cleanup.length > 0 && (
        <>
          <h3>Pending cleanup</h3>
          <p className="hint">
            Volumes left behind by a deleted project. Removed automatically once their
            grace period runs out.
          </p>
          <ul className="resource-pending-list">
            {data.pending_cleanup.map((row) => (
              <li key={row.volume_name}>
                <span>{row.project_name ?? row.volume_name}</span>
                <span className="hint">
                  {' '}
                  — deletes {new Date(row.delete_after).toLocaleDateString()}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </>
  )
}
