import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import jwt from 'jsonwebtoken'
import meetingRoutes from '../routes/meetings.js'
import { supabase } from '../config/supabase.js'

describe('Meetly AI — Transcript Upload & Rate-Limit Security Suite', () => {
  const HOST_ID = '00000000-0000-4000-8000-000000000101'
  const RATE_LIMIT_USER_ID = '00000000-0000-4000-8000-000000000102'
  const MEETING_ID = '11111111-1111-4111-8111-111111111111'

  let app
  let server
  let baseUrl
  let originalSupabaseFrom
  let originalFetch
  let originalGroqKey
  let groqCalls

  const createToken = (userId) =>
    jwt.sign({ id: userId, email: `${userId}@meetly.test`, name: 'Test User' }, process.env.JWT_SECRET)

  beforeEach(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-upload-sec-secret'
    originalGroqKey = process.env.GROQ_API_KEY
    process.env.GROQ_API_KEY = 'test-groq-key-upload-sec'
    originalSupabaseFrom = supabase.from
    originalFetch = globalThis.fetch
    groqCalls = []

    supabase.from = (table) => {
      const chain = {
        select() { return chain },
        eq() { return chain },
        neq() { return chain },
        in() { return chain },
        order() { return chain },
        limit() { return chain },
        async insert() { return { data: [{ id: 'tr-1' }], error: null } },
        async maybeSingle() {
          if (table === 'meetings') {
            return {
              data: {
                meeting_id: MEETING_ID,
                meeting_code: 'UP-SEC1',
                host_id: HOST_ID,
                active_host_id: HOST_ID,
                assigned_host_id: null,
                meeting_status: 'Active',
                is_deleted: false,
                host: { full_name: 'Host User' }
              },
              error: null
            }
          }
          if (table === 'participants') {
            return {
              data: {
                participant_id: 'part-1',
                participant_status: 'joined',
                user: { full_name: 'Rate Limit User' }
              },
              error: null
            }
          }
          return { data: null, error: null }
        }
      }
      return chain
    }

    globalThis.fetch = async (url, options) => {
      const urlStr = String(url)
      if (urlStr.startsWith(baseUrl)) {
        return originalFetch(url, options)
      }
      groqCalls.push({ url: urlStr, options })
      return new Response(
        JSON.stringify({
          text: 'Hello everyone, this is a 15-second audio chunk.',
          language: 'english'
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }

    app = express()
    app.use('/api/meetings', meetingRoutes)

    server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s))
    })
    const { port } = server.address()
    baseUrl = `http://127.0.0.1:${port}`
  })

  afterEach(async () => {
    supabase.from = originalSupabaseFrom
    globalThis.fetch = originalFetch
    if (originalGroqKey === undefined) delete process.env.GROQ_API_KEY
    else process.env.GROQ_API_KEY = originalGroqKey
    if (server) {
      await new Promise((resolve) => server.close(resolve))
    }
  })

  const postAudioChunk = async ({ token, buffer, mimeType, filename = 'audio.webm' }) => {
    const formData = new FormData()
    const blob = new Blob([buffer], { type: mimeType })
    formData.append('file', blob, filename)
    formData.append('meetingId', MEETING_ID)
    formData.append('speakerName', 'Host User')

    return originalFetch(`${baseUrl}/api/meetings/transcript`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: formData
    })
  }

  it('1. Accepts valid 15-second audio chunk uploads (including codec-parameterized audio/webm;codecs=opus)', async () => {
    const token = createToken(HOST_ID)
    const smallAudio = Buffer.alloc(1024, 1)

    const res = await postAudioChunk({
      token,
      buffer: smallAudio,
      mimeType: 'audio/webm;codecs=opus'
    })

    assert.equal(res.status, 200)
    const data = await res.json()
    assert.match(data.text, /15-second audio chunk/)
    assert.equal(groqCalls.length, 1)
  })

  it('2. Rejects oversized uploads (> 5 MB) with 413 Payload Too Large before reaching Groq', async () => {
    const token = createToken(HOST_ID)
    const oversizedBuffer = Buffer.alloc(5 * 1024 * 1024 + 1024, 2)

    const res = await postAudioChunk({
      token,
      buffer: oversizedBuffer,
      mimeType: 'audio/webm'
    })

    assert.equal(res.status, 413)
    const data = await res.json()
    assert.equal(data.success, false)
    assert.match(data.message, /5 MB/i)
    assert.equal(groqCalls.length, 0)
  })

  it('3. Rejects invalid non-audio file types with 415 Unsupported Media Type before reaching Groq', async () => {
    const token = createToken(HOST_ID)

    for (const badMime of ['text/plain', 'application/javascript', 'image/png']) {
      const res = await postAudioChunk({
        token,
        buffer: Buffer.from('not-audio-payload'),
        mimeType: badMime,
        filename: 'payload.txt'
      })

      assert.equal(res.status, 415, `Expected 415 for MIME type ${badMime}`)
      const data = await res.json()
      assert.equal(data.success, false)
      assert.match(data.message, /unsupported audio file type/i)
    }

    assert.equal(groqCalls.length, 0)
  })

  it('4. Enforces per-user rate limit (429 Too Many Requests with Retry-After) on /api/meetings/transcript', async () => {
    const token = createToken(RATE_LIMIT_USER_ID)
    const smallAudio = Buffer.alloc(256, 3)

    // First 12 requests within 60s are allowed
    for (let i = 0; i < 12; i++) {
      const res = await postAudioChunk({
        token,
        buffer: smallAudio,
        mimeType: 'audio/webm'
      })
      assert.equal(res.status, 200, `Request ${i + 1} should succeed`)
    }

    // 13th request must be rate limited with 429
    const limitedRes = await postAudioChunk({
      token,
      buffer: smallAudio,
      mimeType: 'audio/webm'
    })
    assert.equal(limitedRes.status, 429)
    assert.ok(limitedRes.headers.get('retry-after'))
    const body = await limitedRes.json()
    assert.equal(body.success, false)
    assert.match(body.message, /too many transcription requests/i)
  })
})
