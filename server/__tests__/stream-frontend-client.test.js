import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  StreamClientError,
  fetchStreamCredentials,
  requestStreamCallSession,
  createStreamTokenProvider,
  createStreamClientManager
} from '../../src/services/streamClient.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '../..')

const makeJsonResponse = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body
})

const createMockClient = (apiKey, userId) => {
  const state = { disconnectCalls: 0 }
  return {
    apiKey,
    userId,
    state,
    disconnectUser: async () => {
      state.disconnectCalls += 1
    }
  }
}

describe('Meetly AI — Phase 2: Stream Video Frontend Client Tests', () => {
  it('1. Fetches Stream credentials via POST /api/stream/token with cookie + Bearer auth and no client userId', async () => {
    let capturedUrl = null
    let capturedOpts = null

    const fetchImpl = async (url, opts) => {
      capturedUrl = url
      capturedOpts = opts
      return makeJsonResponse(200, {
        apiKey: 'stream_key_123',
        userId: 'supabase-user-42',
        token: 'jwt_token_abc'
      })
    }

    const creds = await fetchStreamCredentials({
      apiBaseUrl: 'http://localhost:5000/',
      fetchImpl,
      getHeaders: () => ({
        'Content-Type': 'application/json',
        Authorization: 'Bearer meetly_jwt_xyz'
      })
    })

    assert.equal(capturedUrl, 'http://localhost:5000/api/stream/token')
    assert.equal(capturedOpts.method, 'POST')
    assert.equal(capturedOpts.credentials, 'include')
    assert.equal(capturedOpts.headers.Authorization, 'Bearer meetly_jwt_xyz')
    assert.equal(capturedOpts.body, undefined)
    assert.deepEqual(creds, {
      apiKey: 'stream_key_123',
      userId: 'supabase-user-42',
      token: 'jwt_token_abc'
    })
  })

  it('2 & 3. Uses backend-returned apiKey and userId to initialize StreamVideoClient.getOrCreateInstance', async () => {
    let capturedInit = null
    const mockClient = createMockClient('backend_key', 'backend_user_id')

    const manager = createStreamClientManager({
      fetchCredentials: async () => ({
        apiKey: 'backend_key',
        userId: 'backend_user_id',
        token: 'initial_token'
      }),
      getOrCreateInstance: (opts) => {
        capturedInit = opts
        return mockClient
      }
    })

    const result = await manager.initialize({
      user: { id: 'client_user_ref', name: 'Alice' }
    })

    assert.strictEqual(result.client, mockClient)
    assert.equal(result.userId, 'backend_user_id')
    assert.equal(result.apiKey, 'backend_key')
    assert.equal(capturedInit.apiKey, 'backend_key')
    assert.deepEqual(capturedInit.user, { id: 'backend_user_id', name: 'Alice' })
    assert.equal(typeof capturedInit.tokenProvider, 'function')
  })

  it('4. Deduplicates repeated and concurrent initializations for the same user (Strict Mode safe)', async () => {
    let fetchCount = 0
    let createCount = 0
    const mockClient = createMockClient('k1', 'u1')

    const manager = createStreamClientManager({
      fetchCredentials: async () => {
        fetchCount += 1
        await new Promise((r) => setTimeout(r, 15))
        return { apiKey: 'k1', userId: 'u1', token: 'tok1' }
      },
      getOrCreateInstance: () => {
        createCount += 1
        return mockClient
      }
    })

    const [r1, r2] = await Promise.all([
      manager.initialize({ user: { id: 'u1', name: 'Alice' } }),
      manager.initialize({ user: { id: 'u1', name: 'Alice' } })
    ])
    const r3 = await manager.initialize({ user: { id: 'u1', name: 'Alice' } })

    assert.strictEqual(r1.client, mockClient)
    assert.strictEqual(r2.client, mockClient)
    assert.strictEqual(r3.client, mockClient)
    assert.equal(fetchCount, 1)
    assert.equal(createCount, 1)
  })

  it('5. tokenProvider refreshes tokens from backend and rejects mismatched user identity', async () => {
    let callNum = 0
    const tokens = ['tok_1', 'tok_2']

    const provider = createStreamTokenProvider({
      expectedUserId: 'user-A',
      apiBaseUrl: 'http://localhost:5000',
      fetchImpl: async () => {
        const token = tokens[callNum++] || 'tok_fallback'
        return makeJsonResponse(200, {
          apiKey: 'k',
          userId: 'user-A',
          token
        })
      },
      getHeaders: () => ({ 'Content-Type': 'application/json' })
    })

    assert.equal(await provider(), 'tok_1')
    assert.equal(await provider(), 'tok_2')

    const mismatchProvider = createStreamTokenProvider({
      expectedUserId: 'user-A',
      apiBaseUrl: 'http://localhost:5000',
      fetchImpl: async () =>
        makeJsonResponse(200, {
          apiKey: 'k',
          userId: 'user-B',
          token: 'tok_wrong_user'
        }),
      getHeaders: () => ({ 'Content-Type': 'application/json' })
    })

    await assert.rejects(
      () => mismatchProvider(),
      (err) => err instanceof StreamClientError && err.code === 'STREAM_USER_MISMATCH'
    )
  })

  it('6. Logout disconnects the active client and discards stale in-flight initialization', async () => {
    const client = createMockClient('k1', 'u1')
    const manager = createStreamClientManager({
      fetchCredentials: async () => ({ apiKey: 'k1', userId: 'u1', token: 't1' }),
      getOrCreateInstance: () => client
    })

    await manager.initialize({ user: { id: 'u1' } })
    assert.strictEqual(manager.getState().client, client)

    await manager.disconnect()
    assert.equal(client.state.disconnectCalls, 1)
    assert.strictEqual(manager.getState().client, null)
    assert.strictEqual(manager.getState().userId, null)

    // In-flight initialization aborted by logout
    let resolveSlowFetch
    let slowCreated = 0
    const slowManager = createStreamClientManager({
      fetchCredentials: () =>
        new Promise((resolve) => {
          resolveSlowFetch = resolve
        }),
      getOrCreateInstance: () => {
        slowCreated += 1
        return createMockClient('k1', 'u2')
      }
    })

    const initPromise = slowManager.initialize({ user: { id: 'u2' } })
    await slowManager.disconnect()
    resolveSlowFetch({ apiKey: 'k1', userId: 'u2', token: 't2' })

    const staleResult = await initPromise
    assert.strictEqual(staleResult, null)
    assert.equal(slowCreated, 0)
    assert.strictEqual(slowManager.getState().client, null)
  })

  it('7. Switching accounts disconnects the previous Stream user before connecting the next', async () => {
    const clients = []
    const manager = createStreamClientManager({
      fetchCredentials: async () => {
        const idx = clients.length + 1
        return { apiKey: 'k', userId: `user-${idx}`, token: `tok-${idx}` }
      },
      getOrCreateInstance: ({ user }) => {
        const c = createMockClient('k', user.id)
        clients.push(c)
        return c
      }
    })

    await manager.initialize({ user: { id: 'user-1', name: 'Alice' } })
    assert.equal(clients.length, 1)
    assert.equal(clients[0].state.disconnectCalls, 0)

    await manager.initialize({ user: { id: 'user-2', name: 'Bob' } })
    assert.equal(clients.length, 2)
    assert.equal(clients[0].state.disconnectCalls, 1, 'Previous user client must disconnect')
    assert.equal(clients[1].state.disconnectCalls, 0)
    assert.strictEqual(manager.getState().client, clients[1])
  })

  it('8. Handles 401, 403, 429, 503 (missing config), network errors, and invalid responses gracefully', async () => {
    const cases = [
      { status: 401, code: 'STREAM_AUTH_REQUIRED', isUnavailable: false },
      { status: 403, code: 'STREAM_AUTH_FORBIDDEN', isUnavailable: false },
      { status: 429, code: 'STREAM_RATE_LIMITED', isUnavailable: false },
      { status: 503, code: 'STREAM_NOT_CONFIGURED', isUnavailable: true }
    ]

    for (const c of cases) {
      await assert.rejects(
        () =>
          fetchStreamCredentials({
            apiBaseUrl: 'http://localhost:5000',
            fetchImpl: async () => makeJsonResponse(c.status, { message: 'msg' }),
            getHeaders: () => ({ 'Content-Type': 'application/json' })
          }),
        (err) =>
          err instanceof StreamClientError &&
          err.status === c.status &&
          err.code === c.code &&
          err.isUnavailable === c.isUnavailable
      )
    }

    // Network error
    await assert.rejects(
      () =>
        fetchStreamCredentials({
          apiBaseUrl: 'http://localhost:5000',
          fetchImpl: async () => {
            throw new TypeError('Failed to fetch')
          },
          getHeaders: () => ({ 'Content-Type': 'application/json' })
        }),
      (err) => err instanceof StreamClientError && err.code === 'STREAM_NETWORK_ERROR'
    )

    // Invalid response missing token
    await assert.rejects(
      () =>
        fetchStreamCredentials({
          apiBaseUrl: 'http://localhost:5000',
          fetchImpl: async () => makeJsonResponse(200, { apiKey: 'k', userId: 'u' }),
          getHeaders: () => ({ 'Content-Type': 'application/json' })
        }),
      (err) => err instanceof StreamClientError && err.code === 'STREAM_INVALID_RESPONSE'
    )
  })

  it('9. Wires StreamVideoProvider inside AuthProvider and fails open when unavailable', () => {
    const appSrc = fs.readFileSync(path.join(repoRoot, 'src/App.jsx'), 'utf8')
    const providerSrc = fs.readFileSync(path.join(repoRoot, 'src/context/StreamVideoProvider.jsx'), 'utf8')

    const authIdx = appSrc.indexOf('<AuthProvider>')
    const streamIdx = appSrc.indexOf('<StreamVideoProvider>')
    const meetingIdx = appSrc.indexOf('<MeetingProvider>')

    assert.ok(authIdx !== -1 && streamIdx !== -1 && meetingIdx !== -1)
    assert.ok(authIdx < streamIdx && streamIdx < meetingIdx, 'StreamVideoProvider must sit inside AuthProvider and wrap MeetingProvider')

    assert.ok(
      providerSrc.includes('status.client ? <StreamVideo client={status.client}>{children}</StreamVideo> : children'),
      'Provider must render children directly when Stream client is unavailable'
    )
  })

  it('10. requestStreamCallSession sends only meetingId (never isHost/role/userId) and validates response', async () => {
    let capturedUrl = null
    let capturedBody = null
    const session = await requestStreamCallSession({
      meetingId: 'mtg-123',
      deviceFingerprint: 'fp-abc',
      apiBaseUrl: 'http://localhost:5000',
      fetchImpl: async (url, opts) => {
        capturedUrl = url
        capturedBody = JSON.parse(opts.body)
        return makeJsonResponse(200, {
          apiKey: 'k1',
          userId: 'u1',
          callType: 'meetly_meeting',
          callId: 'room-1',
          token: 'tok-1',
          role: 'call_member',
          canCreateCall: false,
          isHost: false,
          capabilities: ['join-call', 'read-call']
        })
      },
      getHeaders: () => ({ 'Content-Type': 'application/json', Authorization: 'Bearer jwt' })
    })

    assert.equal(capturedUrl, 'http://localhost:5000/api/stream/session')
    assert.deepEqual(capturedBody, { meetingId: 'mtg-123', deviceFingerprint: 'fp-abc' })
    assert.equal(session.callType, 'meetly_meeting')
    assert.equal(session.callId, 'room-1')
    assert.equal(session.role, 'call_member')
    assert.equal(session.canCreateCall, false)
  })
})
