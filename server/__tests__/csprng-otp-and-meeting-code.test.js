import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '../..')

describe('Meetly AI — CSPRNG OTP & Meeting Code Generation', () => {
  it('1. authController uses crypto.randomInt(100000, 1000000) for all 3 OTP paths and removes Math.random()', () => {
    const src = fs.readFileSync(path.join(repoRoot, 'server/controllers/authController.js'), 'utf8')
    assert.equal(src.includes('Math.random('), false, 'authController.js must not use Math.random()')

    const matches = src.match(/crypto\.randomInt\(100000,\s*1000000\)\.toString\(\)/g) || []
    assert.equal(matches.length, 3, 'Expected crypto.randomInt OTP generation in signup, resendOtp, and forgotPassword')

    for (let i = 0; i < 100; i++) {
      const otp = crypto.randomInt(100000, 1000000).toString()
      assert.match(otp, /^[1-9]\d{5}$/)
    }
  })

  it('2. meetingController uses crypto.randomInt(0, chars.length) for 8-char uppercase alphanumeric meeting codes and removes Math.random()', () => {
    const src = fs.readFileSync(path.join(repoRoot, 'server/controllers/meetingController.js'), 'utf8')
    assert.equal(src.includes('Math.random('), false, 'meetingController.js must not use Math.random()')
    assert.ok(src.includes('chars.charAt(crypto.randomInt(0, chars.length))'))
    assert.ok(src.includes("const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'"))
    assert.ok(src.includes('while (attempts < 10)'))

    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
    for (let i = 0; i < 50; i++) {
      let code = ''
      for (let j = 0; j < 8; j++) {
        code += chars.charAt(crypto.randomInt(0, chars.length))
      }
      assert.match(code, /^[A-Z0-9]{8}$/)
    }
  })
})
