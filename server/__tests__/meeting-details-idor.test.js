import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import jwt from 'jsonwebtoken'
import meetingRoutes from '../routes/meetings.js'
import { getMeetingDetails, getMeetingParticipants } from '../controllers/meetingController.js'
import { supabase } from '../config/supabase.js'

describe('Meetly AI — Meeting Details & Participants IDOR Security Suite', () => {
  const HOST_ID = '00000000-0000-4000-8000-000000000001'
  const ADMITTED_USER_ID = '00000000-0000-4000-8000-000000000002'
  const WAITING_USER_ID = '00000000-0000-4000-8000-000000000003'
  const REMOVED_USER_ID = '00000000-0000-4000-8000-000000000004'
  const UNRELATED_USER_ID = '00000000-0000-4000-8000-000000000005'

  const MEETING_ID = '11111111-1111-4111-8111-111111111111'
  const MEETING_CODE = 'SEC-IDOR1'
  const OTHER_MEETING_ID = '22222222-2222-4222-8222-222222222222'
  const OTHER_MEETING_CODE = 'SEC-IDOR2'

  let originalSupabaseFrom
  let mockMeetings
  let mockParticipants
  let mockJoinRequests

  const createMockReqRes = ({ params = {}, user = null } = {}) => {
    const req = { params, user }
    let statusCode = 200
    let responseData = null
    const res = {
      status(code) {
        statusCode = code
        return this
      },
      json(data) {
        responseData = data
        return this
      }
    }
    return {
      req,
      res,
      getResult: () => ({ status: statusCode, data: responseData })
    }
  }

  beforeEach(() => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-idor-secret'
    originalSupabaseFrom = supabase.from

    mockMeetings = new Map([
      [
        MEETING_ID,
        {
          meeting_id: MEETING_ID,
          meeting_code: MEETING_CODE,
          room_name: 'room-idor-1',
          meeting_title: 'Private Audit Meeting',
          meeting_type: 'private',
          meeting_status: 'Active',
          meeting_password_hash: '$2b$10$secretHashShouldNeverLeak',
          host_id: HOST_ID,
          active_host_id: HOST_ID,
          assigned_host_id: null,
          enable_ai_attendance: true,
          auto_admit: false,
          is_deleted: false,
          host: { full_name: 'Host User' }
        }
      ],
      [
        OTHER_MEETING_ID,
        {
          meeting_id: OTHER_MEETING_ID,
          meeting_code: OTHER_MEETING_CODE,
          room_name: 'room-idor-2',
          meeting_title: 'Unrelated Meeting',
          meeting_type: 'public',
          meeting_status: 'Active',
          meeting_password_hash: null,
          host_id: UNRELATED_USER_ID,
          active_host_id: UNRELATED_USER_ID,
          assigned_host_id: null,
          enable_ai_attendance: false,
          auto_admit: true,
          is_deleted: false,
          host: { full_name: 'Other Host' }
        }
      ]
    ])

    mockParticipants = [
      {
        participant_id: 'part-admitted',
        meeting_id: MEETING_ID,
        user_id: ADMITTED_USER_ID,
        participant_status: 'joined',
        role: 'participant',
        joined_at: '2026-12-10T06:00:00.000Z',
        left_at: null,
        device_fingerprint: 'fp-admitted-secret',
        cloudflare_participant_id: 'cf-admitted-secret',
        user: { full_name: 'Admitted Alice', email: 'alice@secret.test' }
      },
      {
        participant_id: 'part-removed',
        meeting_id: MEETING_ID,
        user_id: REMOVED_USER_ID,
        participant_status: 'removed',
        role: 'participant',
        joined_at: '2026-12-10T06:00:00.000Z',
        left_at: '2026-12-10T06:05:00.000Z',
        device_fingerprint: 'fp-removed-secret',
        cloudflare_participant_id: 'cf-removed-secret',
        user: { full_name: 'Removed Bob', email: 'bob@secret.test' }
      }
    ]

    mockJoinRequests = [
      {
        id: 'req-waiting-1',
        meeting_code: MEETING_CODE,
        user_id: WAITING_USER_ID,
        status: 'pending'
      }
    ]

    supabase.from = (table) => {
      const state = { filters: {} }
      const applyFilters = (rows) =>
        rows.filter((row) =>
          Object.entries(state.filters).every(([k, v]) => row[k] === v)
        )

      const chain = {
        select() {
          return chain
        },
        eq(col, val) {
          state.filters[col] = val
          return chain
        },
        async maybeSingle() {
          if (table === 'meetings') {
            const matches = applyFilters(Array.from(mockMeetings.values()))
            return { data: matches[0] || null, error: null }
          }
          if (table === 'participants') {
            const matches = applyFilters(mockParticipants)
            return { data: matches[0] || null, error: null }
          }
          if (table === 'meeting_join_requests') {
            const matches = applyFilters(mockJoinRequests)
            return { data: matches[0] || null, error: null }
          }
          return { data: null, error: null }
        },
        then(resolve, reject) {
          let rows = []
          if (table === 'meetings') rows = applyFilters(Array.from(mockMeetings.values()))
          if (table === 'participants') rows = applyFilters(mockParticipants)
          if (table === 'meeting_join_requests') rows = applyFilters(mockJoinRequests)
          return Promise.resolve({ data: rows, error: null }).then(resolve, reject)
        }
      }
      return chain
    }
  })

  afterEach(() => {
    supabase.from = originalSupabaseFrom
  })

  it('1. Authorized host can fetch meeting details and participants without leaking secrets', async () => {
    const { req, res, getResult } = createMockReqRes({
      params: { meetingId: MEETING_CODE },
      user: { id: HOST_ID }
    })
    await getMeetingDetails(req, res)
    const { status, data } = getResult()

    assert.equal(status, 200)
    assert.equal(data.meeting.meeting_id, MEETING_ID)
    assert.equal('meeting_password_hash' in data.meeting, false)
    assert.equal(data.participants.length, 2)
    for (const p of data.participants) {
      assert.equal('device_fingerprint' in p, false)
      assert.equal('cloudflare_participant_id' in p, false)
      assert.equal('email' in (p.user || {}), false)
      assert.ok(p.user?.full_name)
    }

    const partMock = createMockReqRes({
      params: { meetingId: MEETING_ID },
      user: { id: HOST_ID }
    })
    await getMeetingParticipants(partMock.req, partMock.res)
    const partRes = partMock.getResult()
    assert.equal(partRes.status, 200)
    assert.equal(partRes.data.length, 2)
    assert.equal('device_fingerprint' in partRes.data[0], false)
    assert.equal('email' in (partRes.data[0].user || {}), false)
  })

  it('2. Admitted participant can fetch meeting details and sanitized participants', async () => {
    const detailsMock = createMockReqRes({
      params: { meetingId: MEETING_ID },
      user: { id: ADMITTED_USER_ID }
    })
    await getMeetingDetails(detailsMock.req, detailsMock.res)
    const detailsRes = detailsMock.getResult()

    assert.equal(detailsRes.status, 200)
    assert.equal(detailsRes.data.meeting.meeting_code, MEETING_CODE)
    assert.equal('meeting_password_hash' in detailsRes.data.meeting, false)
    assert.equal(detailsRes.data.participants.length, 2)
    assert.equal('email' in (detailsRes.data.participants[0].user || {}), false)

    const partMock = createMockReqRes({
      params: { meetingId: MEETING_CODE },
      user: { id: ADMITTED_USER_ID }
    })
    await getMeetingParticipants(partMock.req, partMock.res)
    assert.equal(partMock.getResult().status, 200)
  })

  it('3. Pending waiting-room user gets minimal meeting metadata with empty participants on details, and 403 on participants list', async () => {
    const detailsMock = createMockReqRes({
      params: { meetingId: MEETING_CODE },
      user: { id: WAITING_USER_ID }
    })
    await getMeetingDetails(detailsMock.req, detailsMock.res)
    const detailsRes = detailsMock.getResult()

    assert.equal(detailsRes.status, 200)
    assert.equal(detailsRes.data.meeting.meeting_id, MEETING_ID)
    assert.deepEqual(detailsRes.data.participants, [])

    const partMock = createMockReqRes({
      params: { meetingId: MEETING_CODE },
      user: { id: WAITING_USER_ID }
    })
    await getMeetingParticipants(partMock.req, partMock.res)
    assert.equal(partMock.getResult().status, 403)
  })

  it('4. Removed participant is denied access to both details and participants', async () => {
    const detailsMock = createMockReqRes({
      params: { meetingId: MEETING_ID },
      user: { id: REMOVED_USER_ID }
    })
    await getMeetingDetails(detailsMock.req, detailsMock.res)
    assert.equal(detailsMock.getResult().status, 403)

    const partMock = createMockReqRes({
      params: { meetingId: MEETING_CODE },
      user: { id: REMOVED_USER_ID }
    })
    await getMeetingParticipants(partMock.req, partMock.res)
    assert.equal(partMock.getResult().status, 403)
  })

  it('5. Unrelated authenticated user cannot access another meeting by ID or code (IDOR blocked)', async () => {
    for (const target of [MEETING_ID, MEETING_CODE]) {
      const detailsMock = createMockReqRes({
        params: { meetingId: target },
        user: { id: UNRELATED_USER_ID }
      })
      await getMeetingDetails(detailsMock.req, detailsMock.res)
      assert.equal(detailsMock.getResult().status, 403)

      const partMock = createMockReqRes({
        params: { meetingId: target },
        user: { id: UNRELATED_USER_ID }
      })
      await getMeetingParticipants(partMock.req, partMock.res)
      assert.equal(partMock.getResult().status, 403)
    }
  })

  it('6. Unauthenticated requests are rejected with 401 via router middleware and controller', async () => {
    const directDetails = createMockReqRes({
      params: { meetingId: MEETING_ID },
      user: null
    })
    await getMeetingDetails(directDetails.req, directDetails.res)
    assert.equal(directDetails.getResult().status, 401)

    const directParts = createMockReqRes({
      params: { meetingId: MEETING_ID },
      user: null
    })
    await getMeetingParticipants(directParts.req, directParts.res)
    assert.equal(directParts.getResult().status, 401)

    const app = express()
    app.use('/api/meetings', meetingRoutes)
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s))
    })

    try {
      const { port } = server.address()
      const res1 = await fetch(`http://127.0.0.1:${port}/api/meetings/details/${MEETING_CODE}`)
      assert.equal(res1.status, 401)

      const res2 = await fetch(`http://127.0.0.1:${port}/api/meetings/participants/${MEETING_CODE}`)
      assert.equal(res2.status, 401)

      const token = jwt.sign({ id: UNRELATED_USER_ID, email: 'other@test.com' }, process.env.JWT_SECRET)
      const res3 = await fetch(`http://127.0.0.1:${port}/api/meetings/details/${MEETING_CODE}`, {
        headers: { Authorization: `Bearer ${token}` }
      })
      assert.equal(res3.status, 403)
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })

  it('7. Invalid or nonexistent meeting identifiers return 400 / 404 cleanly', async () => {
    const emptyMock = createMockReqRes({
      params: { meetingId: '   ' },
      user: { id: HOST_ID }
    })
    await getMeetingDetails(emptyMock.req, emptyMock.res)
    assert.equal(emptyMock.getResult().status, 400)

    const invalidMock = createMockReqRes({
      params: { meetingId: 'bad$id!' },
      user: { id: HOST_ID }
    })
    await getMeetingParticipants(invalidMock.req, invalidMock.res)
    assert.equal(invalidMock.getResult().status, 400)

    const notFoundMock = createMockReqRes({
      params: { meetingId: '99999999-9999-4999-8999-999999999999' },
      user: { id: HOST_ID }
    })
    await getMeetingDetails(notFoundMock.req, notFoundMock.res)
    assert.equal(notFoundMock.getResult().status, 404)
  })
})
