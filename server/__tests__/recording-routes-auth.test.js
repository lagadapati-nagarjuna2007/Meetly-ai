import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import express from 'express'
import jwt from 'jsonwebtoken'
import { supabase } from '../config/supabase.js'
import { authenticateToken } from '../middleware/auth.js'
import { requireInternalSecret } from '../middleware/internalAuth.js'
import recordingRoutes from '../routes/recording.js'

const TEST_JWT_SECRET = 'test-recording-route-jwt-secret'
const TEST_INTERNAL_SECRET = 'test-recording-internal-secret'
const HOST_ID = '11111111-1111-4111-8111-111111111111'
const VIEWER_ID = '22222222-2222-4222-8222-222222222222'
const OUTSIDER_ID = '99999999-9999-4999-8999-999999999999'
const MEETING_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

const startApp = async () => {
  const app = express()
  app.use(express.json())
  // Mirror server/server.js direct mount (NO parent authenticateToken)
  app.use('/api/recordings/:meetingId', recordingRoutes)
  // Mirror server/routes/meetings.js canonical mount (WITH parent authenticateToken)
  app.use('/api/meetings/:meetingId/recording', authenticateToken, recordingRoutes)
  // Mirror internal maintenance route
  app.post('/api/meetings/internal/recording-cleanup', authenticateToken, requireInternalSecret, (req, res) => {
    return res.status(200).json({ success: true, triggered: true })
  })

  const server = http.createServer(app)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return { server, baseUrl: `http://127.0.0.1:${port}` }
}

const stopApp = (server) => new Promise((resolve) => server.close(resolve))

describe('Meetly AI — Recording Routes Authentication & Alias Consistency', () => {
  let originalFrom
  let origJwtSecret
  let origInternalSecret

  beforeEach(() => {
    originalFrom = supabase.from
    origJwtSecret = process.env.JWT_SECRET
    origInternalSecret = process.env.INTERNAL_API_SECRET
    process.env.JWT_SECRET = TEST_JWT_SECRET
    process.env.INTERNAL_API_SECRET = TEST_INTERNAL_SECRET

    supabase.from = (table) => {
      const filters = {}
      const chain = {
        select: () => chain,
        eq: (col, val) => {
          filters[col] = val
          return chain
        },
        neq: () => chain,
        in: () => chain,
        order: () => chain,
        limit: () => chain,
        maybeSingle: async () => {
          if (table === 'meetings') {
            return {
              data: {
                meeting_id: MEETING_ID,
                meeting_code: 'REC12345',
                meeting_status: 'Ended',
                host_id: HOST_ID,
                active_host_id: HOST_ID
              },
              error: null
            }
          }
          if (table === 'participants') {
            if (filters.user_id === VIEWER_ID) {
              return {
                data: { participant_id: 'p1', participant_status: 'left', joined_at: '2027-01-01T10:00:00Z' },
                error: null
              }
            }
            return { data: null, error: null }
          }
          if (table === 'recordings') {
            return {
              data: {
                recording_id: 'rec-1',
                meeting_id: MEETING_ID,
                meeting_code: 'REC12345',
                status: 'ready',
                mime_type: 'video/webm',
                file_size_bytes: 1024,
                duration_seconds: 10,
                completed_at: '2027-01-01T10:15:00Z',
                expires_at: '2027-12-31T00:00:00Z',
                b2_key: `recordings/${MEETING_ID}/rec-1.webm`
              },
              error: null
            }
          }
          return { data: null, error: null }
        }
      }
      return chain
    }
  })

  afterEach(() => {
    supabase.from = originalFrom
    if (origJwtSecret === undefined) delete process.env.JWT_SECRET
    else process.env.JWT_SECRET = origJwtSecret
    if (origInternalSecret === undefined) delete process.env.INTERNAL_API_SECRET
    else process.env.INTERNAL_API_SECRET = origInternalSecret
  })

  it('1. Rejects unauthenticated requests with 401 on both direct and canonical mounts', async () => {
    const { server, baseUrl } = await startApp()
    try {
      for (const path of [`/api/recordings/${MEETING_ID}`, `/api/meetings/${MEETING_ID}/recording`]) {
        const res = await fetch(`${baseUrl}${path}`)
        assert.equal(res.status, 401, `Expected 401 for unauthenticated GET ${path}`)
      }
    } finally {
      await stopApp(server)
    }
  })

  it('2 & 3. Host and authorized viewer pass auth consistently on both mounts; outsider gets 403', async () => {
    const { server, baseUrl } = await startApp()
    const hostToken = jwt.sign({ id: HOST_ID }, TEST_JWT_SECRET, { expiresIn: '5m' })
    const viewerToken = jwt.sign({ id: VIEWER_ID }, TEST_JWT_SECRET, { expiresIn: '5m' })
    const outsiderToken = jwt.sign({ id: OUTSIDER_ID }, TEST_JWT_SECRET, { expiresIn: '5m' })

    try {
      for (const path of [`/api/recordings/${MEETING_ID}`, `/api/meetings/${MEETING_ID}/recording`]) {
        // Host passes auth and reaches controller (200)
        const hostRes = await fetch(`${baseUrl}${path}`, {
          headers: { Authorization: `Bearer ${hostToken}` }
        })
        assert.equal(hostRes.status, 200, `Expected 200 for host on ${path}`)

        // Authorized historical viewer passes auth and reaches controller (200)
        const viewerRes = await fetch(`${baseUrl}${path}`, {
          headers: { Authorization: `Bearer ${viewerToken}` }
        })
        assert.equal(viewerRes.status, 200, `Expected 200 for viewer on ${path}`)

        // Outsider is authenticated (not 401) and rejected by authorization (403)
        const outsiderRes = await fetch(`${baseUrl}${path}`, {
          headers: { Authorization: `Bearer ${outsiderToken}` }
        })
        assert.equal(outsiderRes.status, 403, `Expected 403 for outsider on ${path}`)

        // Non-host viewer cannot perform host-only download/delete actions (403)
        const dlRes = await fetch(`${baseUrl}${path}/download`, {
          headers: { Authorization: `Bearer ${viewerToken}` }
        })
        assert.equal(dlRes.status, 403, `Expected 403 for viewer download on ${path}`)

        const delRes = await fetch(`${baseUrl}${path}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${viewerToken}` }
        })
        assert.equal(delRes.status, 403, `Expected 403 for viewer delete on ${path}`)
      }
    } finally {
      await stopApp(server)
    }
  })

  it('4. Internal recording cleanup route continues requiring internal secret', async () => {
    const { server, baseUrl } = await startApp()
    const hostToken = jwt.sign({ id: HOST_ID }, TEST_JWT_SECRET, { expiresIn: '5m' })
    try {
      const noSecret = await fetch(`${baseUrl}/api/meetings/internal/recording-cleanup`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${hostToken}` }
      })
      assert.equal(noSecret.status, 403)

      const withSecret = await fetch(`${baseUrl}/api/meetings/internal/recording-cleanup`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${hostToken}`,
          'x-internal-secret': TEST_INTERNAL_SECRET
        }
      })
      assert.equal(withSecret.status, 200)
    } finally {
      await stopApp(server)
    }
  })
})
