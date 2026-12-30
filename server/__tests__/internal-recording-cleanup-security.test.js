import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { requireInternalSecret } from '../middleware/internalAuth.js'

const makeRes = () => {
  const res = {
    statusCode: 200,
    body: null,
    status(c) { this.statusCode = c; return this },
    json(b) { this.body = b; return this }
  }
  return res
}

describe('Meetly AI — Internal Recording Cleanup Authorization Suite', () => {
  it('1. Fails closed with 503 when INTERNAL_API_SECRET is not configured', () => {
    const orig = process.env.INTERNAL_API_SECRET
    delete process.env.INTERNAL_API_SECRET
    try {
      let called = false
      const res = makeRes()
      requireInternalSecret({ headers: { 'x-internal-secret': 'anything' } }, res, () => { called = true })
      assert.equal(called, false)
      assert.equal(res.statusCode, 503)
    } finally {
      if (orig !== undefined) process.env.INTERNAL_API_SECRET = orig
      else delete process.env.INTERNAL_API_SECRET
    }
  })

  it('2. Rejects ordinary authenticated users lacking or supplying a wrong internal secret', () => {
    const orig = process.env.INTERNAL_API_SECRET
    process.env.INTERNAL_API_SECRET = 'super-internal-secret-value-999'
    try {
      // Missing header (even with req.user set by authenticateToken)
      let called1 = false
      const res1 = makeRes()
      requireInternalSecret({ user: { id: 'ordinary-user' }, headers: {} }, res1, () => { called1 = true })
      assert.equal(called1, false)
      assert.equal(res1.statusCode, 403)

      // Wrong secret
      let called2 = false
      const res2 = makeRes()
      requireInternalSecret(
        { user: { id: 'ordinary-user' }, headers: { 'x-internal-secret': 'wrong-secret' } },
        res2,
        () => { called2 = true }
      )
      assert.equal(called2, false)
      assert.equal(res2.statusCode, 403)
    } finally {
      if (orig !== undefined) process.env.INTERNAL_API_SECRET = orig
      else delete process.env.INTERNAL_API_SECRET
    }
  })

  it('3. Allows legitimate internal caller with exact matching secret', () => {
    const orig = process.env.INTERNAL_API_SECRET
    process.env.INTERNAL_API_SECRET = 'super-internal-secret-value-999'
    try {
      let called = false
      const res = makeRes()
      requireInternalSecret(
        { headers: { 'x-internal-secret': 'super-internal-secret-value-999' } },
        res,
        () => { called = true }
      )
      assert.equal(called, true)
      assert.equal(res.statusCode, 200)
    } finally {
      if (orig !== undefined) process.env.INTERNAL_API_SECRET = orig
      else delete process.env.INTERNAL_API_SECRET
    }
  })
})
