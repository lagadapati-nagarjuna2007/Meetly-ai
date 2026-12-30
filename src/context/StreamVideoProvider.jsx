import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { StreamVideo } from '@stream-io/video-react-sdk'
import { useAuth } from './AuthContext'
import { createStreamClientManager } from '../services/streamClient'

const StreamVideoStatusContext = createContext({
  client: null,
  isReady: false,
  isInitializing: false,
  isUnavailable: false,
  error: null
})

const INITIAL_STATUS = {
  client: null,
  isReady: false,
  isInitializing: false,
  isUnavailable: false,
  error: null
}

/**
 * Provides an authenticated GetStream.io Video client when a Meetly user is signed in.
 *
 * - Creates at most one client per authenticated user.
 * - Handles login, logout, account switching, and React 19 Strict Mode cleanly.
 * - Fails gracefully when Stream is unconfigured (HTTP 503) so Meetly AI and
 *   Cloudflare RealtimeKit meetings continue working uninterrupted.
 */
export function StreamVideoProvider({ children }) {
  const { user, isLoading: isAuthLoading } = useAuth()
  const [status, setStatus] = useState(INITIAL_STATUS)
  const managerRef = useRef(null)

  if (!managerRef.current) {
    managerRef.current = createStreamClientManager()
  }

  const userId = user?.id || null
  const userName = user?.name || user?.full_name || null

  useEffect(() => {
    const manager = managerRef.current

    if (isAuthLoading) {
      return undefined
    }

    if (!userId) {
      manager.disconnect()
      setStatus(INITIAL_STATUS)
      return undefined
    }

    const abortController = new AbortController()
    let cancelled = false

    setStatus((prev) => ({
      ...prev,
      isInitializing: true,
      error: null
    }))

    manager
      .initialize({
        user: { id: userId, name: userName },
        signal: abortController.signal
      })
      .then((result) => {
        if (cancelled || !result?.client) return
        setStatus({
          client: result.client,
          isReady: true,
          isInitializing: false,
          isUnavailable: false,
          error: null
        })
      })
      .catch((err) => {
        if (cancelled || err?.name === 'AbortError') return

        if (err?.isUnavailable || err?.code === 'STREAM_NOT_CONFIGURED') {
          console.warn('[StreamVideo] Stream Video is not configured on backend; continuing without Stream.')
        } else {
          console.warn('[StreamVideo] Stream client initialization failed:', err?.code || 'STREAM_INIT_ERROR')
        }

        setStatus({
          client: null,
          isReady: false,
          isInitializing: false,
          isUnavailable: Boolean(err?.isUnavailable),
          error: err
        })
      })

    return () => {
      cancelled = true
      abortController.abort()
      manager.disconnect()
    }
  }, [userId, userName, isAuthLoading])

  const contextValue = useMemo(() => status, [status])

  return (
    <StreamVideoStatusContext.Provider value={contextValue}>
      {status.client ? <StreamVideo client={status.client}>{children}</StreamVideo> : children}
    </StreamVideoStatusContext.Provider>
  )
}

/**
 * Returns the Stream Video client initialization state without throwing when unconfigured.
 */
export function useStreamVideoStatus() {
  return useContext(StreamVideoStatusContext)
}
