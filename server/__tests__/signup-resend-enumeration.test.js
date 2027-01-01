import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import bcrypt from 'bcrypt'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  signup,
  verifyOtp,
  resendOtp,
  SIGNUP_GENERIC_MESSAGE,
  RESEND_OTP_GENERIC_MESSAGE,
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

function createInMemoryDb({ users = [], otpRecords = [], failInsertTable = null } = {}) {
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
          return { data: rows.filter(matches), error: null }
        }
        if (op.type === 'insert') {
          if (failInsertTable === table) {
            return { data: null, error: new Error(`Insert failed on ${table}`) }
          }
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

describe('Meetly AI — Signup & Resend OTP Account Enumeration Fix', () => {
  let db
  let sentEmails

  beforeEach(() => {
    sentEmails = []
    db = createInMemoryDb({
      users: [
        {
          id: 'existing-1',
          email: 'alice@example.com',
          full_name: 'Alice Existing',
          password_hash: 'original-hash'
        }
      ]
    })
    setAuthDependencies({
      db,
      sendOtpEmail: async (email, name, otp, isPasswordReset = false) => {
        sentEmails.push({ email, name, otp, isPasswordReset })
      }
    })
  })

  afterEach(() => {
    resetAuthDependencies()
  })

  it('1, 2, 3, 8 & 11. New and already-registered signups return identical responses; OTP stored/sent only for new email and existing account untouched', async () => {
    const newRes = createMockRes()
    await signup(
      { body: { fullName: '  Bob New  ', email: '  Bob@Example.com  ', password: 'StrongPassword123!' } },
      newRes
    )

    const existingRes = createMockRes()
    await signup(
      { body: { fullName: 'Attacker Name', email: '  ALICE@EXAMPLE.COM ', password: 'OtherPassword123!' } },
      existingRes
    )

    assert.equal(newRes.statusCode, 200)
    assert.equal(existingRes.statusCode, 200)
    assert.deepEqual(newRes.body, { message: SIGNUP_GENERIC_MESSAGE })
    assert.deepEqual(existingRes.body, newRes.body)

    // Only Bob got a pending OTP record and email
    assert.equal(db.state.otp_verifications.length, 1)
    assert.equal(db.state.otp_verifications[0].email, 'bob@example.com')
    assert.equal(db.state.otp_verifications[0].full_name, 'Bob New')
    assert.equal(sentEmails.length, 1)
    assert.equal(sentEmails[0].email, 'bob@example.com')
    assert.equal(sentEmails[0].isPasswordReset, false)
    assert.match(sentEmails[0].otp, /^[1-9]\d{5}$/)
    assert.equal(await bcrypt.compare(sentEmails[0].otp, db.state.otp_verifications[0].otp_hash), true)
    assert.equal(await bcrypt.compare('StrongPassword123!', db.state.otp_verifications[0].password_hash), true)

    const expiryMs = new Date(db.state.otp_verifications[0].expires_at).getTime() - Date.now()
    assert.ok(expiryMs > 4 * 60 * 1000 && expiryMs <= 5 * 60 * 1000 + 1000)

    // Alice's existing account was not modified or duplicated
    assert.equal(db.state.users.length, 1)
    assert.equal(db.state.users[0].full_name, 'Alice Existing')
    assert.equal(db.state.users[0].password_hash, 'original-hash')
  })

  it('4, 5, 6 & 7. Resend OTP returns identical status/body for pending, registered, nonexistent, and PASSWORD_RESET records', async () => {
    // Seed a pending signup for bob@example.com and a PASSWORD_RESET record for reset@example.com
    const signupRes = createMockRes()
    await signup(
      { body: { fullName: 'Bob Pending', email: 'bob@example.com', password: 'Password123!' } },
      signupRes
    )
    const initialOtp = sentEmails[0].otp
    db.state.otp_verifications.push({
      id: 999,
      email: 'reset@example.com',
      full_name: 'PASSWORD_RESET',
      password_hash: '',
      otp_hash: await bcrypt.hash('111222', 10),
      expires_at: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
      verification_attempts: 0
    })
    sentEmails = []

    const pendingRes = createMockRes()
    await resendOtp({ body: { email: '  BOB@Example.com ' } }, pendingRes)

    const registeredRes = createMockRes()
    await resendOtp({ body: { email: 'alice@example.com' } }, registeredRes)

    const missingRes = createMockRes()
    await resendOtp({ body: { email: 'ghost@example.com' } }, missingRes)

    const pwResetRes = createMockRes()
    await resendOtp({ body: { email: 'reset@example.com' } }, pwResetRes)

    assert.equal(pendingRes.statusCode, 200)
    assert.deepEqual(pendingRes.body, { message: RESEND_OTP_GENERIC_MESSAGE })
    assert.equal(registeredRes.statusCode, 200)
    assert.deepEqual(registeredRes.body, pendingRes.body)
    assert.equal(missingRes.statusCode, 200)
    assert.deepEqual(missingRes.body, pendingRes.body)
    assert.equal(pwResetRes.statusCode, 200)
    assert.deepEqual(pwResetRes.body, pendingRes.body)

    // Only Bob received a resent OTP email
    assert.equal(sentEmails.length, 1)
    assert.equal(sentEmails[0].email, 'bob@example.com')
    assert.match(sentEmails[0].otp, /^[1-9]\d{5}$/)
    const bobRecord = db.state.otp_verifications.find((r) => r.email === 'bob@example.com')
    assert.equal(bobRecord.verification_attempts, 0)
    assert.equal(await bcrypt.compare(sentEmails[0].otp, bobRecord.otp_hash), true)
    assert.ok(initialOtp.length === 6)
  })

  it('9 & 10. Existing verifyOtp creates user on valid OTP, rejects expired/over-limit OTPs, and ignores PASSWORD_RESET records', async () => {
    // Valid signup + verify
    await signup(
      { body: { fullName: 'Carol Verify', email: 'carol@example.com', password: 'Password123!' } },
      createMockRes()
    )
    const carolOtp = sentEmails[0].otp

    const verifyRes = createMockRes()
    await verifyOtp({ body: { email: '  CAROL@Example.com ', otp: carolOtp } }, verifyRes)
    assert.equal(verifyRes.statusCode, 200)
    assert.ok(db.state.users.some((u) => u.email === 'carol@example.com'))
    assert.equal(db.state.otp_verifications.length, 0)

    // Missing record
    const missingRes = createMockRes()
    await verifyOtp({ body: { email: 'nobody@example.com', otp: '123456' } }, missingRes)
    assert.equal(missingRes.statusCode, 400)
    assert.deepEqual(missingRes.body, { message: INVALID_OTP_GENERIC_MESSAGE })

    // Expired OTP rejected and deleted (same error body)
    db.state.otp_verifications.push({
      id: 1,
      email: 'exp@example.com',
      full_name: 'Exp User',
      password_hash: 'hash',
      otp_hash: await bcrypt.hash('123456', 10),
      expires_at: new Date(Date.now() - 60 * 1000).toISOString(),
      verification_attempts: 0
    })
    const expRes = createMockRes()
    await verifyOtp({ body: { email: 'exp@example.com', otp: '123456' } }, expRes)
    assert.equal(expRes.statusCode, 400)
    assert.deepEqual(expRes.body, missingRes.body)
    assert.equal(db.state.otp_verifications.length, 0)

    // Wrong OTP increments verification_attempts and returns identical error body
    db.state.otp_verifications.push({
      id: 10,
      email: 'wrong@example.com',
      full_name: 'Wrong User',
      password_hash: 'hash',
      otp_hash: await bcrypt.hash('222333', 10),
      expires_at: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
      verification_attempts: 2
    })
    const wrongRes = createMockRes()
    await verifyOtp({ body: { email: 'wrong@example.com', otp: '000000' } }, wrongRes)
    assert.equal(wrongRes.statusCode, 400)
    assert.deepEqual(wrongRes.body, missingRes.body)
    assert.equal(db.state.otp_verifications.find((r) => r.id === 10).verification_attempts, 3)

    // Attempt limit (>= 5) rejected, returns identical error body, and deletes record
    db.state.otp_verifications.push({
      id: 2,
      email: 'limit@example.com',
      full_name: 'Limit User',
      password_hash: 'hash',
      otp_hash: await bcrypt.hash('654321', 10),
      expires_at: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
      verification_attempts: 5
    })
    const limitRes = createMockRes()
    await verifyOtp({ body: { email: 'limit@example.com', otp: '654321' } }, limitRes)
    assert.equal(limitRes.statusCode, 400)
    assert.deepEqual(limitRes.body, missingRes.body)
    assert.equal(db.state.otp_verifications.some((r) => r.id === 2), false)

    // PASSWORD_RESET record cannot be verified as a signup and returns identical error body
    db.state.otp_verifications.push({
      id: 3,
      email: 'reset@example.com',
      full_name: 'PASSWORD_RESET',
      password_hash: '',
      otp_hash: await bcrypt.hash('999888', 10),
      expires_at: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
      verification_attempts: 0
    })
    const resetRecordRes = createMockRes()
    await verifyOtp({ body: { email: 'reset@example.com', otp: '999888' } }, resetRecordRes)
    assert.equal(resetRecordRes.statusCode, 400)
    assert.deepEqual(resetRecordRes.body, missingRes.body)
    assert.equal(db.state.users.some((u) => u.email === 'reset@example.com'), false)
  })

  it('12. Existing signup and resend-otp rate limiters remain configured', () => {
    const authRoutesSrc = fs.readFileSync(path.join(repoRoot, 'server/routes/auth.js'), 'utf8')
    assert.match(authRoutesSrc, /signupLimiter\s*=\s*rateLimit\(\{\s*windowMs:\s*60\s*\*\s*1000,\s*max:\s*5/)
    assert.match(authRoutesSrc, /resendOtpLimiter\s*=\s*rateLimit\(\{\s*windowMs:\s*60\s*\*\s*1000,\s*max:\s*1/)
    assert.match(authRoutesSrc, /router\.post\('\/signup',\s*signupLimiter,\s*signup\)/)
    assert.match(authRoutesSrc, /router\.post\('\/resend-otp',\s*resendOtpLimiter,\s*resendOtp\)/)
  })

  it('13. Frontend Register, VerifyOtp, and ResetPassword pages use generic messages and ResetPassword resends via forgotPassword()', () => {
    const registerSrc = fs.readFileSync(path.join(repoRoot, 'src/pages/Register.jsx'), 'utf8')
    const verifySrc = fs.readFileSync(path.join(repoRoot, 'src/pages/VerifyOtp.jsx'), 'utf8')
    const resetSrc = fs.readFileSync(path.join(repoRoot, 'src/pages/ResetPassword.jsx'), 'utf8')

    assert.ok(registerSrc.includes(SIGNUP_GENERIC_MESSAGE))
    assert.ok(!registerSrc.includes('Verification code sent to your email!'))
    assert.ok(verifySrc.includes(RESEND_OTP_GENERIC_MESSAGE))
    assert.ok(!verifySrc.includes('We sent a verification code to'))
    assert.ok(resetSrc.includes('await forgotPassword(email)'))
    assert.ok(!resetSrc.includes('resendOtp'))
    assert.ok(resetSrc.includes(FORGOT_PASSWORD_GENERIC_MESSAGE))
  })

  it('14. Email delivery failures return generic 200; DB insert failures return 500; invalid inputs return 400', async () => {
    setAuthDependencies({
      db,
      sendOtpEmail: async () => {
        throw new Error('SMTP unavailable')
      }
    })

    const signupEmailFail = createMockRes()
    await signup(
      { body: { fullName: 'Dave', email: 'dave@example.com', password: 'Password123!' } },
      signupEmailFail
    )
    assert.equal(signupEmailFail.statusCode, 200)
    assert.deepEqual(signupEmailFail.body, { message: SIGNUP_GENERIC_MESSAGE })

    const resendEmailFail = createMockRes()
    await resendOtp({ body: { email: 'dave@example.com' } }, resendEmailFail)
    assert.equal(resendEmailFail.statusCode, 200)
    assert.deepEqual(resendEmailFail.body, { message: RESEND_OTP_GENERIC_MESSAGE })

    // Invalid inputs preserve 400 validation errors
    const badSignup = createMockRes()
    await signup({ body: { fullName: '   ', email: 'dave@example.com', password: 'pw' } }, badSignup)
    assert.equal(badSignup.statusCode, 400)

    const badResend = createMockRes()
    await resendOtp({ body: { email: '   ' } }, badResend)
    assert.equal(badResend.statusCode, 400)

    // Database insert failure returns 500
    const failingDb = createInMemoryDb({ failInsertTable: 'otp_verifications' })
    setAuthDependencies({ db: failingDb })
    const dbFailRes = createMockRes()
    await signup(
      { body: { fullName: 'Eve', email: 'eve@example.com', password: 'Password123!' } },
      dbFailRes
    )
    assert.equal(dbFailRes.statusCode, 500)
  })
})
