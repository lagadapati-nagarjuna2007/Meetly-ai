import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'
import streamRoutes from '../routes/stream.js'
import { createStreamTokenHandler } from '../controllers/streamController.js'
import {
  getStreamConfig,
  isStreamConfigured,
  getStreamClient,
  resetStreamClientCache,
  normalizeStreamUserId,
  upsertStreamUser,
  generateStreamUserToken
} from '../config/streamVideo.js'

const TEST_API_KEY = 'test_stream_api_key_abc123'
const TEST_API_SECRET = 'super_secret_stream_key_xyz987_do_not_leak'
const TEST_JWT_SECRET = 'test_meetly_jwt_secret_for_stream_tests'

const withEnv = async (envUpdates, fn) => {
  const backup = {}
  for (const key of Object.keys(envUpdates)) {
    backup[key] = process.env[key]
    if (envUpdates[key] === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = envUpdates[key]
    }
  }
  try {
    return await fn()
  } finally {
    for (const key of Object.keys(envUpdates)) {
      if (backup[key] === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = backup[key]
      }
    }
  }
}

const createTestApp = (customRouter = streamRoutes) => {
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/stream', customRouter)
  return app
}

const sendRequest = (server, { method = 'POST', path = '/api/stream/token', headers = {}, body = undefined } = {}) => {
  return new Promise((resolve, reject) => {
    const addr = server.address()
    const payload = body !== undefined ? JSON.stringify(body) : null
    const reqHeaders = { ...headers }
    if (payload !== null) {
      reqHeaders['Content-Type'] = 'application/json'
      reqHeaders['Content-Length'] = Buffer.byteLength(payload)
    }

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: addr.port,
        path,
        method,
        headers: reqHeaders
      },
      (res) => {
        let raw = ''
        res.on('data', (chunk) => (raw += chunk))
        res.on('end', () => {
          let json = null
          try {
            json = raw ? JSON.parse(raw) : null
          } catch {
            // keep json null
          }
          resolve({ status: res.statusCode, headers: res.headers, raw, json })
        })
      }
    )

    req.on('error', reject)
    if (payload !== null) req.write(payload)
    req.end()
  })
}

const startServer = (app) =>
  new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server))
  })

const stopServer = (server) =>
  new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()))
  })

describe('Meetly AI — Stream Video Backend Integration Tests', () => {
  beforeEach(() => {
    resetStreamClientCache()
  })

  afterEach(() => {
    resetStreamClientCache()
  })

  it('1. Initializes Stream configuration and caches StreamClient cleanly', async () => {
    await withEnv(
      {
        STREAM_API_KEY: TEST_API_KEY,
        STREAM_API_SECRET: TEST_API_SECRET
      },
      () => {
        assert.equal(isStreamConfigured(), true)

        const config = getStreamConfig()
        assert.equal(config.apiKey, TEST_API_KEY)
        assert.equal(config.apiSecret, TEST_API_SECRET)

        const clientA = getStreamClient()
        const clientB = getStreamClient()
        assert.strictEqual(clientA, clientB, 'Default StreamClient should be reused')
        assert.equal(clientA.apiKey, TEST_API_KEY)

        // Changing API key invalidates cache
        process.env.STREAM_API_KEY = 'rotated_stream_api_key'
        const clientC = getStreamClient()
        assert.notStrictEqual(clientC, clientA, 'StreamClient should re-initialize when credentials change')
        assert.equal(clientC.apiKey, 'rotated_stream_api_key')
      }
    )
  })

  it('2. Generates a valid Stream user JWT token and ignores client-supplied userId', async () => {
    await withEnv(
      {
        STREAM_API_KEY: TEST_API_KEY,
        STREAM_API_SECRET: TEST_API_SECRET,
        JWT_SECRET: TEST_JWT_SECRET
      },
      async () => {
        const verifiedUserId = 'supabase-user-uuid-1111'
        const spoofedUserId = 'attacker-supplied-user-9999'

        // Unit check on generateStreamUserToken
        const beforeSec = Math.floor(Date.now() / 1000)
        const directToken = generateStreamUserToken(verifiedUserId, { validityInSeconds: 1800 })
        const afterSec = Math.floor(Date.now() / 1000)
        const decodedDirect = jwt.verify(directToken, TEST_API_SECRET)
        assert.equal(decodedDirect.user_id, verifiedUserId)
        // iat is backdated 60s for clock-skew leeway; exp preserves full 1800s validity from now
        assert.ok(decodedDirect.iat >= beforeSec - 60 && decodedDirect.iat <= afterSec - 60)
        assert.ok(decodedDirect.exp >= beforeSec + 1800 && decodedDirect.exp <= afterSec + 1800)
        assert.equal(decodedDirect.exp - decodedDirect.iat, 1860)

        // HTTP endpoint check
        const meetlyJwt = jwt.sign({ id: verifiedUserId, email: 'alice@meetly.ai' }, TEST_JWT_SECRET, {
          expiresIn: '1h'
        })
        const server = await startServer(createTestApp())
        try {
          const res = await sendRequest(server, {
            headers: { Authorization: `Bearer ${meetlyJwt}` },
            body: { userId: spoofedUserId, user_id: spoofedUserId }
          })

          assert.equal(res.status, 200)
          assert.deepEqual(Object.keys(res.json).sort(), ['apiKey', 'token', 'userId'])
          assert.equal(res.json.apiKey, TEST_API_KEY)
          assert.equal(res.json.userId, verifiedUserId)
          assert.notEqual(res.json.userId, spoofedUserId)

          const decoded = jwt.verify(res.json.token, TEST_API_SECRET)
          assert.equal(decoded.user_id, verifiedUserId)
        } finally {
          await stopServer(server)
        }
      }
    )
  })

  it('3. Rejects unauthenticated, expired, and malformed JWT requests', async () => {
    await withEnv(
      {
        STREAM_API_KEY: TEST_API_KEY,
        STREAM_API_SECRET: TEST_API_SECRET,
        JWT_SECRET: TEST_JWT_SECRET
      },
      async () => {
        const server = await startServer(createTestApp())
        try {
          // Missing Authorization header and cookie
          const noAuth = await sendRequest(server)
          assert.equal(noAuth.status, 401)
          assert.equal(noAuth.json.token, undefined)

          // Invalid signature / malformed token
          const badToken = await sendRequest(server, {
            headers: { Authorization: 'Bearer not-a-valid-jwt' }
          })
          assert.equal(badToken.status, 403)
          assert.equal(badToken.json.token, undefined)

          // Expired JWT
          const expiredJwt = jwt.sign({ id: 'user-123' }, TEST_JWT_SECRET, { expiresIn: -10 })
          const expiredRes = await sendRequest(server, {
            headers: { Authorization: `Bearer ${expiredJwt}` }
          })
          assert.equal(expiredRes.status, 403)
          assert.equal(expiredRes.json.token, undefined)
        } finally {
          await stopServer(server)
        }
      }
    )
  })

  it('4. Rejects invalid user identities in both service helpers and API endpoint', async () => {
    for (const invalidId of ['', '   ', null, undefined, 12345, {}]) {
      assert.throws(
        () => normalizeStreamUserId(invalidId),
        (err) => err.code === 'INVALID_USER_ID' && err.status === 400
      )
      assert.throws(
        () => generateStreamUserToken(invalidId, { configOverrides: { apiKey: TEST_API_KEY, apiSecret: TEST_API_SECRET } }),
        (err) => err.code === 'INVALID_USER_ID'
      )
      await assert.rejects(
        () => upsertStreamUser({ id: invalidId }, { client: { upsertUsers: async () => ({}) } }),
        (err) => err.code === 'INVALID_USER_ID'
      )
    }

    await withEnv(
      {
        STREAM_API_KEY: TEST_API_KEY,
        STREAM_API_SECRET: TEST_API_SECRET,
        JWT_SECRET: TEST_JWT_SECRET
      },
      async () => {
        const jwtWithoutId = jwt.sign({ email: 'noid@meetly.ai' }, TEST_JWT_SECRET, { expiresIn: '1h' })
        const jwtEmptyId = jwt.sign({ id: '   ', email: 'empty@meetly.ai' }, TEST_JWT_SECRET, { expiresIn: '1h' })
        const server = await startServer(createTestApp())
        try {
          const resMissing = await sendRequest(server, {
            headers: { Authorization: `Bearer ${jwtWithoutId}` }
          })
          assert.equal(resMissing.status, 401)
          assert.equal(resMissing.json.token, undefined)

          const resEmpty = await sendRequest(server, {
            headers: { Authorization: `Bearer ${jwtEmptyId}` }
          })
          assert.equal(resEmpty.status, 401)
          assert.equal(resEmpty.json.token, undefined)
        } finally {
          await stopServer(server)
        }
      }
    )
  })

  it('5. Handles missing Stream credentials gracefully without crashing', async () => {
    await withEnv(
      {
        STREAM_API_KEY: undefined,
        STREAM_API_SECRET: undefined,
        JWT_SECRET: TEST_JWT_SECRET
      },
      async () => {
        assert.equal(isStreamConfigured(), false)

        assert.throws(
          () => getStreamConfig(),
          (err) => {
            assert.equal(err.code, 'STREAM_CONFIG_MISSING')
            assert.equal(err.status, 503)
            assert.ok(err.message.includes('STREAM_API_KEY'))
            assert.ok(err.message.includes('STREAM_API_SECRET'))
            return true
          }
        )

        assert.throws(
          () => getStreamConfig({ apiKey: TEST_API_KEY, apiSecret: '' }),
          (err) => err.code === 'STREAM_CONFIG_MISSING' && err.message.includes('STREAM_API_SECRET') && !err.message.includes(TEST_API_KEY)
        )

        const meetlyJwt = jwt.sign({ id: 'user-missing-creds' }, TEST_JWT_SECRET, { expiresIn: '1h' })
        const server = await startServer(createTestApp())
        try {
          const res = await sendRequest(server, {
            headers: { Authorization: `Bearer ${meetlyJwt}` }
          })
          assert.equal(res.status, 503)
          assert.equal(res.json.message, 'Stream Video service is not configured.')
          assert.equal(res.json.token, undefined)
        } finally {
          await stopServer(server)
        }
      }
    )
  })

  it('6. Wraps Stream SDK errors safely in service helpers and HTTP handler', async () => {
    const failingClient = {
      generateUserToken: () => {
        throw new Error(`SDK failure with secret ${TEST_API_SECRET}`)
      },
      upsertUsers: async () => {
        throw new Error('Stream API unavailable')
      }
    }

    assert.throws(
      () => generateStreamUserToken('user-1', { client: failingClient }),
      (err) => {
        assert.equal(err.code, 'STREAM_TOKEN_ERROR')
        assert.equal(err.status, 500)
        assert.ok(!err.message.includes(TEST_API_SECRET), 'Wrapped error must not leak API secret')
        return true
      }
    )

    await assert.rejects(
      () => upsertStreamUser({ id: 'user-1', name: 'Alice' }, { client: failingClient }),
      (err) => err.code === 'STREAM_UPSERT_ERROR' && err.message.includes('Stream API unavailable')
    )

    // Verify upsertUsers payload shape on success
    let capturedUsers = null
    const okClient = {
      upsertUsers: async (users) => {
        capturedUsers = users
        return { users: {} }
      }
    }
    await upsertStreamUser({ id: '  user-42  ', name: '  Alice  ', role: 'user' }, { client: okClient })
    assert.deepEqual(capturedUsers, [{ id: 'user-42', name: 'Alice', role: 'user' }])

    // Controller error handling test
    const router = express.Router()
    router.post(
      '/token',
      (req, res, next) => {
        req.user = { id: 'user-sdk-error' }
        next()
      },
      createStreamTokenHandler({
        getConfig: () => ({ apiKey: TEST_API_KEY, apiSecret: TEST_API_SECRET }),
        generateToken: () => {
          throw new Error(`boom ${TEST_API_SECRET}`)
        }
      })
    )

    const server = await startServer(createTestApp(router))
    try {
      const res = await sendRequest(server)
      assert.equal(res.status, 500)
      assert.equal(res.json.message, 'Failed to generate Stream video token.')
      assert.ok(!res.raw.includes(TEST_API_SECRET))
    } finally {
      await stopServer(server)
    }
  })

  it('7. Never exposes STREAM_API_SECRET in API responses', async () => {
    await withEnv(
      {
        STREAM_API_KEY: TEST_API_KEY,
        STREAM_API_SECRET: TEST_API_SECRET,
        JWT_SECRET: TEST_JWT_SECRET
      },
      async () => {
        const meetlyJwt = jwt.sign({ id: 'user-secret-check' }, TEST_JWT_SECRET, { expiresIn: '1h' })
        const server = await startServer(createTestApp())
        try {
          const res = await sendRequest(server, {
            headers: { Authorization: `Bearer ${meetlyJwt}` }
          })

          assert.equal(res.status, 200)
          assert.ok(!res.raw.includes(TEST_API_SECRET), 'Raw response body must not contain API secret')
          assert.equal('apiSecret' in res.json, false)
          assert.equal('secret' in res.json, false)
          assert.equal('STREAM_API_SECRET' in res.json, false)
        } finally {
          await stopServer(server)
        }
      }
    )
  })

  it('8. Backdates JWT iat by 60 seconds and preserves full validity from now without caching', () => {
    const before = Math.floor(Date.now() / 1000)
    const token1 = generateStreamUserToken('clock-skew-user', {
      validityInSeconds: 3600,
      configOverrides: { apiKey: TEST_API_KEY, apiSecret: TEST_API_SECRET }
    })
    const after = Math.floor(Date.now() / 1000)

    const decoded = jwt.verify(token1, TEST_API_SECRET)
    assert.equal(decoded.user_id, 'clock-skew-user')
    assert.ok(decoded.iat >= before - 60 && decoded.iat <= after - 60, `Expected iat ~ now-60, got ${decoded.iat}`)
    assert.ok(decoded.exp >= before + 3600 && decoded.exp <= after + 3600, `Expected exp ~ now+3600, got ${decoded.exp}`)
    assert.equal(decoded.exp - decoded.iat, 3660)

    // Ensure fresh token generation (no caching)
    const token2 = generateStreamUserToken('other-user', {
      validityInSeconds: 3600,
      configOverrides: { apiKey: TEST_API_KEY, apiSecret: TEST_API_SECRET }
    })
    assert.notEqual(token1, token2)
    assert.equal(jwt.verify(token2, TEST_API_SECRET).user_id, 'other-user')
  })
})
