import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { supabase } from '../config/supabase.js'
import {
  assignHost,
  removeAssignedHost,
  setHostStreamSync,
  resetHostStreamSync
} from '../controllers/hostController.js'
import {
  leaveMeeting,
  setStreamMeetingService,
  resetStreamMeetingService
} from '../controllers/meetingController.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '../..')

const ORIG_HOST = '11111111-1111-4111-8111-111111111111'
const DESIGNATED = '22222222-2222-4222-8222-222222222222'
const FALLBACK = '33333333-3333-4333-8333-333333333333'
const MEETING_ID = '44444444-4444-4444-8444-444444444444'
const ROOM_NAME = 'meetly-room-host-test'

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

const makeSockets = (userIds) => {
  const userMap = new Map()
  for (const id of userIds) {
    userMap.set(id.toLowerCase(), new Set([`sock-${id}`]))
  }
  const roomMap = new Map()
  roomMap.set(ROOM_NAME, userMap)
  return roomMap
}

const makeReq = ({ userId, body = {}, params = {}, connectedUsers = [ORIG_HOST, DESIGNATED, FALLBACK], emitted = [] }) => ({
  user: { id: userId },
  body,
  params,
  app: {
    get: (key) => {
      if (key === 'roomUserSockets') return makeSockets(connectedUsers)
      if (key === 'io') {
        return {
          to: (room) => ({
            emit: (event, payload) => emitted.push({ room, event, payload })
          })
        }
      }
      return null
    }
  }
})

describe('Meetly AI — Host Management (Immediate / Later / Revoke / Intentional Leave) & Security Screen Share', () => {
  let originalFrom
  let meetingState
  let participantsState
  let streamTransfers

  beforeEach(() => {
    originalFrom = supabase.from
    streamTransfers = []
    meetingState = {
      meeting_id: MEETING_ID,
      meeting_code: 'HOSTTEST',
      room_name: ROOM_NAME,
      host_id: ORIG_HOST,
      assigned_host_id: null,
      active_host_id: ORIG_HOST,
      meeting_status: 'Active',
      is_deleted: false
    }
    participantsState = [
      { participant_id: 'p1', user_id: ORIG_HOST, participant_status: 'joined', joined_at: '2026-01-01T10:00:00Z' },
      { participant_id: 'p2', user_id: DESIGNATED, participant_status: 'joined', joined_at: '2026-01-01T10:01:00Z' },
      { participant_id: 'p3', user_id: FALLBACK, participant_status: 'joined', joined_at: '2026-01-01T10:02:00Z' }
    ]

    setHostStreamSync({
      isConfigured: () => true,
      deriveCallId: (m) => m.room_name,
      transferPermissions: async (args) => {
        streamTransfers.push(args)
        return { synced: true }
      }
    })
    setStreamMeetingService({
      isConfigured: () => true,
      deriveCallId: (m) => m.room_name,
      transferHostPermissions: async (args) => {
        streamTransfers.push(args)
        return { synced: true }
      }
    })

    supabase.from = (table) => {
      const filters = {}
      let updatePayload = null
      const chain = {
        select: () => chain,
        update: (payload) => {
          updatePayload = payload
          return chain
        },
        eq: (col, val) => {
          filters[col] = val
          if (updatePayload) {
            if (table === 'meetings' && col === 'meeting_id') {
              meetingState = { ...meetingState, ...updatePayload }
            }
            if (table === 'participants' && col === 'user_id') {
              participantsState = participantsState.map((p) =>
                p.user_id === val ? { ...p, ...updatePayload } : p
              )
            }
          }
          return chain
        },
        maybeSingle: async () => {
          if (table === 'meetings') return { data: { ...meetingState }, error: null }
          if (table === 'participants') {
            const p = participantsState.find((x) => x.user_id === filters.user_id) || null
            return { data: p ? { ...p } : null, error: null }
          }
          if (table === 'users') {
            return { data: { full_name: filters.id === DESIGNATED ? 'Designated Host' : filters.id === FALLBACK ? 'Fallback Host' : 'Original Host' }, error: null }
          }
          return { data: null, error: null }
        },
        then: (resolve) => {
          if (updatePayload) {
            return resolve({ data: null, error: null })
          }
          if (table === 'participants') {
            const rows = participantsState.filter((p) =>
              (!filters.participant_status || p.participant_status === filters.participant_status)
            )
            return resolve({ data: rows, error: null })
          }
          return resolve({ data: null, error: null })
        }
      }
      return chain
    }
  })

  afterEach(() => {
    supabase.from = originalFrom
    resetHostStreamSync()
    resetStreamMeetingService()
  })

  it('1. Option A (immediate): transfers active_host_id immediately, syncs Stream permissions, preserves host_id', async () => {
    const emitted = []
    const res = makeRes()
    await assignHost(
      makeReq({ userId: ORIG_HOST, params: { meetingId: MEETING_ID }, body: { userId: DESIGNATED, mode: 'immediate' }, emitted }),
      res
    )

    assert.equal(res.statusCode, 200)
    assert.equal(res.body.assignment_mode, 'immediate')
    assert.equal(meetingState.host_id, ORIG_HOST)
    assert.equal(meetingState.assigned_host_id, DESIGNATED)
    assert.equal(meetingState.active_host_id, DESIGNATED)
    assert.equal(streamTransfers.length, 1)
    assert.equal(streamTransfers[0].newHostId, DESIGNATED)
    assert.ok(emitted.some((e) => e.event === 'host_assigned' && e.payload.assignmentMode === 'immediate'))
    assert.ok(emitted.some((e) => e.event === 'active_host_changed' && e.payload.activeHostId === DESIGNATED))
  })

  it('2. Option B (later): saves assigned_host_id only and keeps original host active', async () => {
    const emitted = []
    const res = makeRes()
    await assignHost(
      makeReq({ userId: ORIG_HOST, params: { meetingId: MEETING_ID }, body: { userId: DESIGNATED, mode: 'later' }, emitted }),
      res
    )

    assert.equal(res.statusCode, 200)
    assert.equal(res.body.assignment_mode, 'later')
    assert.equal(meetingState.host_id, ORIG_HOST)
    assert.equal(meetingState.assigned_host_id, DESIGNATED)
    assert.equal(meetingState.active_host_id, ORIG_HOST)
    assert.equal(streamTransfers.length, 0)
    assert.ok(emitted.some((e) => e.event === 'host_assigned' && e.payload.assignmentMode === 'later'))
    assert.equal(emitted.some((e) => e.event === 'active_host_changed'), false)
  })

  it('3. Revoking pending future assignment clears assigned_host_id without changing active host', async () => {
    meetingState.assigned_host_id = DESIGNATED
    meetingState.active_host_id = ORIG_HOST
    const emitted = []
    const res = makeRes()
    await removeAssignedHost(
      makeReq({ userId: ORIG_HOST, params: { meetingId: MEETING_ID }, emitted }),
      res
    )

    assert.equal(res.statusCode, 200)
    assert.equal(meetingState.assigned_host_id, null)
    assert.equal(meetingState.active_host_id, ORIG_HOST)
    assert.equal(streamTransfers.length, 0)
    assert.ok(emitted.some((e) => e.event === 'host_removed'))
    assert.equal(emitted.some((e) => e.event === 'active_host_changed'), false)
  })

  it('4. Revoking active assigned host restores original host and syncs Stream permissions back', async () => {
    meetingState.assigned_host_id = DESIGNATED
    meetingState.active_host_id = DESIGNATED
    const emitted = []
    const res = makeRes()
    await removeAssignedHost(
      makeReq({ userId: ORIG_HOST, params: { meetingId: MEETING_ID }, emitted }),
      res
    )

    assert.equal(res.statusCode, 200)
    assert.equal(meetingState.assigned_host_id, null)
    assert.equal(meetingState.active_host_id, ORIG_HOST)
    assert.equal(streamTransfers.length, 1)
    assert.equal(streamTransfers[0].newHostId, ORIG_HOST)
    assert.ok(emitted.some((e) => e.event === 'active_host_changed' && e.payload.activeHostId === ORIG_HOST))
  })

  it('5. Rejects unauthorized participants and invalid assignment modes', async () => {
    const unauth = makeRes()
    await assignHost(
      makeReq({ userId: FALLBACK, params: { meetingId: MEETING_ID }, body: { userId: DESIGNATED, mode: 'immediate' } }),
      unauth
    )
    assert.equal(unauth.statusCode, 403)

    const badMode = makeRes()
    await assignHost(
      makeReq({ userId: ORIG_HOST, params: { meetingId: MEETING_ID }, body: { userId: DESIGNATED, mode: 'invalid' } }),
      badMode
    )
    assert.equal(badMode.statusCode, 400)
  })

  it('6. Intentional host departure transfers immediately to designated host, or safely falls back if unavailable', async () => {
    // 6a: designated host is available
    meetingState.assigned_host_id = DESIGNATED
    const emittedA = []
    const resA = makeRes()
    await leaveMeeting(
      makeReq({ userId: ORIG_HOST, body: { meetingId: MEETING_ID }, connectedUsers: [ORIG_HOST, DESIGNATED, FALLBACK], emitted: emittedA }),
      resA
    )
    assert.equal(resA.statusCode, 200)
    assert.equal(meetingState.active_host_id, DESIGNATED)
    assert.ok(emittedA.some((e) => e.event === 'active_host_changed' && e.payload.activeHostId === DESIGNATED && e.payload.reason === 'intentional_leave'))

    // 6b: designated host is disconnected — safe fallback to earliest connected participant
    meetingState.active_host_id = ORIG_HOST
    participantsState = [
      { participant_id: 'p1', user_id: ORIG_HOST, participant_status: 'joined', joined_at: '2026-01-01T10:00:00Z' },
      { participant_id: 'p2', user_id: DESIGNATED, participant_status: 'joined', joined_at: '2026-01-01T10:01:00Z' },
      { participant_id: 'p3', user_id: FALLBACK, participant_status: 'joined', joined_at: '2026-01-01T10:02:00Z' }
    ]
    const emittedB = []
    const resB = makeRes()
    await leaveMeeting(
      makeReq({ userId: ORIG_HOST, body: { meetingId: MEETING_ID }, connectedUsers: [ORIG_HOST, FALLBACK], emitted: emittedB }),
      resB
    )
    assert.equal(resB.statusCode, 200)
    assert.equal(meetingState.active_host_id, FALLBACK)
    assert.ok(emittedB.some((e) => e.event === 'active_host_changed' && e.payload.activeHostId === FALLBACK && e.payload.reason === 'intentional_leave'))
  })

  it('7. Temporary disconnect grace period remains intact in server.js', () => {
    const serverSrc = fs.readFileSync(path.join(repoRoot, 'server/server.js'), 'utf8')
    assert.ok(serverSrc.includes('Starting 30s grace period.'))
    assert.ok(serverSrc.includes('performHostTransfer(roomName, meeting.host_id, activeHostId, io)'))
  })

  it('8. Security panel preserves section order with Host Management (Immediately/Later/Revoke) and Screen Sharing Requests', () => {
    const viewSrc = fs.readFileSync(path.join(repoRoot, 'src/components/meeting/MeetingRoomView.jsx'), 'utf8')
    const adapterSrc = fs.readFileSync(path.join(repoRoot, 'src/components/meeting/StreamVideoAdapter.jsx'), 'utf8')

    const secStart = viewSrc.indexOf('Mute All / Microphone Lock Toggle')
    assert.ok(secStart > 0)
    const secBody = viewSrc.slice(secStart)

    const idxMute = secBody.indexOf('Mute All Participants')
    const idxAuto = secBody.indexOf('Auto Admit Participants')
    const idxWait = secBody.indexOf('Waiting Participants (')
    const idxHost = secBody.indexOf('Host Management')
    const idxShare = secBody.indexOf('Screen Sharing Requests (')
    assert.ok(idxMute > 0 && idxAuto > idxMute && idxWait > idxAuto && idxHost > idxWait && idxShare > idxHost)

    assert.ok(viewSrc.includes('Immediately'))
    assert.ok(viewSrc.includes('Later'))
    assert.ok(viewSrc.includes('Revoke Assignment'))
    assert.ok(viewSrc.includes('No host designated'))
    assert.ok(viewSrc.includes('No screen-sharing requests are pending.'))
    assert.ok(viewSrc.includes('No approved screen shares are active.'))
    assert.ok(viewSrc.includes('Revoke Access'))

    assert.ok(adapterSrc.includes('hideHostPanel={true}'))
    assert.ok(adapterSrc.includes('screenSharePendingRequests={pendingPermissionRequests}'))
    assert.ok(adapterSrc.includes('screenShareApprovedParticipants={approvedParticipants}'))
  })
})
