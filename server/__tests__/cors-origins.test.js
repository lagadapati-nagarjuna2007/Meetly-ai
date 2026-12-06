import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { resolveAllowedOrigins, isOriginAllowed, normalizeCorsOrigin } from '../server.js'

describe('CORS Explicit Origin Allowlist (CORS_ALLOWED_ORIGINS)', () => {
  it('1. Staging origin is accepted and trailing slash / whitespace are normalized', () => {
    const allowed = resolveAllowedOrigins('  https://meetly-staging.netlify.app/  ')
    assert.deepEqual(allowed, ['https://meetly-staging.netlify.app'])
    assert.equal(isOriginAllowed('https://meetly-staging.netlify.app', allowed), true)
    assert.equal(isOriginAllowed('https://meetly-staging.netlify.app/', allowed), true)
  })

  it('2. Unlisted origin (including production origin when staging-only is set) is rejected', () => {
    const allowed = resolveAllowedOrigins('https://meetly-staging.netlify.app')
    assert.equal(isOriginAllowed('https://evil.example.com', allowed), false)
    assert.equal(isOriginAllowed('https://meetly-ai-platform.netlify.app', allowed), false)
  })

  it('3. Multiple configured comma-separated origins are accepted', () => {
    const allowed = resolveAllowedOrigins(
      'https://meetly-staging.netlify.app, http://localhost:5173/'
    )
    assert.deepEqual(allowed, ['https://meetly-staging.netlify.app', 'http://localhost:5173'])
    assert.equal(isOriginAllowed('https://meetly-staging.netlify.app', allowed), true)
    assert.equal(isOriginAllowed('http://localhost:5173', allowed), true)
    assert.equal(isOriginAllowed('https://other.netlify.app', allowed), false)
  })

  it('4. Wildcard (*) and invalid origins are rejected', () => {
    assert.equal(normalizeCorsOrigin('*'), null)
    assert.equal(normalizeCorsOrigin('https://*.netlify.app'), null)
    assert.equal(normalizeCorsOrigin('not-a-url'), null)
    assert.equal(normalizeCorsOrigin('ftp://files.example.com'), null)

    const allowedOnlyWildcard = resolveAllowedOrigins('*, invalid-url')
    assert.deepEqual(allowedOnlyWildcard, [])
    assert.equal(isOriginAllowed('https://meetly-staging.netlify.app', allowedOnlyWildcard), false)
  })

  it('5. Existing defaults are preserved when CORS_ALLOWED_ORIGINS is absent or empty', () => {
    const fromUndefined = resolveAllowedOrigins(undefined)
    const fromEmpty = resolveAllowedOrigins('   ')

    assert.ok(fromUndefined.includes('https://meetly-ai-platform.netlify.app'))
    assert.ok(fromUndefined.includes('http://localhost:5173'))
    assert.deepEqual(fromUndefined, fromEmpty)
    assert.equal(isOriginAllowed('https://meetly-ai-platform.netlify.app', fromUndefined), true)
    assert.equal(isOriginAllowed('https://unlisted.example.com', fromUndefined), false)
  })
})
