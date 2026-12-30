import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import jwt from 'jsonwebtoken'
import {
  STREAM_CALL_TYPE,
  STREAM_HOST_CAPABILITIES,
  STREAM_HOST_MODERATION_CAPABILITIES,
  STREAM_ATTENDEE_BASE_CAPABILITIES,
  getMeetlyCallTypeConfig,
  authorizeStreamCallSession,
  generateStreamUserToken,
  transferStreamHostPermissions,
  moderateStreamParticipant
} from '../config/streamVideo.js'
import { createStreamSessionHandler } from '../controllers/streamController.js'
import {
  resolveEffectiveProvider,
  shouldMountProvider
} from '../../src/components/meeting/providerSelectionUtils.js'
import {
  STREAM_PERMISSIONS,
  requestStreamPermissions,
  approveStreamPermissionRequest,
  revokeStreamPermissions,
  createPermissionRequestStore
} from '../../src/components/meeting/streamPermissionUtils.js'

const TEST_SECRET = 'phase4_test_stream_secret_never_leak'
const TEST_KEY = 'phase4_test_stream_key'

const makeMockSupabase = ({ meeting = null, participant = null, ban = null } = {}) => ({
  from: (table) => {
    const chain = {
      select: () => chain,
      eq: () => chain,
      maybeSingle: async () => {
        if (table === 'meetings') return { data: meeting, error: null }
        if (table === 'participants') return { data: participant, error: null }
        if (table === 'meeting_device_bans') return { data: ban, error: null }
        return { data: null, error: null }
      }
    }
    return chain
  }
})

const makeMockRes = () => {
  const res = {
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
  }
  return res
}

const baseMeeting = {
  meeting_id: '11111111-1111-4111-8111-111111111111',
  meeting_code: 'MEET1234',
  room_name: 'meetly-room-meet1234',
  host_id: 'host-uuid-0001',
  assigned_host_id: null,
  active_host_id: 'host-uuid-0001',
  meeting_status: 'Active',
  is_deleted: false
}

describe('Meetly AI — Phase 4: Stream Workflow, Auth, Permissions & Moderation', () => {
  it('1. Controlled provider selection defaults to Cloudflare and never mounts both providers', () => {
    // Default (flag off) -> Cloudflare
    assert.equal(resolveEffectiveProvider({ cloudflareToken: 'cf-tok' }), 'cloudflare')
    assert.deepEqual(shouldMountProvider({ effectiveProvider: 'cloudflare', cloudflareToken: 'cf-tok' }), {
      mountCloudflare: true,
      mountStream: false,
      mountLiveKit: false,
      hasUsableCredentials: true,
      selectedProvider: 'cloudflare'
    })

    // Opt-in Stream -> ONLY Stream mounts
    assert.equal(resolveEffectiveProvider({ cloudflareToken: 'cf-tok', streamEnabled: true }), 'stream')
    const streamMount = shouldMountProvider({
      effectiveProvider: 'stream',
      cloudflareToken: 'cf-tok',
      streamEnabled: true
    })
    assert.equal(streamMount.mountStream, true)
    assert.equal(streamMount.mountCloudflare, false)
    assert.equal(streamMount.selectedProvider, 'stream')

    // Missing Stream config falls back gracefully to Cloudflare
    assert.equal(
      resolveEffectiveProvider({ cloudflareToken: 'cf-tok', streamEnabled: true, streamConfigured: false }),
      'cloudflare'
    )
  })

  it('2. meetly_meeting call type gives host full publish+moderation and attendee receive-only', () => {
    const cfg = getMeetlyCallTypeConfig()
    assert.equal(cfg.name, STREAM_CALL_TYPE)
    assert.ok(cfg.grants.host.includes('send-audio'))
    assert.ok(cfg.grants.host.includes('send-video'))
    assert.ok(cfg.grants.host.includes('screenshare'))
    assert.ok(cfg.grants.host.includes('update-call-permissions'))
    assert.ok(cfg.grants.host.includes('end-call'))

    // Attendees start receive-only (Stream built-in call_member role)
    assert.deepEqual(cfg.grants.call_member, ['join-call', 'read-call'])
    assert.equal(cfg.grants.call_member.includes('send-audio'), false)
    assert.equal(cfg.grants.call_member.includes('send-video'), false)
    assert.equal(cfg.grants.call_member.includes('screenshare'), false)
    assert.equal(cfg.settings.audio.mic_default_on, false)
    assert.equal(cfg.settings.video.camera_default_on, false)
  })

  it('3. authorizeStreamCallSession enforces host, admission, ban, lock, ended & missing rules', async () => {
    // Active host
    const hostAuth = await authorizeStreamCallSession({
      userId: 'host-uuid-0001',
      meetingIdOrCode: baseMeeting.meeting_id,
      supabaseClient: makeMockSupabase({ meeting: baseMeeting })
    })
    assert.equal(hostAuth.authorized, true)
    assert.equal(hostAuth.role, 'host')
    assert.equal(hostAuth.canCreateCall, true)
    assert.deepEqual(hostAuth.capabilities, STREAM_HOST_CAPABILITIES)

    // Admitted attendee
    const attendeeAuth = await authorizeStreamCallSession({
      userId: 'user-uuid-0002',
      meetingIdOrCode: baseMeeting.meeting_code,
      supabaseClient: makeMockSupabase({
        meeting: baseMeeting,
        participant: { participant_id: 'p1', participant_status: 'joined' }
      })
    })
    assert.equal(attendeeAuth.authorized, true)
    assert.equal(attendeeAuth.role, 'call_member')
    assert.equal(attendeeAuth.canCreateCall, false)
    assert.deepEqual(attendeeAuth.capabilities, STREAM_ATTENDEE_BASE_CAPABILITIES)

    // Pending / unadmitted attendee rejected
    const pendingAuth = await authorizeStreamCallSession({
      userId: 'user-uuid-pending',
      meetingIdOrCode: baseMeeting.meeting_code,
      supabaseClient: makeMockSupabase({
        meeting: baseMeeting,
        participant: { participant_id: 'p2', participant_status: 'waiting' }
      })
    })
    assert.equal(pendingAuth.authorized, false)
    assert.equal(pendingAuth.status, 403)
    assert.equal(pendingAuth.code, 'MEETING_ADMISSION_REQUIRED')

    // Removed participant rejected
    const removedAuth = await authorizeStreamCallSession({
      userId: 'user-uuid-removed',
      meetingIdOrCode: baseMeeting.meeting_code,
      supabaseClient: makeMockSupabase({
        meeting: baseMeeting,
        participant: { participant_id: 'p3', participant_status: 'removed' }
      })
    })
    assert.equal(removedAuth.authorized, false)
    assert.equal(removedAuth.code, 'PARTICIPANT_REMOVED')

    // Device-banned participant rejected
    const bannedAuth = await authorizeStreamCallSession({
      userId: 'user-uuid-banned',
      meetingIdOrCode: baseMeeting.meeting_code,
      deviceFingerprint: 'fp-bad',
      supabaseClient: makeMockSupabase({
        meeting: baseMeeting,
        ban: { id: 'ban-1' }
      })
    })
    assert.equal(bannedAuth.authorized, false)
    assert.equal(bannedAuth.code, 'DEVICE_BANNED')

    // Locked meeting rejects attendee but allows active host
    const lockedMeeting = { ...baseMeeting, meeting_status: 'Locked' }
    const lockedAttendee = await authorizeStreamCallSession({
      userId: 'user-uuid-0002',
      meetingIdOrCode: baseMeeting.meeting_code,
      supabaseClient: makeMockSupabase({
        meeting: lockedMeeting,
        participant: { participant_id: 'p1', participant_status: 'joined' }
      })
    })
    assert.equal(lockedAttendee.authorized, false)
    assert.equal(lockedAttendee.code, 'MEETING_LOCKED')

    // Ended meeting rejected
    const endedRes = await authorizeStreamCallSession({
      userId: 'host-uuid-0001',
      meetingIdOrCode: baseMeeting.meeting_code,
      supabaseClient: makeMockSupabase({ meeting: { ...baseMeeting, meeting_status: 'Ended' } })
    })
    assert.equal(endedRes.authorized, false)
    assert.equal(endedRes.status, 410)

    // Missing meeting rejected
    const missingRes = await authorizeStreamCallSession({
      userId: 'host-uuid-0001',
      meetingIdOrCode: 'UNKNOWN',
      supabaseClient: makeMockSupabase({ meeting: null })
    })
    assert.equal(missingRes.authorized, false)
    assert.equal(missingRes.status, 404)
  })

  it('4. POST /api/stream/session ignores spoofed isHost/role, gates getOrCreate to hosts, adds call member, and issues standard user JWT', async () => {
    let getOrCreateCalls = 0
    const memberOps = []
    const mockClient = {
      video: {
        call: () => ({
          getOrCreate: async () => {
            getOrCreateCalls += 1
          },
          updateCallMembers: async (req) => {
            memberOps.push(req)
          }
        })
      }
    }

    const handler = createStreamSessionHandler({
      supabaseClient: makeMockSupabase({
        meeting: baseMeeting,
        participant: { participant_id: 'p1', participant_status: 'joined' }
      }),
      getConfig: () => ({ apiKey: TEST_KEY, apiSecret: TEST_SECRET }),
      getClient: () => mockClient,
      generateUserToken: (uid) =>
        generateStreamUserToken(uid, {
          configOverrides: { apiKey: TEST_KEY, apiSecret: TEST_SECRET }
        })
    })

    // Attendee tries to spoof isHost=true & role='host'
    const attendeeRes = makeMockRes()
    await handler(
      {
        user: { id: 'user-uuid-0002' },
        body: { meetingId: baseMeeting.meeting_code, isHost: true, role: 'host' }
      },
      attendeeRes
    )
    assert.equal(attendeeRes.statusCode, 200)
    assert.equal(attendeeRes.body.role, 'call_member')
    assert.equal(attendeeRes.body.isHost, false)
    assert.equal(attendeeRes.body.canCreateCall, false)
    assert.equal(attendeeRes.body.tokenType, 'user')
    assert.equal(getOrCreateCalls, 0, 'Attendee must NEVER trigger getOrCreate')
    assert.deepEqual(memberOps, [{ update_members: [{ user_id: 'user-uuid-0002', role: 'call_member' }] }])
    assert.ok(!JSON.stringify(attendeeRes.body).includes(TEST_SECRET))

    const decoded = jwt.verify(attendeeRes.body.token, TEST_SECRET)
    assert.equal(decoded.user_id, 'user-uuid-0002')
    assert.equal(decoded.call_cids, undefined, 'Must issue standard user token, NOT call_cids call token')

    // Host triggers getOrCreate
    const hostRes = makeMockRes()
    await handler(
      {
        user: { id: 'host-uuid-0001' },
        body: { meetingId: baseMeeting.meeting_id }
      },
      hostRes
    )
    assert.equal(hostRes.statusCode, 200)
    assert.equal(hostRes.body.role, 'host')
    assert.equal(hostRes.body.canCreateCall, true)
    assert.equal(hostRes.body.tokenType, 'user')
    assert.equal(getOrCreateCalls, 1)
  })

  it('5. Request-to-speak and host approval enforce granular permissions', async () => {
    const ops = []
    const call = {
      requestPermissions: async (payload) => ops.push(['request', payload.permissions]),
      grantPermissions: async (userId, perms) => ops.push(['grant', userId, perms]),
      revokePermissions: async (userId, perms) => ops.push(['revoke', userId, perms])
    }

    // Mic request does NOT request video or screenshare
    await requestStreamPermissions({ call, permissions: [STREAM_PERMISSIONS.SEND_AUDIO] })
    assert.deepEqual(ops[0], ['request', ['send-audio']])

    // Separate video request
    await requestStreamPermissions({ call, permissions: [STREAM_PERMISSIONS.SEND_VIDEO] })
    assert.deepEqual(ops[1], ['request', ['send-video']])

    // Host approves ONLY requested mic permission
    await approveStreamPermissionRequest({ call, userId: 'u2', permissions: ['send-audio'] })
    assert.deepEqual(ops[2], ['grant', 'u2', ['send-audio']])

    // Host revokes granted permission
    await revokeStreamPermissions({ call, userId: 'u2', permissions: ['send-audio'] })
    assert.deepEqual(ops[3], ['revoke', 'u2', ['send-audio']])

    // Store tracks, merges, rejects, and clears requests
    const store = createPermissionRequestStore()
    store.add({ user: { id: 'u2', name: 'Bob' }, permissions: ['send-audio'] })
    store.add({ user: { id: 'u2', name: 'Bob' }, permissions: ['send-video'] })
    assert.equal(store.size(), 1)
    assert.deepEqual(store.get('u2').permissions, ['send-audio', 'send-video'])
    store.remove('u2')
    assert.equal(store.size(), 0)
  })

  it('6. Host transfer promotes new host and revokes moderation capabilities from old host', async () => {
    const calls = []
    const client = {
      video: {
        call: (type, id) => ({
          updateUserPermissions: async (req) => calls.push({ type, id, req })
        })
      }
    }

    const res = await transferStreamHostPermissions({
      callId: 'meetly-room-1',
      previousHostId: 'old-host',
      newHostId: 'new-host',
      options: { client }
    })

    assert.equal(res.synced, true)
    assert.equal(calls.length, 2)
    assert.equal(calls[0].req.user_id, 'new-host')
    assert.deepEqual(calls[0].req.grant_permissions, STREAM_HOST_CAPABILITIES)
    assert.equal(calls[1].req.user_id, 'old-host')
    assert.deepEqual(calls[1].req.revoke_permissions, STREAM_HOST_MODERATION_CAPABILITIES)
  })

  it('7. Moderation helpers invoke kick, block, mute, mute-all, and end on Stream call', async () => {
    const ops = []
    const client = {
      video: {
        call: () => ({
          kickUser: async (r) => ops.push(['kick', r]),
          blockUser: async (r) => ops.push(['block', r]),
          muteUsers: async (r) => ops.push(['mute', r]),
          end: async () => ops.push(['end'])
        })
      }
    }

    await moderateStreamParticipant({ callId: 'c1', action: 'kick', targetUserId: 'u9', options: { client } })
    await moderateStreamParticipant({ callId: 'c1', action: 'block', targetUserId: 'u9', options: { client } })
    await moderateStreamParticipant({ callId: 'c1', action: 'mute', targetUserId: 'u9', options: { client } })
    await moderateStreamParticipant({ callId: 'c1', action: 'mute-all', options: { client } })
    await moderateStreamParticipant({ callId: 'c1', action: 'end', options: { client } })

    assert.deepEqual(ops, [
      ['kick', { user_id: 'u9' }],
      ['block', { user_id: 'u9' }],
      ['mute', { user_ids: ['u9'], audio: true }],
      ['mute', { mute_all_users: true, audio: true }],
      ['end']
    ])
  })
})
