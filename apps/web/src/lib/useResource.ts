import { useCallback, useEffect, useRef, useState } from 'react'

interface State<T> {
  data: T | null
  error: string | null
  loading: boolean
}

/**
 * Minimal async data hook.
 *
 * Deliberately not a caching library: the app has a handful of endpoints and
 * an explicit `reload()` after each mutation is easier to reason about than
 * invalidation keys.
 */
export function useResource<T>(
  fetcher: () => Promise<T>,
  deps: unknown[] = [],
  options: {
    pollMs?: number
    // Asked each time the page is hidden: true keeps polling while it is.
    // For a poll something acts on unseen, rather than only shows.
    pollWhileHidden?: () => boolean
  } = {},
) {
  const [state, setState] = useState<State<T>>({
    data: null,
    error: null,
    loading: true,
  })

  // Guards against a slow first request resolving after a newer one and
  // overwriting fresher data.
  const generation = useRef(0)
  const mounted = useRef(true)
  // The latest one, without restarting the interval each render for a new
  // function that says the same thing.
  const pollWhileHidden = useRef(options.pollWhileHidden)
  useEffect(() => {
    pollWhileHidden.current = options.pollWhileHidden
  })

  const load = useCallback(
    async (quiet = false) => {
      const mine = ++generation.current
      if (!quiet) setState((s) => ({ ...s, loading: true }))
      try {
        const data = await fetcher()
        if (!mounted.current || mine !== generation.current) return
        setState({ data, error: null, loading: false })
      } catch (err) {
        if (!mounted.current || mine !== generation.current) return
        // Keep whatever we last had. Discarding it meant one failed poll —
        // a token refresh, a busy server, a dropped packet — emptied the
        // project list, which unmounted the open project and destroyed the
        // terminal attached to it. The next poll brought it back, so it read
        // as the app randomly losing your session mid-keystroke.
        setState((current) => ({
          data: current.data,
          error: err instanceof Error ? err.message : String(err),
          loading: false,
        }))
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    deps,
  )

  useEffect(() => {
    mounted.current = true
    void load()
    return () => {
      mounted.current = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps)

  // Polling stops while the page is hidden: a phone with the app in the
  // background, or a tab nobody is looking at, was still asking every few
  // seconds for things nobody would see, and push covers what needs saying in
  // the meantime. Coming back asks once straight away, so what shows is not as
  // old as the time spent away. `pollWhileHidden` is the exception, for a poll
  // whose answer is acted on with nobody looking.
  useEffect(() => {
    if (!options.pollMs) return
    const every = options.pollMs
    let id: number | undefined
    const start = () => {
      if (id === undefined) id = window.setInterval(() => void load(true), every)
    }
    const stop = () => {
      if (id !== undefined) window.clearInterval(id)
      id = undefined
    }
    const keepGoing = () => pollWhileHidden.current?.() ?? false
    const onVisibility = () => {
      if (document.hidden) {
        if (!keepGoing()) stop()
      } else if (id === undefined) {
        void load(true)
        start()
      }
    }
    if (!document.hidden || keepGoing()) start()
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      stop()
      document.removeEventListener('visibilitychange', onVisibility)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [options.pollMs, ...deps])

  return { ...state, reload: load }
}
