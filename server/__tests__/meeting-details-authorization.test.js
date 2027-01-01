import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { supabase } from '../config/supabase.js'
import {
  getMeetingDetails,
  getMeetingParticipants
} from '../controllers/meetingController.js'

const ORIG_HOST_ID = '11111111-1111-4111-8111-111111111111'
const ACTIVE_HOST_ID = '22222222-2222-4222-8222-222222222222'
const PARTICIPANT_ID = '33333333-3333-4333-8333-333333333333'
const DISCONNECTED_ID = '66666666-6666-4666-8666-666666666666'
const LEFT_USER_ID = '77777777-7777-4777-8777-777777777777'
const ENROLLING_USER_ID = '88888888-8888-4888-8888-888888888888'
const REMOVED_USER_ID = '44444444-4444-4444-8444-444444444444'
const WAITING_USER_ID = '55555555-5555-4555-8555-555555555555'
const OUTSIDER_ID = '99999999-9999-4999-8999-999999999999'
const MEETING_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const SECRET_HASH = '$2b$10$SUPERSECRETPASSWORDHASHDO_NOT_EXPOSE'

const makeMeeting = (status = 'Active') => ({
  meeting_id: MEETING_ID,
  meeting_title: 'Security Review',
  meeting_code: 'SEC12345',
  room_name: 'meetly-room-sec12345',
  meeting_type: 'private',
  meeting_status: status,
  meeting_password_hash: SECRET_HASH,
  host_id: ORIG_HOST_ID,
  assigned_host_id: ACTIVE_HOST_ID,
  active_host_id: ACTIVE_HOST_ID,
  auto_admit: false,
  enable_ai_analyzer: true,
  enable_ai_attendance: true,
  duration_minutes: 30,
  started_at: '2027-01-01T10:00:00Z',
  scheduled_end_time: '2027-01-01T10:30:00Z',
  ended_at: status === 'Ended' ? '2027-01-01T10:30:00Z' : null,
  extension_count: 0,
  extension_used: false,
  is_deleted: false,
  created_at: '2027-01-01T09:59:00Z',
  updated_at: '2027-01-01T10:00:00Z',
  host: { full_name: 'Original Host' }
})

const participantRows = [
  {
    participant_id: 'p1',
    meeting_id: MEETING_ID,
    user_id: ACTIVE_HOST_ID,
    participant_status: 'joined',
    joined_at: '2027-01-01T10:00:00Z',
    left_at: null,
    device_fingerprint: 'fp-active-host-secret',
    user: { full_name: 'Active Host', email: 'active@meetly.ai' }
  },
  {
    participant_id: 'p2',
    meeting_id: MEETING_ID,
    user_id: PARTICIPANT_ID,
    participant_status: 'joined',
    joined_at: '2027-01-01T10:01:00Z',
    left_at: null,
    device_fingerprint: 'fp-alice-secret',
    user: { full_name: 'Alice Member', email: 'alice@meetly.ai' }
  },
  {
    participant_id: 'p3',
    meeting_id: MEETING_ID,
    user_id: DISCONNECTED_ID,
    participant_status: 'disconnected',
    joined_at: '2027-01-01T10:01:30Z',
    left_at: null,
    device_fingerprint: 'fp-disconnected-secret',
    user: { full_name: 'Disconnected Member', email: 'disc@meetly.ai' }
  },
  {
    participant_id: 'p4',
    meeting_id: MEETING_ID,
    user_id: LEFT_USER_ID,
    participant_status: 'left',
    joined_at: '2027-01-01T10:01:45Z',
    left_at: '2027-01-01T10:10:00Z',
    device_fingerprint: 'fp-left-secret',
    user: { full_name: 'Left Member', email: 'left@meetly.ai' }
  },
  {
    participant_id: 'p5',
    meeting_id: MEETING_ID,
    user_id: ENROLLING_USER_ID,
    participant_status: 'enrolling',
    joined_at: null,
    left_at: null,
    device_fingerprint: 'fp-enrolling-secret',
    user: { full_name: 'Enrolling User', email: 'enrolling@meetly.ai' }
  },
  {
    participant_id: 'p6',
    meeting_id: MEETING_ID,
    user_id: REMOVED_USER_ID,
    participant_status: 'removed',
    joined_at: '2027-01-01T10:02:00Z',
    left_at: '2027-01-01T10:05:00Z',
    device_fingerprint: 'fp-removed-secret',
    user: { full_name: 'Removed User', email: 'removed@meetly.ai' }
  },
  {
    participant_id: 'p7',
    meeting_id: MEETING_ID,
    user_id: WAITING_USER_ID,
    participant_status: 'waiting',
    joined_at: null,
    left_at: null,
    device_fingerprint: 'fp-waiting-secret',
    user: { full_name: 'Waiting User', email: 'waiting@meetly.ai' }
  }
]

const makeRes = () => ({
  statusCode: 200,
  body: null,
  status(code) {
    this.statusCode = code
    return this
  },
  json(data) {
    this.body = data
    return this
  }
})

describe('Meetly AI — getMeetingDetails & getMeetingParticipants Authorization & Sanitization', () => {
  let originalFrom
  let selectedQueries
  let currentMeeting

  beforeEach(() => {
    originalFrom = supabase.from
    selectedQueries = []
    currentMeeting = makeMeeting('Active')
    supabase.from = (table) => {
      const filters = {}
      const chain = {
        select: (cols) => {
          selectedQueries.push({ table, cols })
          return chain
        },
        eq: (col, val) => {
          filters[col] = val
          return chain
        },
        maybeSingle: async () => {
          if (table === 'meetings') {
            if (filters.meeting_id === MEETING_ID || filters.meeting_code === 'SEC12345') {
              return { data: { ...currentMeeting }, error: null }
            }
            return { data: null, error: null }
          }
          if (table === 'participants') {
            const found = participantRows.find((p) => p.user_id === filters.user_id) || null
            return { data: found ? { ...found } : null, error: null }
          }
          return { data: null, error: null }
        },
        then: (resolve) => {
          if (table === 'participants') {
            return resolve({ data: participantRows.map((p) => ({ ...p, user: { ...p.user } })), error: null })
          }
          return resolve({ data: null, error: null })
        }
      }
      return chain
    }
  })

  afterEach(() => {
    supabase.from = originalFrom
  })

  it('1. Supports both GET /api/meetings/:id (req.params.id) and GET /api/meetings/details/:meetingId', async () => {
    const resAlias = makeRes()
    await getMeetingDetails({ params: { id: MEETING_ID }, user: { id: PARTICIPANT_ID } }, resAlias)
    assert.equal(resAlias.statusCode, 200)
    assert.equal(resAlias.body.meeting.meeting_id, MEETING_ID)
    assert.equal('meeting_password_hash' in resAlias.body.meeting, false)

    const resStandard = makeRes()
    await getMeetingDetails({ params: { meetingId: 'SEC12345' }, user: { id: PARTICIPANT_ID } }, resStandard)
    assert.equal(resStandard.statusCode, 200)
    assert.equal(resStandard.body.meeting.meeting_code, 'SEC12345')
  })

  it('2. Rejects unauthenticated callers on both endpoints (401)', async () => {
    const res1 = makeRes()
    await getMeetingDetails({ params: { meetingId: MEETING_ID }, user: null }, res1)
    assert.equal(res1.statusCode, 401)

    const res2 = makeRes()
    await getMeetingParticipants({ params: { meetingId: MEETING_ID }, user: null }, res2)
    assert.equal(res2.statusCode, 401)
  })

  it('3. Rejects unrelated, waiting, enrolling, removed, and left users on active meetings (403)', async () => {
    for (const badUserId of [OUTSIDER_ID, WAITING_USER_ID, ENROLLING_USER_ID, REMOVED_USER_ID, LEFT_USER_ID]) {
      const resDetails = makeRes()
      await getMeetingDetails(
        { params: { meetingId: 'SEC12345' }, user: { id: badUserId }, body: { isHost: true, userId: ORIG_HOST_ID } },
        resDetails
      )
      assert.equal(resDetails.statusCode, 403, `Expected 403 for details with user ${badUserId}`)
      assert.equal(JSON.stringify(resDetails.body).includes(SECRET_HASH), false)

      const resParts = makeRes()
      await getMeetingParticipants(
        { params: { meetingId: MEETING_ID }, user: { id: badUserId }, query: { isHost: 'true' } },
        resParts
      )
      assert.equal(resParts.statusCode, 403, `Expected 403 for participants with user ${badUserId}`)
      assert.equal(JSON.stringify(resParts.body).includes('alice@meetly.ai'), false)
    }
  })

  it('4. Allows disconnected participant during reconnect grace period without exposing emails/fingerprints/hash', async () => {
    const resDetails = makeRes()
    await getMeetingDetails({ params: { id: MEETING_ID }, user: { id: DISCONNECTED_ID } }, resDetails)
    assert.equal(resDetails.statusCode, 200)
    assert.equal('meeting_password_hash' in resDetails.body.meeting, false)
    assert.equal(JSON.stringify(resDetails.body).includes('device_fingerprint'), false)
    assert.equal(JSON.stringify(resDetails.body).includes('alice@meetly.ai'), false)

    const resParts = makeRes()
    await getMeetingParticipants({ params: { meetingId: MEETING_ID }, user: { id: DISCONNECTED_ID } }, resParts)
    assert.equal(resParts.statusCode, 200)
    assert.equal(JSON.stringify(resParts.body).includes('alice@meetly.ai'), false)
  })

  it('5. Allows left participant historical read access ONLY when meeting_status is Ended (still hides emails/fingerprints/hash)', async () => {
    currentMeeting = makeMeeting('Ended')

    const resDetails = makeRes()
    await getMeetingDetails({ params: { meetingId: MEETING_ID }, user: { id: LEFT_USER_ID } }, resDetails)
    assert.equal(resDetails.statusCode, 200)
    assert.equal(resDetails.body.meeting.meeting_status, 'Ended')
    assert.equal('meeting_password_hash' in resDetails.body.meeting, false)
    assert.equal(JSON.stringify(resDetails.body).includes('device_fingerprint'), false)
    assert.equal(JSON.stringify(resDetails.body).includes('alice@meetly.ai'), false)

    const resParts = makeRes()
    await getMeetingParticipants({ params: { meetingId: MEETING_ID }, user: { id: LEFT_USER_ID } }, resParts)
    assert.equal(resParts.statusCode, 200)
    assert.equal(JSON.stringify(resParts.body).includes('alice@meetly.ai'), false)

    // Removed/waiting users remain blocked even on Ended meetings
    const removedRes = makeRes()
    await getMeetingDetails({ params: { meetingId: MEETING_ID }, user: { id: REMOVED_USER_ID } }, removedRes)
    assert.equal(removedRes.statusCode, 403)
  })

  it('6. Original host & active host receive safe details + participant emails, NEVER password hash or device fingerprints', async () => {
    for (const hostId of [ORIG_HOST_ID, ACTIVE_HOST_ID]) {
      const res = makeRes()
      await getMeetingDetails({ params: { meetingId: MEETING_ID }, user: { id: hostId } }, res)
      assert.equal(res.statusCode, 200)
      const raw = JSON.stringify(res.body)
      assert.equal(raw.includes(SECRET_HASH), false)
      assert.equal('meeting_password_hash' in res.body.meeting, false)
      assert.equal(raw.includes('device_fingerprint'), false)
      assert.equal(res.body.participants[1].user.email, 'alice@meetly.ai')
    }
    assert.equal(selectedQueries.some((q) => q.table === 'meetings' && q.cols.includes('*')), false)
  })

  it('7. Joined participant gets meeting details & participants WITHOUT password hash, emails, or device fingerprints', async () => {
    const resDetails = makeRes()
    await getMeetingDetails({ params: { meetingId: MEETING_ID }, user: { id: PARTICIPANT_ID } }, resDetails)
    assert.equal(resDetails.statusCode, 200)
    const rawDetails = JSON.stringify(resDetails.body)
    assert.equal('meeting_password_hash' in resDetails.body.meeting, false)
    assert.equal(rawDetails.includes(SECRET_HASH), false)
    assert.equal(rawDetails.includes('device_fingerprint'), false)
    assert.equal(rawDetails.includes('alice@meetly.ai'), false)
    assert.equal(resDetails.body.participants[1].user.full_name, 'Alice Member')
    assert.equal('email' in resDetails.body.participants[1].user, false)
  })
})
