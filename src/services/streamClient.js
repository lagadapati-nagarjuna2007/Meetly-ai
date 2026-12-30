/**
 * GetStream.io Video SDK Frontend Client Service
 *
 * Manages authenticated credential fetching from POST /api/stream/token,
 * automatic token refresh via Stream's tokenProvider, and safe singleton
 * client lifecycle management using StreamVideoClient.getOrCreateInstance().
 *
 * Never logs or persists API secrets or generated Stream tokens.
 */

import { getAuthHeaders } from '../utils/authHeaders.js'

const STREAM_TOKEN_ENDPOINT = '/api/stream/token'
const STREAM_SESSION_ENDPOINT = '/api/stream/session'

/**
 * Structured error class for Stream frontend client operations.
 */
export class StreamClientError extends Error {
  constructor(message, { code = 'STREAM_CLIENT_ERROR', status = null, isUnavailable = false } = {}) {
    super(message)
    this.name = 'StreamClientError'
    this.code = code
    this.status = status
    this.isUnavailable = isUnavailable
  }
}

/**
 * Resolves the backend API base URL safely in both Vite browser and Node test environments.
 *
 * @param {string} [override]
 * @returns {string}
 */
export const resolveApiBaseUrl = (override) => {
  const raw =
    override !== undefined
      ? override
      : typeof import.meta !== 'undefined' && import.meta.env?.VITE_API_URL
        ? import.meta.env.VITE_API_URL
        : ''
  return String(raw || '').trim().replace(/\/+$/, '')
}

/**
 * Maps HTTP error statuses from POST /api/stream/token to typed StreamClientErrors.
 * Never includes response tokens or sensitive payloads in error messages.
 *
 * @param {number} status
 * @param {string} [serverMessage]
 * @returns {StreamClientError}
 */
const createHttpStreamError = (status, serverMessage) => {
  const detail = typeof serverMessage === 'string' && serverMessage.trim() ? serverMessage.trim() : null

  switch (status) {
    case 401:
      return new StreamClientError(detail || 'Authentication required for Stream Video.', {
        code: 'STREAM_AUTH_REQUIRED',
        status
      })
    case 403:
      return new StreamClientError(detail || 'Session expired or unauthorized for Stream Video.', {
        code: 'STREAM_AUTH_FORBIDDEN',
        status
      })
    case 429:
      return new StreamClientError(detail || 'Too many Stream token requests. Please retry shortly.', {
        code: 'STREAM_RATE_LIMITED',
        status
      })
    case 503:
      return new StreamClientError(detail || 'Stream Video service is not configured.', {
        code: 'STREAM_NOT_CONFIGURED',
        status,
        isUnavailable: true
      })
    default:
      return new StreamClientError(detail || `Stream token request failed (HTTP ${status}).`, {
        code: 'STREAM_TOKEN_FETCH_FAILED',
        status
      })
  }
}

/**
 * Fetches Stream client credentials from the authenticated Meetly AI backend.
 * Uses cookie credentials (`credentials: 'include'`) and Bearer token headers.
 * Never sends a client-supplied userId.
 *
 * @param {Object} [options]
 * @param {string} [options.apiBaseUrl]
 * @param {Function} [options.fetchImpl]
 * @param {Function} [options.getHeaders]
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<{ apiKey: string, userId: string, token: string }>}
 */
export const fetchStreamCredentials = async ({
  apiBaseUrl,
  fetchImpl = globalThis.fetch,
  getHeaders = getAuthHeaders,
  signal
} = {}) => {
  if (typeof fetchImpl !== 'function') {
    throw new StreamClientError('Fetch API is unavailable.', {
      code: 'STREAM_NETWORK_ERROR'
    })
  }

  const baseUrl = resolveApiBaseUrl(apiBaseUrl)
  const url = `${baseUrl}${STREAM_TOKEN_ENDPOINT}`

  let response
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: getHeaders(),
      credentials: 'include',
      signal
    })
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw err
    }
    throw new StreamClientError('Unable to reach the Stream token endpoint.', {
      code: 'STREAM_NETWORK_ERROR'
    })
  }

  let payload = null
  try {
    payload = await response.json()
  } catch {
    payload = null
  }

  if (!response.ok) {
    throw createHttpStreamError(response.status, payload?.message)
  }

  const apiKey = typeof payload?.apiKey === 'string' ? payload.apiKey.trim() : ''
  const userId = typeof payload?.userId === 'string' ? payload.userId.trim() : ''
  const token = typeof payload?.token === 'string' ? payload.token.trim() : ''

  if (!apiKey || !userId || !token) {
    throw new StreamClientError('Invalid Stream credentials returned by server.', {
      code: 'STREAM_INVALID_RESPONSE',
      status: response.status
    })
  }

  return { apiKey, userId, token }
}

/**
 * Requests an authorized, meeting-scoped Stream call session from POST /api/stream/session.
 * The backend authoritatively verifies JWT, meeting status, waiting-room admission,
 * device bans, and host role — creating the call (for active host) or enrolling the
 * admitted attendee as `call_member`. Never sends client-supplied isHost, role, or userId.
 *
 * @param {Object} params
 * @param {string} params.meetingId
 * @param {string} [params.deviceFingerprint]
 * @param {string} [params.apiBaseUrl]
 * @param {Function} [params.fetchImpl]
 * @param {Function} [params.getHeaders]
 * @param {AbortSignal} [params.signal]
 * @returns {Promise<{ apiKey: string, userId: string, callType: string, callId: string, token: string, role: string, canCreateCall: boolean, isHost: boolean, capabilities: string[] }>}
 */
export const requestStreamCallSession = async ({
  meetingId,
  deviceFingerprint = null,
  apiBaseUrl,
  fetchImpl = globalThis.fetch,
  getHeaders = getAuthHeaders,
  signal
} = {}) => {
  if (typeof meetingId !== 'string' || !meetingId.trim()) {
    throw new StreamClientError('A valid meeting identifier is required.', {
      code: 'STREAM_MEETING_ID_REQUIRED',
      status: 400
    })
  }
  if (typeof fetchImpl !== 'function') {
    throw new StreamClientError('Fetch API is unavailable.', {
      code: 'STREAM_NETWORK_ERROR'
    })
  }

  const baseUrl = resolveApiBaseUrl(apiBaseUrl)
  const url = `${baseUrl}${STREAM_SESSION_ENDPOINT}`
  const body = { meetingId: meetingId.trim() }
  if (typeof deviceFingerprint === 'string' && deviceFingerprint.trim()) {
    body.deviceFingerprint = deviceFingerprint.trim()
  }

  let response
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: getHeaders(),
      credentials: 'include',
      body: JSON.stringify(body),
      signal
    })
  } catch (err) {
    if (err?.name === 'AbortError') throw err
    throw new StreamClientError('Unable to reach the Stream session authorization endpoint.', {
      code: 'STREAM_NETWORK_ERROR'
    })
  }

  let payload = null
  try {
    payload = await response.json()
  } catch {
    payload = null
  }

  if (!response.ok) {
    throw createHttpStreamError(response.status, payload?.message)
  }

  const apiKey = typeof payload?.apiKey === 'string' ? payload.apiKey.trim() : ''
  const userId = typeof payload?.userId === 'string' ? payload.userId.trim() : ''
  const callType = typeof payload?.callType === 'string' ? payload.callType.trim() : ''
  const callId = typeof payload?.callId === 'string' ? payload.callId.trim() : ''
  const token = typeof payload?.token === 'string' ? payload.token.trim() : ''

  if (!apiKey || !userId || !callType || !callId || !token) {
    throw new StreamClientError('Invalid Stream session response returned by server.', {
      code: 'STREAM_INVALID_RESPONSE',
      status: response.status
    })
  }

  return {
    apiKey,
    userId,
    callType,
    callId,
    token,
    role: payload?.role || 'call_member',
    canCreateCall: Boolean(payload?.canCreateCall),
    isHost: Boolean(payload?.isHost),
    capabilities: Array.isArray(payload?.capabilities) ? payload.capabilities : []
  }
}

/**
 * Creates a Stream `tokenProvider` callback that refreshes tokens via POST /api/stream/token.
 * Ensures the refreshed token matches the expected backend userId if provided.
 *
 * @param {Object} [options]
 * @param {string} [options.expectedUserId]
 * @param {string} [options.apiBaseUrl]
 * @param {Function} [options.fetchImpl]
 * @param {Function} [options.getHeaders]
 * @returns {() => Promise<string>}
 */
export const createStreamTokenProvider = ({
  expectedUserId = null,
  apiBaseUrl,
  fetchImpl,
  getHeaders
} = {}) => {
  return async () => {
    const credentials = await fetchStreamCredentials({
      apiBaseUrl,
      fetchImpl,
      getHeaders
    })

    if (expectedUserId && credentials.userId !== expectedUserId) {
      throw new StreamClientError('Stream token user identity mismatch.', {
        code: 'STREAM_USER_MISMATCH'
      })
    }

    return credentials.token
  }
}

/**
 * Safely disconnects a StreamVideoClient instance without throwing or leaking secrets.
 *
 * @param {Object|null} client
 * @returns {Promise<void>}
 */
export const safeDisconnectStreamClient = async (client) => {
  if (!client || typeof client.disconnectUser !== 'function') return
  try {
    await client.disconnectUser()
  } catch {
    // Suppress disconnect errors during teardown/logout so app cleanup always completes
  }
}

/**
 * Creates a lifecycle manager for StreamVideoClient instances.
 * - Guarantees at most one active client per authenticated user.
 * - Deduplicates concurrent initialization calls for the same user (React 19 Strict Mode safe).
 * - Prevents stale async initializations from leaking connections after logout/unmount/account switch.
 * - Disconnects the previous user's client when accounts change.
 *
 * @param {Object} [deps]
 * @param {Function} [deps.getOrCreateInstance] - Defaults to StreamVideoClient.getOrCreateInstance (lazy loaded)
 * @param {Function} [deps.fetchCredentials]
 * @param {Function} [deps.createTokenProvider]
 * @param {string} [deps.apiBaseUrl]
 * @param {Function} [deps.fetchImpl]
 * @param {Function} [deps.getHeaders]
 */
export const createStreamClientManager = (deps = {}) => {
  const {
    fetchCredentials = fetchStreamCredentials,
    createTokenProvider = createStreamTokenProvider,
    apiBaseUrl,
    fetchImpl,
    getHeaders
  } = deps

  let activeClient = null
  let activeUserId = null
  let pendingPromise = null
  let pendingUserId = null
  let abortController = null
  let generation = 0

  const resolveGetOrCreateInstance = async () => {
    if (typeof deps.getOrCreateInstance === 'function') {
      return deps.getOrCreateInstance
    }
    const { StreamVideoClient } = await import('@stream-io/video-react-sdk')
    return (opts) => StreamVideoClient.getOrCreateInstance(opts)
  }

  /**
   * Disconnects the active client and cancels any in-flight initialization.
   *
   * @returns {Promise<void>}
   */
  const disconnect = async () => {
    generation += 1
    if (abortController) {
      abortController.abort()
      abortController = null
    }

    const clientToDisconnect = activeClient
    activeClient = null
    activeUserId = null
    pendingPromise = null
    pendingUserId = null

    await safeDisconnectStreamClient(clientToDisconnect)
  }

  /**
   * Initializes (or reuses) the Stream client for the given authenticated Meetly user.
   *
   * @param {Object} params
   * @param {Object} params.user - Authenticated Meetly user object from AuthContext
   * @param {AbortSignal} [params.signal] - Optional external abort signal
   * @returns {Promise<{ client: Object, userId: string, apiKey: string } | null>}
   */
  const initialize = async ({ user, signal } = {}) => {
    const requestedKey = typeof user?.id === 'string' && user.id.trim() ? user.id.trim() : null

    if (!requestedKey) {
      await disconnect()
      return null
    }

    // Reuse active client if already initialized for the same user
    if (activeClient && activeUserId === requestedKey) {
      return { client: activeClient, userId: activeUserId, apiKey: activeClient.apiKey }
    }

    // Deduplicate concurrent initialization for the same user (e.g. Strict Mode / rapid renders)
    if (pendingPromise && pendingUserId === requestedKey) {
      return pendingPromise
    }

    // Switching accounts or starting fresh: disconnect any previous user's client first
    if (activeClient || pendingPromise) {
      await disconnect()
    }

    const currentGeneration = ++generation
    const localAbort = new AbortController()
    abortController = localAbort

    const onExternalAbort = () => localAbort.abort()
    if (signal) {
      if (signal.aborted) {
        localAbort.abort()
      } else {
        signal.addEventListener('abort', onExternalAbort, { once: true })
      }
    }

    const isStale = () => generation !== currentGeneration || localAbort.signal.aborted

    pendingUserId = requestedKey
    pendingPromise = (async () => {
      let createdClient = null
      try {
        const credentials = await fetchCredentials({
          apiBaseUrl,
          fetchImpl,
          getHeaders,
          signal: localAbort.signal
        })

        if (isStale()) {
          return null
        }

        const displayName =
          typeof user?.name === 'string' && user.name.trim()
            ? user.name.trim()
            : typeof user?.full_name === 'string' && user.full_name.trim()
              ? user.full_name.trim()
              : undefined

        const streamUser = displayName
          ? { id: credentials.userId, name: displayName }
          : { id: credentials.userId }

        const tokenProvider = createTokenProvider({
          expectedUserId: credentials.userId,
          apiBaseUrl,
          fetchImpl,
          getHeaders
        })

        const getOrCreateInstance = await resolveGetOrCreateInstance()

        if (isStale()) {
          return null
        }

        try {
          createdClient = getOrCreateInstance({
            apiKey: credentials.apiKey,
            user: streamUser,
            tokenProvider
          })
        } catch {
          throw new StreamClientError('Failed to initialize Stream Video client.', {
            code: 'STREAM_INIT_FAILED'
          })
        }

        if (isStale()) {
          await safeDisconnectStreamClient(createdClient)
          return null
        }

        activeClient = createdClient
        activeUserId = requestedKey
        return {
          client: createdClient,
          userId: credentials.userId,
          apiKey: credentials.apiKey
        }
      } catch (err) {
        if (createdClient && isStale()) {
          await safeDisconnectStreamClient(createdClient)
        }
        if (err?.name === 'AbortError' || isStale()) {
          return null
        }
        throw err
      } finally {
        if (signal) {
          signal.removeEventListener('abort', onExternalAbort)
        }
        if (generation === currentGeneration) {
          pendingPromise = null
          pendingUserId = null
          abortController = null
        }
      }
    })()

    return pendingPromise
  }

  return {
    initialize,
    disconnect,
    getState: () => ({ client: activeClient, userId: activeUserId })
  }
}
