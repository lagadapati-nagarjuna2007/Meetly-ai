import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { submitTranscriptChunk, getSummary } from '../controllers/meetingController.js'
import { supabase } from '../config/supabase.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '../..')

const createMockRes = () => {
  const headers = {}
  const res = {
    statusCode: 200,
    body: null,
    headers,
    setHeader(k, v) {
      headers[k.toLowerCase()] = v
    },
    status(code) {
      this.statusCode = code
      return this
    },
    json(payload) {
      this.body = payload
      return this
    }
  }
  return res
}

const mockMeetingRow = {
  meeting_id: '11111111-1111-4111-8111-111111111111',
  meeting_code: 'TEST1234',
  host_id: '22222222-2222-4222-8222-222222222222',
  meeting_status: 'Active',
  is_deleted: false
}

describe('Phase 1 — Transcription Reliability, Atomic Lease Persistence, Security & Summary Access', () => {
  it('1. Concurrent duplicate submitTranscriptChunk calls with same clientChunkId call Groq only once and persist atomically', async () => {
    const origFrom = supabase.from
    const origRpc = supabase.rpc
    const origFetch = globalThis.fetch
    const origKey = process.env.GROQ_API_KEY
    process.env.GROQ_API_KEY = 'test-groq-key'

    let groqCalls = 0
    const claims = new Map()
    const transcripts = []

    supabase.rpc = async (fnName, params) => {
      if (fnName === 'claim_transcript_chunk_tx') {
        const key = `${params.p_meeting_id}:${params.p_client_chunk_id}`
        if (claims.has(key)) {
          return { data: [{ claimed: false, claim_token: null, reason: 'in_flight' }], error: null }
        }
        const token = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
        claims.set(key, { status: 'in_flight', claim_token: token, lease_expires_at: Date.now() + 90000 })
        return { data: [{ claimed: true, claim_token: token, reason: 'claimed' }], error: null }
      }
      if (fnName === 'persist_transcript_chunk_tx') {
        const key = `${params.p_meeting_id}:${params.p_client_chunk_id}`
        const claim = claims.get(key)
        if (!claim || claim.claim_token !== params.p_claim_token || claim.status !== 'in_flight' || claim.lease_expires_at <= Date.now()) {
          return { data: [{ persisted: false, reason: 'stale_or_invalid_claim' }], error: null }
        }
        transcripts.push({ meeting_id: params.p_meeting_id, client_chunk_id: params.p_client_chunk_id, text: params.p_transcript })
        claim.status = 'completed'
        return { data: [{ persisted: true, reason: 'persisted' }], error: null }
      }
      return { data: null, error: null }
    }

    supabase.from = (table) => {
      if (table === 'meetings') {
        return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: mockMeetingRow, error: null }) }) }) }
      }
      if (table === 'meeting_transcripts') {
        return {
          insert: async () => {
            throw new Error('Non-atomic .insert() must NOT be called when persist_transcript_chunk_tx succeeds')
          }
        }
      }
      return origFrom.call(supabase, table)
    }

    globalThis.fetch = async () => {
      groqCalls++
      await new Promise((r) => setTimeout(r, 25))
      return { ok: true, status: 200, json: async () => ({ text: 'Hello everyone', language: 'english' }) }
    }

    try {
      const chunkId = '33333333-3333-4333-8333-333333333333'
      const req1 = {
        user: { id: '22222222-2222-4222-8222-222222222222', name: 'Host' },
        body: { meetingId: mockMeetingRow.meeting_id, clientChunkId: chunkId, chunkStartedAt: new Date().toISOString() },
        file: { buffer: Buffer.from('fake-audio'), mimetype: 'audio/webm', size: 2048 }
      }
      const req2 = { ...req1 }
      const res1 = createMockRes()
      const res2 = createMockRes()

      await Promise.all([submitTranscriptChunk(req1, res1), submitTranscriptChunk(req2, res2)])

      assert.equal(groqCalls, 1)
      assert.equal(transcripts.length, 1)
      assert.equal(claims.get(`${mockMeetingRow.meeting_id}:${chunkId}`).status, 'completed')
      assert.equal(res1.statusCode, 200)
      assert.equal(res2.statusCode, 200)
    } finally {
      supabase.from = origFrom
      supabase.rpc = origRpc
      globalThis.fetch = origFetch
      if (origKey === undefined) delete process.env.GROQ_API_KEY
      else process.env.GROQ_API_KEY = origKey
    }
  })

  it('2. Expired worker persistence is rejected even before another worker reclaims the lease', async () => {
    const origFrom = supabase.from
    const origRpc = supabase.rpc
    const origFetch = globalThis.fetch
    const origKey = process.env.GROQ_API_KEY
    process.env.GROQ_API_KEY = 'test-groq-key'

    let leaseExpiresAt = Date.now() + 90000
    let directInsertCalled = false

    supabase.rpc = async (fnName, params) => {
      if (fnName === 'claim_transcript_chunk_tx') {
        return {
          data: [{ claimed: true, claim_token: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', reason: 'claimed' }],
          error: null
        }
      }
      if (fnName === 'persist_transcript_chunk_tx') {
        // Simulate lease expiring while Groq was slow (even with NO other worker reclaiming)
        if (leaseExpiresAt <= Date.now()) {
          return { data: [{ persisted: false, reason: 'stale_or_invalid_claim' }], error: null }
        }
        return { data: [{ persisted: true, reason: 'persisted' }], error: null }
      }
      return { data: null, error: null }
    }

    supabase.from = (table) => {
      if (table === 'meetings') {
        return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: mockMeetingRow, error: null }) }) }) }
      }
      if (table === 'meeting_transcripts') {
        return {
          insert: async () => {
            directInsertCalled = true
            return { error: null }
          }
        }
      }
      return origFrom.call(supabase, table)
    }

    globalThis.fetch = async () => {
      // Lease expires during Groq call
      leaseExpiresAt = Date.now() - 1000
      return { ok: true, status: 200, json: async () => ({ text: 'Late transcript', language: 'english' }) }
    }

    try {
      const req = {
        user: { id: '22222222-2222-4222-8222-222222222222', name: 'Host' },
        body: { meetingId: mockMeetingRow.meeting_id, clientChunkId: '33333333-3333-4333-8333-333333333334' },
        file: { buffer: Buffer.from('fake-audio'), mimetype: 'audio/webm', size: 2048 }
      }
      const res = createMockRes()
      await submitTranscriptChunk(req, res)

      assert.equal(res.statusCode, 409)
      assert.equal(res.body.reason, 'stale_or_invalid_claim')
      assert.equal(directInsertCalled, false)
    } finally {
      supabase.from = origFrom
      supabase.rpc = origRpc
      globalThis.fetch = origFetch
      if (origKey === undefined) delete process.env.GROQ_API_KEY
      else process.env.GROQ_API_KEY = origKey
    }
  })

  it('3. Expired worker cannot complete a silent chunk claim', async () => {
    const origFrom = supabase.from
    const origRpc = supabase.rpc
    const origFetch = globalThis.fetch
    const origKey = process.env.GROQ_API_KEY
    process.env.GROQ_API_KEY = 'test-groq-key'

    let leaseExpiresAt = Date.now() + 90000
    let completeResult = null

    supabase.rpc = async (fnName) => {
      if (fnName === 'claim_transcript_chunk_tx') {
        return {
          data: [{ claimed: true, claim_token: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', reason: 'claimed' }],
          error: null
        }
      }
      if (fnName === 'complete_transcript_chunk_claim_tx') {
        // Matches SQL: AND status = 'in_flight' AND lease_expires_at > now()
        completeResult = leaseExpiresAt > Date.now()
        return { data: completeResult, error: null }
      }
      return { data: null, error: null }
    }

    supabase.from = (table) => {
      if (table === 'meetings') {
        return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: mockMeetingRow, error: null }) }) }) }
      }
      return origFrom.call(supabase, table)
    }

    globalThis.fetch = async () => {
      leaseExpiresAt = Date.now() - 1000
      return { ok: true, status: 200, json: async () => ({ text: '', language: 'english' }) }
    }

    try {
      const req = {
        user: { id: '22222222-2222-4222-8222-222222222222', name: 'Host' },
        body: { meetingId: mockMeetingRow.meeting_id, clientChunkId: '33333333-3333-4333-8333-333333333335' },
        file: { buffer: Buffer.from('fake-audio'), mimetype: 'audio/webm', size: 2048 }
      }
      const res = createMockRes()
      await submitTranscriptChunk(req, res)

      assert.equal(completeResult, false, 'Expired lease must cause complete_transcript_chunk_claim_tx to return false')
    } finally {
      supabase.from = origFrom
      supabase.rpc = origRpc
      globalThis.fetch = origFetch
      if (origKey === undefined) delete process.env.GROQ_API_KEY
      else process.env.GROQ_API_KEY = origKey
    }
  })

  it('4. Production RPC failure never triggers non-atomic .insert() fallback', async () => {
    const origFrom = supabase.from
    const origRpc = supabase.rpc
    const origFetch = globalThis.fetch
    const origKey = process.env.GROQ_API_KEY
    const origNodeEnv = process.env.NODE_ENV

    process.env.GROQ_API_KEY = 'test-groq-key'
    process.env.NODE_ENV = 'production'

    let directInsertCalled = false
    let claimReleased = false

    supabase.rpc = async (fnName) => {
      if (fnName === 'claim_transcript_chunk_tx') {
        return {
          data: [{ claimed: true, claim_token: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', reason: 'claimed' }],
          error: null
        }
      }
      if (fnName === 'persist_transcript_chunk_tx') {
        return { data: null, error: { message: 'RPC failure in production' } }
      }
      if (fnName === 'release_transcript_chunk_claim_tx') {
        claimReleased = true
        return { data: true, error: null }
      }
      return { data: null, error: null }
    }

    supabase.from = (table) => {
      if (table === 'meetings') {
        return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: mockMeetingRow, error: null }) }) }) }
      }
      if (table === 'meeting_transcripts') {
        return {
          insert: async () => {
            directInsertCalled = true
            return { error: null }
          }
        }
      }
      return origFrom.call(supabase, table)
    }

    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ text: 'Should not fallback', language: 'english' })
    })

    try {
      const req = {
        user: { id: '22222222-2222-4222-8222-222222222222', name: 'Host' },
        body: { meetingId: mockMeetingRow.meeting_id, clientChunkId: '33333333-3333-4333-8333-333333333336' },
        file: { buffer: Buffer.from('fake-audio'), mimetype: 'audio/webm', size: 2048 }
      }
      const res = createMockRes()
      await submitTranscriptChunk(req, res)

      assert.equal(res.statusCode, 500)
      assert.equal(directInsertCalled, false, 'Production must NEVER fall back to non-atomic .insert()')
      assert.equal(claimReleased, true, 'Claim must be released when atomic persistence fails')
    } finally {
      supabase.from = origFrom
      supabase.rpc = origRpc
      globalThis.fetch = origFetch
      if (origKey === undefined) delete process.env.GROQ_API_KEY
      else process.env.GROQ_API_KEY = origKey
      if (origNodeEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = origNodeEnv
    }
  })

  it('5. Retry after committed transaction with lost response does not call Groq or create another transcript', async () => {
    const origFrom = supabase.from
    const origRpc = supabase.rpc
    const origFetch = globalThis.fetch
    const origKey = process.env.GROQ_API_KEY
    process.env.GROQ_API_KEY = 'test-groq-key'

    let groqCalls = 0
    const persistedChunks = new Set(['11111111-1111-4111-8111-111111111111:33333333-3333-4333-8333-333333333337'])

    supabase.rpc = async (fnName, params) => {
      if (fnName === 'claim_transcript_chunk_tx') {
        const key = `${params.p_meeting_id}:${params.p_client_chunk_id}`
        if (persistedChunks.has(key)) {
          return { data: [{ claimed: false, claim_token: null, reason: 'already_stored' }], error: null }
        }
      }
      return { data: null, error: null }
    }

    supabase.from = (table) => {
      if (table === 'meetings') {
        return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: mockMeetingRow, error: null }) }) }) }
      }
      return origFrom.call(supabase, table)
    }

    globalThis.fetch = async () => {
      groqCalls++
      return { ok: true, status: 200, json: async () => ({ text: 'Should not run', language: 'english' }) }
    }

    try {
      const req = {
        user: { id: '22222222-2222-4222-8222-222222222222', name: 'Host' },
        body: { meetingId: mockMeetingRow.meeting_id, clientChunkId: '33333333-3333-4333-8333-333333333337' },
        file: { buffer: Buffer.from('fake-audio'), mimetype: 'audio/webm', size: 2048 }
      }
      const res = createMockRes()
      await submitTranscriptChunk(req, res)

      assert.equal(res.statusCode, 200)
      assert.equal(res.body.duplicate, true)
      assert.equal(groqCalls, 0, 'Retry of already-persisted chunk must not call Groq')
    } finally {
      supabase.from = origFrom
      supabase.rpc = origRpc
      globalThis.fetch = origFetch
      if (origKey === undefined) delete process.env.GROQ_API_KEY
      else process.env.GROQ_API_KEY = origKey
    }
  })

  it('6. Groq 429 returns HTTP 429 with Retry-After and releases DB claim with exact token', async () => {
    const origFrom = supabase.from
    const origRpc = supabase.rpc
    const origFetch = globalThis.fetch
    const origKey = process.env.GROQ_API_KEY
    process.env.GROQ_API_KEY = 'test-groq-key'

    let claimReleased = false
    let releasedWithToken = null

    supabase.rpc = async (fnName, params) => {
      if (fnName === 'claim_transcript_chunk_tx') {
        return { data: [{ claimed: true, claim_token: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', reason: 'claimed' }], error: null }
      }
      if (fnName === 'release_transcript_chunk_claim_tx') {
        claimReleased = true
        releasedWithToken = params?.p_claim_token || null
        return { data: true, error: null }
      }
      return { data: null, error: null }
    }

    supabase.from = (table) => {
      if (table === 'meetings') {
        return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: mockMeetingRow, error: null }) }) }) }
      }
      return origFrom.call(supabase, table)
    }

    globalThis.fetch = async () => ({
      ok: false,
      status: 429,
      headers: { get: (k) => (k.toLowerCase() === 'retry-after' ? '15' : null) },
      text: async () => 'Rate limit exceeded'
    })

    try {
      const req = {
        user: { id: '22222222-2222-4222-8222-222222222222', name: 'Host' },
        body: { meetingId: mockMeetingRow.meeting_id, clientChunkId: '44444444-4444-4444-8444-444444444444' },
        file: { buffer: Buffer.from('fake-audio'), mimetype: 'audio/webm', size: 2048 }
      }
      const res = createMockRes()
      await submitTranscriptChunk(req, res)

      assert.equal(res.statusCode, 429)
      assert.equal(res.headers['retry-after'], '15')
      assert.equal(claimReleased, true)
      assert.equal(releasedWithToken, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb')
    } finally {
      supabase.from = origFrom
      supabase.rpc = origRpc
      globalThis.fetch = origFetch
      if (origKey === undefined) delete process.env.GROQ_API_KEY
      else process.env.GROQ_API_KEY = origKey
    }
  })

  it('7. getSummary allows admitted participant and blocks removed/non-participant', async () => {
    const origFrom = supabase.from
    let mockParticipantStatus = 'joined'

    supabase.from = (table) => {
      if (table === 'meetings') {
        return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: mockMeetingRow, error: null }) }) }) }
      }
      if (table === 'participants') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: mockParticipantStatus ? { participant_id: 'p1', participant_status: mockParticipantStatus } : null,
                  error: null
                })
              })
            })
          })
        }
      }
      if (table === 'meeting_ai_summaries') {
        return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { summary: { overview: 'Test summary' } }, error: null }) }) }) }
      }
      return origFrom.call(supabase, table)
    }

    try {
      const req = { params: { meetingId: mockMeetingRow.meeting_id }, user: { id: '55555555-5555-4555-8555-555555555555' } }

      mockParticipantStatus = 'joined'
      const resOk = createMockRes()
      await getSummary(req, resOk)
      assert.equal(resOk.statusCode, 200)
      assert.equal(resOk.body.summary.overview, 'Test summary')

      mockParticipantStatus = 'removed'
      const resRemoved = createMockRes()
      await getSummary(req, resRemoved)
      assert.equal(resRemoved.statusCode, 403)

      mockParticipantStatus = null
      const resOutsider = createMockRes()
      await getSummary(req, resOutsider)
      assert.equal(resOutsider.statusCode, 403)
    } finally {
      supabase.from = origFrom
    }
  })

  it('8. Static verification of mute-aware gating, attendance keepalive error handling, Socket.IO hardening, and SQL lease checks', () => {
    const roomViewCode = fs.readFileSync(path.join(rootDir, 'src/components/meeting/MeetingRoomView.jsx'), 'utf8')
    assert.ok(roomViewCode.includes('micActive === true && sdkAudioEnabled === true'))
    assert.ok(roomViewCode.includes('!meetingData?.mute_all_enabled'))
    assert.ok(roomViewCode.includes('if (!res.ok)'))

    const serverCode = fs.readFileSync(path.join(rootDir, 'server/server.js'), 'utf8')
    assert.ok(!serverCode.includes("socket.on('end_meeting'"))
    assert.ok(!serverCode.includes("socket.on('lock_meeting'"))
    assert.ok(serverCode.includes('socket.data.verifiedMeeting'))

    const migrationSql = fs.readFileSync(path.join(rootDir, 'migrations/20261206_transcript_idempotency_and_ordering.sql'), 'utf8')
    assert.ok(migrationSql.includes('v_lease_expires_at <= clock_timestamp()'))
    assert.ok(migrationSql.includes('AND lease_expires_at > clock_timestamp()'))
  })
})
