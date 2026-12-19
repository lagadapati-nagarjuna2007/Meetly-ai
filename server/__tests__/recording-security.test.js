import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import express from 'express'
import jwt from 'jsonwebtoken'
import { S3Client } from '@aws-sdk/client-s3'
import recordingRoutes from '../routes/recording.js'
import meetingRoutes from '../routes/meetings.js'
import { supabase } from '../config/supabase.js'

describe('Meetly AI — Recording Routes & Internal Cleanup Security Suite', () => {
  const HOST_ID = '00000000-0000-4000-8000-000000000001'
  const ATTENDEE_ID = '00000000-0000-4000-8000-000000000002'
  const STRANGER_ID = '00000000-0000-4000-8000-000000000003'
  const MEETING_ID = '11111111-1111-4111-8111-111111111111'
  const RECORDING_ID = '33333333-3333-4333-8333-333333333333'

  let app
  let server
  let baseUrl
  let originalSupabaseFrom
  let originalInternalSecret

  const createToken = (userId) =>
    jwt.sign({ id: userId, email: `${userId}@meetly.test` }, process.env.JWT_SECRET)

  beforeEach(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-recording-sec-secret'
    originalInternalSecret = process.env.INTERNAL_API_SECRET
    originalSupabaseFrom = supabase.from

    // Minimal Supabase mock supporting recordings & meetings queries
    supabase.from = (table) => {
      const state = { filters: {} }
      const chain = {
        select() { return chain },
        eq(col, val) {
          state.filters[col] = val
          return chain
        },
        in() { return chain },
        order() { return chain },
        limit() { return chain },
        lt() { return chain },
        update() { return chain },
        async maybeSingle() {
          if (table === 'meetings') {
            if (state.filters.meeting_id === MEETING_ID) {
              return {
                data: {
                  meeting_id: MEETING_ID,
                  meeting_code: 'REC-SEC1',
                  host_id: HOST_ID,
                  active_host_id: HOST_ID,
                  meeting_status: 'Active'
                },
                error: null
              }
            }
            return { data: null, error: null }
          }
          if (table === 'participants') {
            if (state.filters.meeting_id === MEETING_ID && state.filters.user_id === ATTENDEE_ID) {
              return {
                data: {
                  participant_id: 'part-att-1',
                  participant_status: 'joined',
                  joined_at: '2026-12-10T06:00:00.000Z'
                },
                error: null
              }
            }
            return { data: null, error: null }
          }
          if (table === 'recordings') {
            if (state.filters.meeting_id === MEETING_ID) {
              return {
                data: {
                  recording_id: RECORDING_ID,
                  meeting_id: MEETING_ID,
                  b2_key: `recordings/${MEETING_ID}/${RECORDING_ID}.webm`,
                  status: 'ready',
                  duration_seconds: 120,
                  file_size_bytes: 1024,
                  mime_type: 'video/webm',
                  created_at: '2026-12-10T06:00:00.000Z'
                },
                error: null
              }
            }
            return { data: null, error: null }
          }
          return { data: null, error: null }
        },
        then(resolve, reject) {
          return Promise.resolve({ data: [], error: null }).then(resolve, reject)
        }
      }
      return chain
    }

    app = express()
    app.use(express.json())
    app.use('/api/meetings', meetingRoutes)
    app.use('/api/recordings/:meetingId', recordingRoutes)
    app.use('/api/recordings', recordingRoutes)

    server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s))
    })
    const { port } = server.address()
    baseUrl = `http://127.0.0.1:${port}`
  })

  afterEach(async () => {
    supabase.from = originalSupabaseFrom
    if (originalInternalSecret === undefined) {
      delete process.env.INTERNAL_API_SECRET
    } else {
      process.env.INTERNAL_API_SECRET = originalInternalSecret
    }
    if (server) {
      await new Promise((resolve) => server.close(resolve))
    }
  })

  it('1. Rejects unauthenticated recording requests and raw uploads on /api/recordings/:meetingId with 401 before buffering', async () => {
    const endpoints = [
      { method: 'POST', path: `/api/recordings/${MEETING_ID}/start`, body: JSON.stringify({ mimeType: 'video/webm' }) },
      { method: 'POST', path: `/api/recordings/${MEETING_ID}/upload-part?recordingId=${RECORDING_ID}&partNumber=1`, body: Buffer.from('fake-video-bytes') },
      { method: 'GET', path: `/api/recordings/${MEETING_ID}` },
      { method: 'GET', path: `/api/recordings/${MEETING_ID}/stream` },
      { method: 'GET', path: `/api/recordings/${MEETING_ID}/download` },
      { method: 'DELETE', path: `/api/recordings/${MEETING_ID}` }
    ]

    for (const ep of endpoints) {
      const res = await fetch(`${baseUrl}${ep.path}`, {
        method: ep.method,
        body: ep.body
      })
      assert.equal(res.status, 401, `Expected 401 for unauthenticated ${ep.method} ${ep.path}`)
    }
  })

  it('2. Rejects unauthenticated recording requests on /api/meetings/:meetingId/recording with 401', async () => {
    const res = await fetch(`${baseUrl}/api/meetings/${MEETING_ID}/recording/upload-part?recordingId=${RECORDING_ID}&partNumber=1`, {
      method: 'POST',
      body: Buffer.from('fake-video-bytes')
    })
    assert.equal(res.status, 401)
  })

  it('3. Protects /api/meetings/internal/recording-cleanup against ordinary users and missing/wrong secrets', async () => {
    // Unauthenticated -> 401
    const unauthRes = await fetch(`${baseUrl}/api/meetings/internal/recording-cleanup`, {
      method: 'POST'
    })
    assert.equal(unauthRes.status, 401)

    const userToken = createToken(STRANGER_ID)

    // INTERNAL_API_SECRET unset -> fail closed with 403
    delete process.env.INTERNAL_API_SECRET
    const unsetSecretRes = await fetch(`${baseUrl}/api/meetings/internal/recording-cleanup`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${userToken}`,
        'X-Internal-Secret': 'anything'
      }
    })
    assert.equal(unsetSecretRes.status, 403)

    // Configured secret, but ordinary user omits header -> 403
    process.env.INTERNAL_API_SECRET = 'super-secret-internal-key'
    const noHeaderRes = await fetch(`${baseUrl}/api/meetings/internal/recording-cleanup`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${userToken}`
      }
    })
    assert.equal(noHeaderRes.status, 403)

    // Wrong secret -> 403
    const wrongHeaderRes = await fetch(`${baseUrl}/api/meetings/internal/recording-cleanup`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${userToken}`,
        'X-Internal-Secret': 'wrong-secret'
      }
    })
    assert.equal(wrongHeaderRes.status, 403)

    // Valid internal secret -> 200
    const validRes = await fetch(`${baseUrl}/api/meetings/internal/recording-cleanup`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${userToken}`,
        'X-Internal-Secret': 'super-secret-internal-key'
      }
    })
    assert.equal(validRes.status, 200)
    const body = await validRes.json()
    assert.equal(body.success, true)
  })

  it('4. Preserves authorized host and attendee recording access while blocking unrelated users', async () => {
    const hostToken = createToken(HOST_ID)
    const attendeeToken = createToken(ATTENDEE_ID)
    const strangerToken = createToken(STRANGER_ID)

    // Host can query recording status via both mount paths
    const hostRes1 = await fetch(`${baseUrl}/api/meetings/${MEETING_ID}/recording`, {
      headers: { Authorization: `Bearer ${hostToken}` }
    })
    assert.equal(hostRes1.status, 200)

    const hostRes2 = await fetch(`${baseUrl}/api/recordings/${MEETING_ID}`, {
      headers: { Authorization: `Bearer ${hostToken}` }
    })
    assert.equal(hostRes2.status, 200)

    // Attendee can query recording status, but cannot upload parts or delete
    const attStatusRes = await fetch(`${baseUrl}/api/recordings/${MEETING_ID}`, {
      headers: { Authorization: `Bearer ${attendeeToken}` }
    })
    assert.equal(attStatusRes.status, 200)

    const attUploadRes = await fetch(`${baseUrl}/api/recordings/${MEETING_ID}/upload-part?recordingId=${RECORDING_ID}&partNumber=1`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${attendeeToken}` },
      body: Buffer.from('chunk')
    })
    assert.equal(attUploadRes.status, 403)

    // Stranger is blocked with 403
    const strangerRes = await fetch(`${baseUrl}/api/recordings/${MEETING_ID}`, {
      headers: { Authorization: `Bearer ${strangerToken}` }
    })
    assert.equal(strangerRes.status, 403)
  })

  it('5. Rejects non-host upload-part requests with 403 BEFORE express.raw buffers or checks body size', async () => {
    const attendeeToken = createToken(ATTENDEE_ID)
    const strangerToken = createToken(STRANGER_ID)
    const { port } = server.address()

    for (const token of [attendeeToken, strangerToken]) {
      const status = await new Promise((resolve, reject) => {
        // Declare Content-Length > 100mb (express.raw limit) and flush ONLY headers without sending body.
        // If express.raw ran before host auth, it would immediately return 413 Payload Too Large.
        // Because requireRecordingHostBeforeBuffer runs first, it must respond 403 before any body arrives.
        let settled = false
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port,
            path: `/api/recordings/${MEETING_ID}/upload-part?recordingId=${RECORDING_ID}&partNumber=1`,
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/octet-stream',
              'Content-Length': String(105 * 1024 * 1024)
            }
          },
          (res) => {
            settled = true
            res.resume()
            req.destroy()
            resolve(res.statusCode)
          }
        )
        req.on('error', (err) => {
          if (!settled) reject(err)
        })
        req.flushHeaders()
      })

      assert.equal(status, 403, 'Non-host must be rejected with 403 before express.raw buffers or rejects 105MB')
    }
  })

  it('6. Preserves authorized host B2 multipart upload for >= 5 MiB chunks', async () => {
    const hostToken = createToken(HOST_ID)
    const originalSend = S3Client.prototype.send
    let uploadedCommandInput = null

    // Override recordings mock to return an active recording session with b2_upload_id
    const prevFrom = supabase.from
    supabase.from = (table) => {
      if (table === 'recordings') {
        const chain = {
          select() { return chain },
          eq() { return chain },
          async maybeSingle() {
            return {
              data: {
                recording_id: RECORDING_ID,
                meeting_id: MEETING_ID,
                b2_key: `recordings/${MEETING_ID}/${RECORDING_ID}.webm`,
                b2_upload_id: 'mock-b2-upload-id-5mib',
                status: 'recording',
                recorded_by: HOST_ID
              },
              error: null
            }
          }
        }
        return chain
      }
      return prevFrom(table)
    }

    S3Client.prototype.send = async (command) => {
      uploadedCommandInput = command.input
      return { ETag: '"mock-etag-5mib"' }
    }

    try {
      const fiveMiBChunk = Buffer.alloc(5 * 1024 * 1024, 7)
      const res = await fetch(
        `${baseUrl}/api/recordings/${MEETING_ID}/upload-part?recordingId=${RECORDING_ID}&partNumber=1`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${hostToken}`,
            'Content-Type': 'application/octet-stream'
          },
          body: fiveMiBChunk
        }
      )

      assert.equal(res.status, 200)
      const body = await res.json()
      assert.equal(body.partNumber, 1)
      assert.equal(body.etag, '"mock-etag-5mib"')
      assert.ok(uploadedCommandInput)
      assert.equal(uploadedCommandInput.UploadId, 'mock-b2-upload-id-5mib')
      assert.equal(uploadedCommandInput.PartNumber, 1)
      assert.equal(Buffer.isBuffer(uploadedCommandInput.Body), true)
      assert.equal(uploadedCommandInput.Body.length, 5 * 1024 * 1024)
    } finally {
      S3Client.prototype.send = originalSend
      supabase.from = prevFrom
    }
  })
})
