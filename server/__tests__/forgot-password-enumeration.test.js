import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import bcrypt from 'bcrypt'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  forgotPassword,
  resetPassword,
  FORGOT_PASSWORD_GENERIC_MESSAGE,
  INVALID_OTP_GENERIC_MESSAGE,
  setAuthDependencies,
  resetAuthDependencies
} from '../controllers/authController.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '../..')

function createMockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code
      return this
    },
    json(payload) {
      this.body = payload
      return this
    }
  }
}

function createInMemoryDb({ users = [], otpRecords = [] } = {}) {
  const state = {
    users: users.map((u) => ({ ...u })),
    otp_verifications: otpRecords.map((r) => ({ ...r }))
  }
  let nextId = 100

  const db = {
    state,
    from(table) {
      const filters = []
      const op = { type: 'select', payload: null }

      const matches = (row) =>
        filters.every(({ kind, col, val }) => {
          if (kind === 'eq') return row[col] === val
          if (kind === 'lt') return String(row[col]) < String(val)
          return true
        })

      const execute = async () => {
        const rows = state[table] || []
        if (op.type === 'select') {
          const found = rows.filter(matches)
          return { data: found, error: null }
        }
        if (op.type === 'insert') {
          const inserted = op.payload.map((item) => ({ id: nextId++, ...item }))
          rows.push(...inserted)
          return { data: inserted, error: null }
        }
        if (op.type === 'update') {
          const updated = []
          for (const row of rows) {
            if (matches(row)) {
              Object.assign(row, op.payload)
              updated.push(row)
            }
          }
          return { data: updated, error: null }
        }
        if (op.type === 'delete') {
          state[table] = rows.filter((row) => !matches(row))
          return { data: null, error: null }
        }
        return { data: null, error: null }
      }

      const builder = {
        select() {
          op.type = 'select'
          return builder
        },
        insert(payload) {
          op.type = 'insert'
          op.payload = payload
          return builder
        },
        update(payload) {
          op.type = 'update'
          op.payload = payload
          return builder
        },
        delete() {
          op.type = 'delete'
          return builder
        },
        eq(col, val) {
          filters.push({ kind: 'eq', col, val })
          return builder
        },
        lt(col, val) {
          filters.push({ kind: 'lt', col, val })
          return builder
        },
        async maybeSingle() {
          const { data, error } = await execute()
          return { data: data?.[0] || null, error }
        },
        then(resolve, reject) {
          return execute().then(resolve, reject)
        }
      }

      return builder
    }
  }

  return db
}

describe('Meetly AI — Forgot Password Account Enumeration Fix', () => {
  let db
  let sentEmails

  beforeEach(() => {
    sentEmails = []
    db = createInMemoryDb({
      users: [
        {
          id: 'user-1',
          email: 'alice@example.com',
          full_name: 'Alice Example',
          password_hash: 'old-hash'
        }
      ]
    })
    setAuthDependencies({
      db,
      sendOtpEmail: async (email, name, otp, isPasswordReset) => {
        sentEmails.push({ email, name, otp, isPasswordReset })
      }
    })
  })

  afterEach(() => {
    resetAuthDependencies()
  })

  it('1 & 2. Registered and unregistered emails return identical status and response body', async () => {
    const regRes = createMockRes()
    await forgotPassword({ body: { email: '  Alice@Example.com  ' } }, regRes)

    const unregRes = createMockRes()
    await forgotPassword({ body: { email: 'nobody@example.com' } }, unregRes)

    assert.equal(regRes.statusCode, 200)
    assert.equal(unregRes.statusCode, 200)
    assert.deepEqual(regRes.body, { message: FORGOT_PASSWORD_GENERIC_MESSAGE })
    assert.deepEqual(unregRes.body, regRes.body)
  })

  it('3 & 4. OTP is generated, hashed, stored, and emailed only for existing accounts', async () => {
    const unregRes = createMockRes()
    await forgotPassword({ body: { email: 'ghost@example.com' } }, unregRes)

    assert.equal(db.state.otp_verifications.length, 0)
    assert.equal(sentEmails.length, 0)

    const regRes = createMockRes()
    await forgotPassword({ body: { email: 'alice@example.com' } }, regRes)

    assert.equal(db.state.otp_verifications.length, 1)
    assert.equal(sentEmails.length, 1)

    const stored = db.state.otp_verifications[0]
    const email = sentEmails[0]
    assert.equal(stored.email, 'alice@example.com')
    assert.equal(stored.full_name, 'PASSWORD_RESET')
    assert.equal(stored.password_hash, '')
    assert.equal(stored.verification_attempts, 0)
    assert.match(email.otp, /^[1-9]\d{5}$/)
    assert.equal(email.isPasswordReset, true)
    assert.notEqual(stored.otp_hash, email.otp)
    assert.equal(await bcrypt.compare(email.otp, stored.otp_hash), true)

    const expiryMs = new Date(stored.expires_at).getTime() - Date.now()
    assert.ok(expiryMs > 4 * 60 * 1000 && expiryMs <= 5 * 60 * 1000 + 1000)
  })

  it('5. Existing resetPassword flow verifies OTP and updates user password', async () => {
    const forgotRes = createMockRes()
    await forgotPassword({ body: { email: 'alice@example.com' } }, forgotRes)
    const { otp } = sentEmails[0]

    const resetRes = createMockRes()
    await resetPassword(
      { body: { email: 'Alice@Example.com', otp, newPassword: 'NewStrongPassword123!' } },
      resetRes
    )

    assert.equal(resetRes.statusCode, 200)
    assert.equal(db.state.otp_verifications.length, 0)
    const updatedUser = db.state.users.find((u) => u.email === 'alice@example.com')
    assert.equal(await bcrypt.compare('NewStrongPassword123!', updatedUser.password_hash), true)
  })

  it('6. Expired, missing, wrong, ineligible, and exhausted OTPs receive identical error status and body in resetPassword()', async () => {
    // Missing record
    const missingRes = createMockRes()
    await resetPassword(
      { body: { email: 'missing@example.com', otp: '123456', newPassword: 'NewPassword123!' } },
      missingRes
    )
    assert.equal(missingRes.statusCode, 400)
    assert.deepEqual(missingRes.body, { message: INVALID_OTP_GENERIC_MESSAGE })

    // Expired record (deleted)
    const expiredOtpHash = await bcrypt.hash('123456', 10)
    db.state.otp_verifications.push({
      id: 1,
      email: 'alice@example.com',
      full_name: 'PASSWORD_RESET',
      password_hash: '',
      otp_hash: expiredOtpHash,
      expires_at: new Date(Date.now() - 60 * 1000).toISOString(),
      verification_attempts: 0
    })
    const expiredRes = createMockRes()
    await resetPassword(
      { body: { email: 'alice@example.com', otp: '123456', newPassword: 'NewPassword123!' } },
      expiredRes
    )
    assert.equal(expiredRes.statusCode, 400)
    assert.deepEqual(expiredRes.body, missingRes.body)
    assert.equal(db.state.otp_verifications.length, 0)

    // Wrong OTP (increments verification_attempts)
    const validOtpHash = await bcrypt.hash('654321', 10)
    db.state.otp_verifications.push({
      id: 2,
      email: 'alice@example.com',
      full_name: 'PASSWORD_RESET',
      password_hash: '',
      otp_hash: validOtpHash,
      expires_at: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
      verification_attempts: 1
    })
    const wrongRes = createMockRes()
    await resetPassword(
      { body: { email: 'alice@example.com', otp: '000000', newPassword: 'NewPassword123!' } },
      wrongRes
    )
    assert.equal(wrongRes.statusCode, 400)
    assert.deepEqual(wrongRes.body, missingRes.body)
    assert.equal(db.state.otp_verifications[0].verification_attempts, 2)

    // Ineligible record (signup record cannot be used for resetPassword)
    db.state.otp_verifications.push({
      id: 3,
      email: 'signup@example.com',
      full_name: 'Signup User',
      password_hash: 'pw-hash',
      otp_hash: validOtpHash,
      expires_at: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
      verification_attempts: 0
    })
    const ineligibleRes = createMockRes()
    await resetPassword(
      { body: { email: 'signup@example.com', otp: '654321', newPassword: 'NewPassword123!' } },
      ineligibleRes
    )
    assert.equal(ineligibleRes.statusCode, 400)
    assert.deepEqual(ineligibleRes.body, missingRes.body)
  })

  it('7. Attempt limits (>= 5) remain enforced, return generic error, and delete the OTP record', async () => {
    const otpHash = await bcrypt.hash('654321', 10)
    db.state.otp_verifications.push({
      id: 2,
      email: 'alice@example.com',
      full_name: 'PASSWORD_RESET',
      password_hash: '',
      otp_hash: otpHash,
      expires_at: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
      verification_attempts: 5
    })

    const res = createMockRes()
    await resetPassword(
      { body: { email: 'alice@example.com', otp: '654321', newPassword: 'NewPassword123!' } },
      res
    )

    assert.equal(res.statusCode, 400)
    assert.deepEqual(res.body, { message: INVALID_OTP_GENERIC_MESSAGE })
    assert.equal(db.state.otp_verifications.length, 0)
  })

  it('8. Email delivery failure does not reveal account existence', async () => {
    setAuthDependencies({
      db,
      sendOtpEmail: async () => {
        throw new Error('SMTP connection timeout')
      }
    })

    const regRes = createMockRes()
    await forgotPassword({ body: { email: 'alice@example.com' } }, regRes)

    const unregRes = createMockRes()
    await forgotPassword({ body: { email: 'nobody@example.com' } }, unregRes)

    assert.equal(regRes.statusCode, 200)
    assert.equal(unregRes.statusCode, 200)
    assert.deepEqual(regRes.body, { message: FORGOT_PASSWORD_GENERIC_MESSAGE })
    assert.deepEqual(unregRes.body, regRes.body)
  })

  it('9. Existing forgot-password rate limiter remains configured on the route', () => {
    const authRoutesSrc = fs.readFileSync(path.join(repoRoot, 'server/routes/auth.js'), 'utf8')
    assert.match(authRoutesSrc, /forgotPasswordLimiter\s*=\s*rateLimit\(\{\s*windowMs:\s*60\s*\*\s*1000,\s*max:\s*3/)
    assert.match(authRoutesSrc, /router\.post\('\/forgot-password',\s*forgotPasswordLimiter,\s*forgotPassword\)/)
  })

  it('10. Missing or blank email still returns HTTP 400', async () => {
    const res = createMockRes()
    await forgotPassword({ body: { email: '   ' } }, res)
    assert.equal(res.statusCode, 400)
    assert.deepEqual(res.body, { message: 'Email address is required.' })
  })
})
