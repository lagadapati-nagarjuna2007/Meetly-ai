import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { submitAttendance } from '../controllers/meetingController.js'
import { supabase } from '../config/supabase.js'
import {
  recordParticipantJoin,
  recordParticipantLeave,
  recordParticipantDisconnect,
  recordParticipantReconnect,
  getServerConnectionDuration,
  resetAttendanceTracking
} from '../services/attendanceTrackingService.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

describe('Meetly AI — P2 Audit: Attendance Manipulation Security', () => {
  const MEETING_ID = '11111111-2222-3333-4444-555555555555'
  const MEETING_CODE = 'SEC-TEST'
  const HOST_ID = 'host-user-uuid-1111'
  const PARTICIPANT_ALICE = 'alice-user-uuid-2222'
  const PARTICIPANT_BOB = 'bob-user-uuid-3333'
  const ATTACKER_USER = 'attacker-user-uuid-9999'

  let mockMeetings = new Map()
  let mockParticipants = new Map()
  let mockAttendance = new Map()
  let originalSupabaseFrom = supabase.from

  const createMockReqRes = ({ user = {}, body = {}, params = {}, query = {} } = {}) => {
    let statusCode = 200
    let responseData = null

    const req = {
      user,
      body,
      params,
      query,
      headers: {}
    }

    const res = {
      status(code) {
        statusCode = code
        return this
      },
      json(data) {
        responseData = data
        return this
      },
      send(data) {
        responseData = data
        return this
      },
      getStatusCode: () => statusCode,
      getData: () => responseData
    }

    return { req, res }
  }

  beforeEach(() => {
    resetAttendanceTracking()
    mockMeetings.clear()
    mockParticipants.clear()
    mockAttendance.clear()

    const meetingStartTime = new Date(Date.now() - 300 * 1000).toISOString() // 300 seconds ago
    const meetingEndTime = new Date().toISOString()

    mockMeetings.set(MEETING_ID, {
      meeting_id: MEETING_ID,
      meeting_code: MEETING_CODE,
      host_id: HOST_ID,
      active_host_id: HOST_ID,
      assigned_host_id: null,
      meeting_status: 'Active',
      is_deleted: false,
      started_at: meetingStartTime,
      ended_at: meetingEndTime,
      created_at: meetingStartTime
    })

    // Alice is an admitted participant with no initial joined_at timestamp (explicitly configured per test)
    mockParticipants.set(`${MEETING_ID}:${PARTICIPANT_ALICE}`, {
      participant_id: 'part-alice-1',
      meeting_id: MEETING_ID,
      user_id: PARTICIPANT_ALICE,
      participant_status: 'joined',
      joined_at: null,
      left_at: null
    })

    // Bob is an admitted participant with no server tracking
    mockParticipants.set(`${MEETING_ID}:${PARTICIPANT_BOB}`, {
      participant_id: 'part-bob-2',
      meeting_id: MEETING_ID,
      user_id: PARTICIPANT_BOB,
      participant_status: 'joined',
      joined_at: null,
      left_at: null
    })

    // Mock supabase.from queries
    supabase.from = (table) => {
      const filters = {}
      const queryBuilder = {
        select: () => queryBuilder,
        eq: (col, val) => {
          filters[col] = val
          return queryBuilder
        },
        maybeSingle: async () => {
          if (table === 'meetings') {
            for (const m of mockMeetings.values()) {
              if (filters.meeting_id && m.meeting_id !== filters.meeting_id) continue
              if (filters.meeting_code && m.meeting_code !== filters.meeting_code) continue
              return { data: { ...m }, error: null }
            }
            return { data: null, error: null }
          }

          if (table === 'participants') {
            const key = `${filters.meeting_id}:${filters.user_id}`
            const p = mockParticipants.get(key)
            return { data: p ? { ...p } : null, error: null }
          }

          if (table === 'meeting_attendance') {
            const key = `${filters.meeting_id}:${filters.user_id}`
            const a = mockAttendance.get(key)
            return { data: a ? { ...a } : null, error: null }
          }

          return { data: null, error: null }
        },
        upsert: async (record) => {
          if (table === 'meeting_attendance') {
            const key = `${record.meeting_id}:${record.user_id}`
            const existing = mockAttendance.get(key) || {}
            mockAttendance.set(key, { ...existing, ...record })
          }
          return { error: null }
        }
      }
      return queryBuilder
    }
  })

  afterEach(() => {
    supabase.from = originalSupabaseFrom
    resetAttendanceTracking()
  })

  // --------------------------------------------------------------------------
  // 1. Forged presenceSeconds Validation & Bounds Checking
  // --------------------------------------------------------------------------
  it('1. Rejects forged presenceSeconds exceeding total meeting duration with 400 Bad Request', async () => {
    // Meeting duration is 300s. Attacker attempts to submit 999999s
    const { req, res } = createMockReqRes({
      user: { id: PARTICIPANT_ALICE },
      body: {
        meetingId: MEETING_ID,
        presenceSeconds: 999999,
        meetingDurationSeconds: 300
      }
    })

    await submitAttendance(req, res)

    assert.equal(res.getStatusCode(), 400)
    assert.match(res.getData().message, /Forged duration rejected/i)
    assert.equal(mockAttendance.get(`${MEETING_ID}:${PARTICIPANT_ALICE}`), undefined)
  })

  it('2. Rejects negative or non-numeric presenceSeconds with 400 Bad Request', async () => {
    // Negative duration
    const neg = createMockReqRes({
      user: { id: PARTICIPANT_ALICE },
      body: { meetingId: MEETING_ID, presenceSeconds: -150 }
    })
    await submitAttendance(neg.req, neg.res)
    assert.equal(neg.res.getStatusCode(), 400)
    assert.match(neg.res.getData().message, /cannot be negative/i)

    // Non-numeric duration
    const nonNum = createMockReqRes({
      user: { id: PARTICIPANT_ALICE },
      body: { meetingId: MEETING_ID, presenceSeconds: 'two hours' }
    })
    await submitAttendance(nonNum.req, nonNum.res)
    assert.equal(nonNum.res.getStatusCode(), 400)
    assert.match(nonNum.res.getData().message, /must be a finite number/i)

    // NaN duration
    const nanReq = createMockReqRes({
      user: { id: PARTICIPANT_ALICE },
      body: { meetingId: MEETING_ID, presenceSeconds: NaN }
    })
    await submitAttendance(nanReq.req, nanReq.res)
    assert.equal(nanReq.res.getStatusCode(), 400)
  })

  // --------------------------------------------------------------------------
  // 2. Core Integrity: 5 Mandatory Attendance Integrity Scenarios
  // --------------------------------------------------------------------------
  it('3. Scenario 1: Client submits more time than actual connection time -> Rejected with 400', async () => {
    // Participant Alice connected for 20s on the server
    const t0 = 1000000
    recordParticipantJoin(MEETING_ID, PARTICIPANT_ALICE, t0)
    recordParticipantLeave(MEETING_ID, PARTICIPANT_ALICE, t0 + 20000)

    // Alice claims 200s presence despite only being connected for 20s
    const { req, res } = createMockReqRes({
      user: { id: PARTICIPANT_ALICE },
      body: {
        meetingId: MEETING_ID,
        presenceSeconds: 200,
        meetingDurationSeconds: 300
      }
    })

    await submitAttendance(req, res)

    assert.equal(res.getStatusCode(), 400)
    assert.match(res.getData().message, /exceeds server-verified connection duration/i)
    assert.equal(mockAttendance.get(`${MEETING_ID}:${PARTICIPANT_ALICE}`), undefined)
  })

  it('4. Scenario 2: Client submits less time than actual connection time -> Server-verified duration is strictly stored', async () => {
    // Participant Alice connected for 120s on the server
    const t0 = 1000000
    recordParticipantJoin(MEETING_ID, PARTICIPANT_ALICE, t0)
    recordParticipantLeave(MEETING_ID, PARTICIPANT_ALICE, t0 + 120000)

    // Client's facial detection tracked only 30s and attempts to submit 30s
    const { req, res } = createMockReqRes({
      user: { id: PARTICIPANT_ALICE },
      body: {
        meetingId: MEETING_ID,
        presenceSeconds: 30,
        meetingDurationSeconds: 300,
        cameraPermission: true,
        isFinalSubmit: true
      }
    })

    await submitAttendance(req, res)

    assert.equal(res.getStatusCode(), 200)
    assert.equal(res.getData().message, 'Attendance recorded successfully.')

    // CRITICAL: Database MUST record the server-verified 120s, NEVER the client-claimed 30s!
    const record = mockAttendance.get(`${MEETING_ID}:${PARTICIPANT_ALICE}`)
    assert.ok(record, 'Attendance record must be saved')
    assert.equal(record.presence_seconds, 120, 'Stored duration must strictly be server-verified duration (120s)')
    assert.notEqual(record.presence_seconds, 30, 'Stored duration must never be client-supplied presenceSeconds')
  })

  it('5. Scenario 3: Client submits when no server tracking exists -> Rejected with 400', async () => {
    // Bob has participant_status = 'joined' in the participants table,
    // but no joined_at timestamp, no in-memory intervals, and no prior attendance record
    const { req, res } = createMockReqRes({
      user: { id: PARTICIPANT_BOB },
      body: {
        meetingId: MEETING_ID,
        presenceSeconds: 100,
        meetingDurationSeconds: 300,
        isFinalSubmit: true
      }
    })

    await submitAttendance(req, res)

    assert.equal(res.getStatusCode(), 400)
    assert.match(res.getData().message, /No valid server-tracked connection session found/i)
    assert.equal(mockAttendance.get(`${MEETING_ID}:${PARTICIPANT_BOB}`), undefined)
  })

  it('6. Scenario 4: Temporary disconnect and reconnect -> Offline gap is strictly excluded from stored duration', async () => {
    const t0 = 1000000

    // Session 1: Participant connected from t0 to t0 + 60s (60s connected)
    recordParticipantJoin(MEETING_ID, PARTICIPANT_ALICE, t0)
    recordParticipantDisconnect(MEETING_ID, PARTICIPANT_ALICE, t0 + 60000)

    // Offline gap: t0 + 60s to t0 + 100s (40s offline)
    // Session 2: Participant reconnects at t0 + 100s and leaves at t0 + 160s (60s connected)
    recordParticipantReconnect(MEETING_ID, PARTICIPANT_ALICE, t0 + 100000)
    recordParticipantLeave(MEETING_ID, PARTICIPANT_ALICE, t0 + 160000)

    // Alice submits attendance
    const { req, res } = createMockReqRes({
      user: { id: PARTICIPANT_ALICE },
      body: {
        meetingId: MEETING_ID,
        meetingDurationSeconds: 300,
        cameraPermission: true,
        isFinalSubmit: true
      }
    })

    await submitAttendance(req, res)

    assert.equal(res.getStatusCode(), 200)

    // Stored presence must be exactly 60s + 60s = 120s, NOT 160s (offline gap of 40s excluded)
    const record = mockAttendance.get(`${MEETING_ID}:${PARTICIPANT_ALICE}`)
    assert.ok(record)
    assert.equal(record.presence_seconds, 120, 'Offline duration must be excluded from stored attendance duration')
  })

  it('7. Scenario 5: Duplicate attendance updates are idempotent and prevent double-accumulation', async () => {
    const t0 = 1000000
    recordParticipantJoin(MEETING_ID, PARTICIPANT_ALICE, t0)
    recordParticipantLeave(MEETING_ID, PARTICIPANT_ALICE, t0 + 100000) // 100s connected

    // Initial valid submission
    const req1 = createMockReqRes({
      user: { id: PARTICIPANT_ALICE },
      body: {
        meetingId: MEETING_ID,
        meetingDurationSeconds: 300,
        cameraPermission: true,
        isFinalSubmit: true
      }
    })
    await submitAttendance(req1.req, req1.res)
    assert.equal(req1.res.getStatusCode(), 200)

    let record = mockAttendance.get(`${MEETING_ID}:${PARTICIPANT_ALICE}`)
    assert.equal(record.presence_seconds, 100)

    // Duplicate submission (e.g. browser retry or duplicate network call)
    const req2 = createMockReqRes({
      user: { id: PARTICIPANT_ALICE },
      body: {
        meetingId: MEETING_ID,
        meetingDurationSeconds: 300,
        cameraPermission: true,
        isFinalSubmit: true
      }
    })
    await submitAttendance(req2.req, req2.res)
    assert.equal(req2.res.getStatusCode(), 200)
    assert.equal(req2.res.getData().duplicate, true)

    // Presence seconds MUST remain 100, not double-accumulated to 200!
    record = mockAttendance.get(`${MEETING_ID}:${PARTICIPANT_ALICE}`)
    assert.equal(record.presence_seconds, 100, 'Duplicate submission must not re-accumulate presence')
  })

  // --------------------------------------------------------------------------
  // 3. Identity and Authorization Validation
  // --------------------------------------------------------------------------
  it('8. Rejects mismatched client-claimed userId with 403 Forbidden', async () => {
    // Authenticated user is Alice, but client sends Bob's user_id in the body
    const { req, res } = createMockReqRes({
      user: { id: PARTICIPANT_ALICE },
      body: {
        meetingId: MEETING_ID,
        userId: PARTICIPANT_BOB,
        presenceSeconds: 120
      }
    })

    await submitAttendance(req, res)

    assert.equal(res.getStatusCode(), 403)
    assert.match(res.getData().message, /Client-claimed user identity does not match authenticated user/i)
  })

  it('9. Rejects unauthorized and non-existent participants with 403 Forbidden', async () => {
    // User who never joined
    const unadmitted = createMockReqRes({
      user: { id: ATTACKER_USER },
      body: { meetingId: MEETING_ID, presenceSeconds: 50 }
    })
    await submitAttendance(unadmitted.req, unadmitted.res)
    assert.equal(unadmitted.res.getStatusCode(), 403)
    assert.match(unadmitted.res.getData().message, /Access denied/i)
    assert.match(unadmitted.res.getData().reason, /User has not joined this meeting/i)

    // Removed participant
    mockParticipants.set(`${MEETING_ID}:${ATTACKER_USER}`, {
      participant_id: 'part-banned',
      meeting_id: MEETING_ID,
      user_id: ATTACKER_USER,
      participant_status: 'removed'
    })
    const removed = createMockReqRes({
      user: { id: ATTACKER_USER },
      body: { meetingId: MEETING_ID, presenceSeconds: 50 }
    })
    await submitAttendance(removed.req, removed.res)
    assert.equal(removed.res.getStatusCode(), 403)
    assert.match(removed.res.getData().message, /Access denied/i)
    assert.match(removed.res.getData().reason, /User has been removed from this meeting/i)
  })

  it('10. Rejects invalid meeting IDs and non-existent meetings', async () => {
    // Empty meeting ID
    const emptyId = createMockReqRes({
      user: { id: PARTICIPANT_ALICE },
      body: { meetingId: '   ', presenceSeconds: 50 }
    })
    await submitAttendance(emptyId.req, emptyId.res)
    assert.equal(emptyId.res.getStatusCode(), 400)

    // Non-existent meeting
    const missing = createMockReqRes({
      user: { id: PARTICIPANT_ALICE },
      body: { meetingId: '00000000-0000-0000-0000-000000000000', presenceSeconds: 50 }
    })
    await submitAttendance(missing.req, missing.res)
    assert.equal(missing.res.getStatusCode(), 404)
  })

  // --------------------------------------------------------------------------
  // 4. Verification that window.__meetly_simulate_face is removed from production
  // --------------------------------------------------------------------------
  it('11. Production attendance logic contains no __meetly_simulate_face bypass', () => {
    const meetingRoomViewPath = path.resolve(__dirname, '../../src/components/meeting/MeetingRoomView.jsx')
    const fileContent = fs.readFileSync(meetingRoomViewPath, 'utf8')

    assert.ok(
      !fileContent.includes('__meetly_simulate_face'),
      'MeetingRoomView.jsx must NOT contain __meetly_simulate_face bypass'
    )
  })
})
