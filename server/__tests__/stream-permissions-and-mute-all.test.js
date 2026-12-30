import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import {
  getMeetlyCallTypeConfig,
  STREAM_ATTENDEE_BASE_CAPABILITIES,
  STREAM_ATTENDEE_REQUESTABLE_CAPABILITIES,
  moderateStreamParticipant
} from '../config/streamVideo.js'
import {
  requestScreenShare,
  cancelScreenShareRequest,
  approveScreenShareRequest,
  rejectScreenShareRequest,
  revokeScreenSharePermission,
  verifyScreenShareAuthorization,
  getScreenShareStatus,
  setScreenShareDeps,
  resetScreenShareDeps,
  clearScreenShareStore,
  SCREEN_SHARE_REQUEST_TTL_MS
} from '../controllers/screenShareController.js'
import {
  toggleMuteAll,
  meetingMuteAllStore,
  setStreamModerationService,
  resetStreamModerationService
} from '../controllers/securityController.js'

const HOST_ID = 'host-uuid-0001'
const ALICE_ID = 'alice-uuid-0002'
const BOB_ID = 'bob-uuid-0003'
const OUTSIDER_ID = 'outsider-uuid-9999'

const baseMeeting = {
  meeting_id: '33333333-3333-4333-8333-333333333333',
  meeting_code: 'PERM1234',
  room_name: 'meetly-room-perm1234',
  host_id: HOST_ID,
  active_host_id: HOST_ID,
  meeting_status: 'Active',
  is_deleted: false
}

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

const makeReq = ({ userId, body = {}, params = {}, emitted = [] }) => ({
  user: { id: userId, name: userId === ALICE_ID ? 'Alice' : userId === BOB_ID ? 'Bob' : 'Host' },
  body,
  params,
  app: {
    get: (key) => {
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

const makeMockSupabase = ({ admittedUserIds = [HOST_ID, ALICE_ID, BOB_ID] } = {}) => ({
  from: (table) => {
    const filters = {}
    const chain = {
      select: () => chain,
      eq: (col, val) => {
        filters[col] = val
        return chain
      },
      maybeSingle: async () => {
        if (table === 'meetings') {
          if (filters.meeting_code === baseMeeting.meeting_code) {
            return { data: baseMeeting, error: null }
          }
          return { data: null, error: null }
        }
        if (table === 'participants') {
          if (admittedUserIds.includes(filters.user_id)) {
            return {
              data: { participant_id: `p-${filters.user_id}`, user_id: filters.user_id, participant_status: 'joined' },
              error: null
            }
          }
          return { data: null, error: null }
        }
        return { data: null, error: null }
      }
    }
    return chain
  }
})

describe('Meetly AI — Camera/Mic Freedom, Screen-Share Approval & Mute All Lock', () => {
  let moderationOps = []
  let fakeNow = 1_700_000_000_000

  beforeEach(() => {
    moderationOps = []
    fakeNow = 1_700_000_000_000
    clearScreenShareStore()
    meetingMuteAllStore.clear()

    setScreenShareDeps({
      supabaseClient: makeMockSupabase(),
      authorizeHostFn: async (code, uid) => {
        if (code !== baseMeeting.meeting_code) return { passed: false, status: 404, message: 'Meeting not found' }
        if (uid !== HOST_ID) return { passed: false, status: 403, message: 'Host privileges required.' }
        return { passed: true, meeting: baseMeeting }
      },
      isStreamConfiguredFn: () => true,
      deriveCallIdFn: (m) => m.room_name,
      moderateParticipantFn: async (args) => {
        moderationOps.push(args)
        return { synced: true }
      },
      nowFn: () => fakeNow
    })

    setStreamModerationService({
      isConfigured: () => true,
      deriveCallId: (m) => m.room_name,
      moderateParticipant: async (args) => {
        moderationOps.push(args)
        return { synced: true }
      }
    })
  })

  afterEach(() => {
    resetScreenShareDeps()
    resetStreamModerationService()
    clearScreenShareStore()
    meetingMuteAllStore.clear()
  })

  it('1 & 2. Participants have camera and microphone capabilities without host approval', () => {
    const cfg = getMeetlyCallTypeConfig()
    assert.ok(STREAM_ATTENDEE_BASE_CAPABILITIES.includes('send-video'))
    assert.ok(STREAM_ATTENDEE_BASE_CAPABILITIES.includes('send-audio'))
    assert.equal(cfg.settings.audio.access_request_enabled, false)
    assert.equal(cfg.settings.video.access_request_enabled, false)
    assert.deepEqual(STREAM_ATTENDEE_REQUESTABLE_CAPABILITIES, ['screenshare'])
  })

  it('3. Screen sharing cannot start without host approval', async () => {
    const res = makeRes()
    await verifyScreenShareAuthorization(
      makeReq({ userId: ALICE_ID, body: { meetingCode: baseMeeting.meeting_code } }),
      res
    )
    assert.equal(res.statusCode, 403)
    assert.equal(res.body.code, 'SCREEN_SHARE_APPROVAL_REQUIRED')
    assert.equal(res.body.authorized, false)
  })

  it('4. Screen-sharing request reaches the host via Socket.IO and prevents duplicates', async () => {
    const emitted = []
    const res1 = makeRes()
    await requestScreenShare(
      makeReq({ userId: ALICE_ID, body: { meetingCode: baseMeeting.meeting_code, approved: true, isHost: true }, emitted }),
      res1
    )
    assert.equal(res1.statusCode, 201)
    assert.equal(res1.body.status, 'pending')
    assert.equal(emitted.length, 1)
    assert.equal(emitted[0].event, 'screen_share_request_created')
    assert.equal(emitted[0].payload.userId, ALICE_ID)

    // Duplicate request rejected with 409
    const res2 = makeRes()
    await requestScreenShare(
      makeReq({ userId: ALICE_ID, body: { meetingCode: baseMeeting.meeting_code }, emitted }),
      res2
    )
    assert.equal(res2.statusCode, 409)
    assert.equal(res2.body.code, 'DUPLICATE_REQUEST')

    // Host sees pending request via status endpoint
    const statusRes = makeRes()
    await getScreenShareStatus(
      makeReq({ userId: HOST_ID, params: { meetingCode: baseMeeting.meeting_code } }),
      statusRes
    )
    assert.equal(statusRes.statusCode, 200)
    assert.equal(statusRes.body.pendingRequests.length, 1)
    assert.equal(statusRes.body.pendingRequests[0].userId, ALICE_ID)
  })

  it('5. Host approval grants Stream screenshare permission and allows sharing', async () => {
    const emitted = []
    await requestScreenShare(makeReq({ userId: ALICE_ID, body: { meetingCode: baseMeeting.meeting_code }, emitted }), makeRes())

    const approveRes = makeRes()
    await approveScreenShareRequest(
      makeReq({ userId: HOST_ID, body: { meetingCode: baseMeeting.meeting_code, targetUserId: ALICE_ID }, emitted }),
      approveRes
    )
    assert.equal(approveRes.statusCode, 200)
    assert.equal(approveRes.body.status, 'approved')
    assert.equal(moderationOps[0].action, 'grant-screenshare')
    assert.equal(moderationOps[0].targetUserId, ALICE_ID)
    assert.ok(emitted.some((e) => e.event === 'screen_share_request_updated' && e.payload.status === 'approved'))

    const verifyRes = makeRes()
    await verifyScreenShareAuthorization(makeReq({ userId: ALICE_ID, body: { meetingCode: baseMeeting.meeting_code } }), verifyRes)
    assert.equal(verifyRes.statusCode, 200)
    assert.equal(verifyRes.body.authorized, true)

    // Host revoke removes approval and revokes Stream permission
    const revokeRes = makeRes()
    await revokeScreenSharePermission(
      makeReq({ userId: HOST_ID, body: { meetingCode: baseMeeting.meeting_code, targetUserId: ALICE_ID }, emitted }),
      revokeRes
    )
    assert.equal(revokeRes.statusCode, 200)
    assert.equal(moderationOps[1].action, 'revoke-screenshare')
    assert.equal(moderationOps[1].targetUserId, ALICE_ID)
  })

  it('6. Host rejection prevents screen sharing', async () => {
    const emitted = []
    await requestScreenShare(makeReq({ userId: ALICE_ID, body: { meetingCode: baseMeeting.meeting_code }, emitted }), makeRes())

    const rejectRes = makeRes()
    await rejectScreenShareRequest(
      makeReq({ userId: HOST_ID, body: { meetingCode: baseMeeting.meeting_code, targetUserId: ALICE_ID }, emitted }),
      rejectRes
    )
    assert.equal(rejectRes.statusCode, 200)
    assert.equal(rejectRes.body.status, 'rejected')
    assert.equal(moderationOps.length, 0)

    const verifyRes = makeRes()
    await verifyScreenShareAuthorization(makeReq({ userId: ALICE_ID, body: { meetingCode: baseMeeting.meeting_code } }), verifyRes)
    assert.equal(verifyRes.statusCode, 403)
  })

  it('7. Participants cannot approve their own or another participant request', async () => {
    await requestScreenShare(makeReq({ userId: ALICE_ID, body: { meetingCode: baseMeeting.meeting_code } }), makeRes())

    const selfApprove = makeRes()
    await approveScreenShareRequest(
      makeReq({ userId: ALICE_ID, body: { meetingCode: baseMeeting.meeting_code, targetUserId: ALICE_ID } }),
      selfApprove
    )
    assert.equal(selfApprove.statusCode, 403)

    const peerApprove = makeRes()
    await approveScreenShareRequest(
      makeReq({ userId: BOB_ID, body: { meetingCode: baseMeeting.meeting_code, targetUserId: ALICE_ID } }),
      peerApprove
    )
    assert.equal(peerApprove.statusCode, 403)
    assert.equal(moderationOps.length, 0)
  })

  it('Handles cancelled and expired screen-sharing requests', async () => {
    await requestScreenShare(makeReq({ userId: ALICE_ID, body: { meetingCode: baseMeeting.meeting_code } }), makeRes())
    const cancelRes = makeRes()
    await cancelScreenShareRequest(makeReq({ userId: ALICE_ID, body: { meetingCode: baseMeeting.meeting_code } }), cancelRes)
    assert.equal(cancelRes.statusCode, 200)
    assert.equal(cancelRes.body.status, 'cancelled')

    await requestScreenShare(makeReq({ userId: BOB_ID, body: { meetingCode: baseMeeting.meeting_code } }), makeRes())
    fakeNow += SCREEN_SHARE_REQUEST_TTL_MS + 1000
    const expiredApprove = makeRes()
    await approveScreenShareRequest(
      makeReq({ userId: HOST_ID, body: { meetingCode: baseMeeting.meeting_code, targetUserId: BOB_ID } }),
      expiredApprove
    )
    assert.equal(expiredApprove.statusCode, 410)
    assert.equal(expiredApprove.body.code, 'EXPIRED')
  })

  it('8, 9, 10 & 11. Mute All mutes & revokes send-audio for non-hosts only; unlock restores send-audio without touching camera', async () => {
    const muteOps = []
    const permOps = []
    const mockClient = {
      video: {
        call: () => ({
          muteUsers: async (req) => muteOps.push(req),
          updateUserPermissions: async (req) => permOps.push(req)
        })
      }
    }

    // Lock: mute only Alice & Bob (NOT host) and revoke ONLY send-audio
    await moderateStreamParticipant({
      callId: 'room-1',
      action: 'mute-all',
      targetUserIds: [ALICE_ID, BOB_ID],
      options: { client: mockClient }
    })

    assert.deepEqual(muteOps, [{ user_ids: [ALICE_ID, BOB_ID], audio: true }])
    assert.deepEqual(permOps, [
      { user_id: ALICE_ID, revoke_permissions: ['send-audio'] },
      { user_id: BOB_ID, revoke_permissions: ['send-audio'] }
    ])
    // Camera ('send-video') and screenshare are NEVER revoked by Mute All
    assert.equal(JSON.stringify(permOps).includes('send-video'), false)
    assert.equal(JSON.stringify(permOps).includes('screenshare'), false)

    // Unlock: restore ONLY send-audio for non-hosts
    permOps.length = 0
    await moderateStreamParticipant({
      callId: 'room-1',
      action: 'unlock-all',
      targetUserIds: [ALICE_ID, BOB_ID],
      options: { client: mockClient }
    })
    assert.deepEqual(permOps, [
      { user_id: ALICE_ID, grant_permissions: ['send-audio'] },
      { user_id: BOB_ID, grant_permissions: ['send-audio'] }
    ])
    assert.equal(JSON.stringify(permOps).includes('send-video'), false)
    assert.equal(JSON.stringify(permOps).includes('screenshare'), false)
  })

  it('12. Unauthorized outsider cannot request screen share or trigger Mute All', async () => {
    const outsiderReq = makeRes()
    await requestScreenShare(
      makeReq({ userId: OUTSIDER_ID, body: { meetingCode: baseMeeting.meeting_code } }),
      outsiderReq
    )
    assert.equal(outsiderReq.statusCode, 403)

    // Verify toggleMuteAll rejects unauthorized non-host via auth helper
    const unauthRes = makeRes()
    await toggleMuteAll(
      makeReq({ userId: ALICE_ID, body: { meetingCode: baseMeeting.meeting_code, muteAllEnabled: true } }),
      unauthRes
    )
    assert.ok(unauthRes.statusCode === 403 || unauthRes.statusCode === 404)
  })
})
