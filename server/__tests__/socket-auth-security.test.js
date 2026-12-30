import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import jwt from 'jsonwebtoken'
import { extractSocketAuthUser, resolveVerifiedSocketUserId } from '../server.js'

const TEST_SECRET = 'socket_auth_test_secret_12345'

describe('Meetly AI — Socket.IO Verified Identity Security Suite', () => {
  it('1. Rejects missing or invalid JWT even when client claims a userId', () => {
    const orig = process.env.JWT_SECRET
    process.env.JWT_SECRET = TEST_SECRET
    try {
      const noTokenSocket = { handshake: { auth: {}, headers: {} } }
      assert.equal(resolveVerifiedSocketUserId(noTokenSocket), null)

      const forgedSocket = {
        handshake: {
          auth: { token: 'not-a-valid-jwt' },
          headers: {}
        }
      }
      assert.equal(resolveVerifiedSocketUserId(forgedSocket), null)

      const expiredJwt = jwt.sign({ id: 'victim-uuid' }, TEST_SECRET, { expiresIn: -10 })
      const expiredSocket = {
        handshake: {
          auth: { token: expiredJwt },
          headers: {}
        }
      }
      assert.equal(resolveVerifiedSocketUserId(expiredSocket), null)
      assert.equal(extractSocketAuthUser(expiredSocket).authenticated, false)
    } finally {
      if (orig !== undefined) process.env.JWT_SECRET = orig
      else delete process.env.JWT_SECRET
    }
  })

  it('2. Accepts valid JWT from handshake auth, Authorization header, or meetly_token cookie', () => {
    const orig = process.env.JWT_SECRET
    process.env.JWT_SECRET = TEST_SECRET
    try {
      const validJwt = jwt.sign({ id: 'real-user-123', email: 'real@meetly.ai' }, TEST_SECRET, { expiresIn: '1h' })

      assert.equal(
        resolveVerifiedSocketUserId({ handshake: { auth: { token: validJwt }, headers: {} } }),
        'real-user-123'
      )
      assert.equal(
        resolveVerifiedSocketUserId({
          handshake: { auth: {}, headers: { authorization: `Bearer ${validJwt}` } }
        }),
        'real-user-123'
      )
      assert.equal(
        resolveVerifiedSocketUserId({
          handshake: { auth: {}, headers: { cookie: `other=1; meetly_token=${encodeURIComponent(validJwt)}` } }
        }),
        'real-user-123'
      )
    } finally {
      if (orig !== undefined) process.env.JWT_SECRET = orig
      else delete process.env.JWT_SECRET
    }
  })
})
