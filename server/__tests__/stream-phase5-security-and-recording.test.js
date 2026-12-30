import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  getMeetlyCallTypeConfig,
  addStreamCallMember,
  removeStreamCallMember,
  moderateStreamParticipant,
  transferStreamHostPermissions
} from '../config/streamVideo.js'
import {
  detectProvider,
  getLocalMicTrack,
  getRemoteAudioTracks
} from '../../src/components/meeting/screenRecorderAudioUtils.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '../..')

const makeAudioTrack = (id) => ({
  id,
  kind: 'audio',
  readyState: 'live'
})

const makeStream = (tracks) => ({
  getAudioTracks: () => tracks.filter((t) => t.kind === 'audio')
})

describe('Meetly AI — Phase 5: Token Security, Call Membership, Permissions UI & Recording', () => {
  it('1. meetly_meeting call type enforces member-only access and enables access_request_enabled', () => {
    const cfg = getMeetlyCallTypeConfig()

    // Non-members cannot bypass waiting-room admission
    assert.deepEqual(cfg.grants.user, [])
    assert.deepEqual(cfg.grants.guest, [])
    assert.deepEqual(cfg.grants.anonymous, [])

    // Explicitly added members/attendees can join receive-only
    assert.deepEqual(cfg.grants.call_member, ['join-call', 'read-call'])
    assert.deepEqual(cfg.grants.attendee, ['join-call', 'read-call'])

    // Permission requests enabled for audio, video, and screensharing
    assert.equal(cfg.settings.audio.access_request_enabled, true)
    assert.equal(cfg.settings.video.access_request_enabled, true)
    assert.equal(cfg.settings.screensharing.access_request_enabled, true)
  })

  it('2. Server-managed call membership add/remove works and kick/block remove membership first', async () => {
    const ops = []
    const client = {
      video: {
        call: (type, id) => ({
          updateCallMembers: async (req) => ops.push(['updateCallMembers', type, id, req]),
          kickUser: async (req) => ops.push(['kickUser', type, id, req]),
          blockUser: async (req) => ops.push(['blockUser', type, id, req])
        })
      }
    }

    await addStreamCallMember({ callId: 'room-1', userId: 'u-admitted', role: 'attendee', options: { client } })
    await removeStreamCallMember({ callId: 'room-1', userId: 'u-admitted', options: { client } })

    assert.deepEqual(ops[0], ['updateCallMembers', 'meetly_meeting', 'room-1', { update_members: [{ user_id: 'u-admitted', role: 'attendee' }] }])
    assert.deepEqual(ops[1], ['updateCallMembers', 'meetly_meeting', 'room-1', { remove_members: ['u-admitted'] }])

    ops.length = 0
    await moderateStreamParticipant({ callId: 'room-1', action: 'kick', targetUserId: 'u-bad', options: { client } })
    assert.deepEqual(ops[0], ['updateCallMembers', 'meetly_meeting', 'room-1', { remove_members: ['u-bad'] }])
    assert.deepEqual(ops[1], ['kickUser', 'meetly_meeting', 'room-1', { user_id: 'u-bad' }])

    ops.length = 0
    await moderateStreamParticipant({ callId: 'room-1', action: 'block', targetUserId: 'u-banned', options: { client } })
    assert.deepEqual(ops[0], ['updateCallMembers', 'meetly_meeting', 'room-1', { remove_members: ['u-banned'] }])
    assert.deepEqual(ops[1], ['blockUser', 'meetly_meeting', 'room-1', { user_id: 'u-banned' }])
  })

  it('3. Host transfer updates Stream call member roles alongside permissions', async () => {
    const memberUpdates = []
    const permUpdates = []
    const client = {
      video: {
        call: () => ({
          updateCallMembers: async (req) => memberUpdates.push(req),
          updateUserPermissions: async (req) => permUpdates.push(req)
        })
      }
    }

    await transferStreamHostPermissions({
      callId: 'room-1',
      previousHostId: 'host-old',
      newHostId: 'host-new',
      options: { client }
    })

    assert.deepEqual(memberUpdates, [
      {
        update_members: [
          { user_id: 'host-new', role: 'host' },
          { user_id: 'host-old', role: 'attendee' }
        ]
      }
    ])
    assert.equal(permUpdates.length, 2)
  })

  it('4. screenRecorderAudioUtils detects Stream and extracts local, remote, and screenshare audio tracks', () => {
    const localMic = makeAudioTrack('local-mic')
    const remoteMic = makeAudioTrack('remote-mic')
    const shareAudio = makeAudioTrack('share-audio')

    const localParticipant = {
      id: 's-local',
      isStream: true,
      audioTrack: null,
      rawParticipant: { audioStream: makeStream([localMic]) }
    }

    const remoteParticipant = {
      id: 's-remote',
      isStream: true,
      audioTrack: null,
      screenShareTracks: { video: null, audio: null },
      rawParticipant: {
        audioStream: makeStream([remoteMic]),
        screenShareAudioStream: makeStream([shareAudio])
      }
    }

    const room = { state: { callingState: 'joined' } }

    assert.equal(detectProvider({ room, localParticipant }), 'stream')
    assert.equal(detectProvider({ participants: [remoteParticipant] }), 'stream')

    // Local mic extraction from rawParticipant.audioStream
    assert.strictEqual(getLocalMicTrack({ room, localParticipant }), localMic)

    // Remote mic + screenshare audio extraction
    const remoteTracks = getRemoteAudioTracks({
      room,
      participants: [remoteParticipant]
    })
    assert.equal(remoteTracks.length, 2)
    assert.strictEqual(remoteTracks[0].track, remoteMic)
    assert.equal(remoteTracks[0].id, 'stream-s-remote-audio')
    assert.strictEqual(remoteTracks[1].track, shareAudio)
    assert.equal(remoteTracks[1].id, 'stream-s-remote-screenshare-audio')

    // Cloudflare path still unaffected
    const cfMic = makeAudioTrack('cf-mic')
    assert.equal(detectProvider({ activeProvider: 'cloudflare' }), 'cloudflare')
    assert.strictEqual(
      getLocalMicTrack({ provider: 'cloudflare', localParticipant: { audioTrack: cfMic } }),
      cfMic
    )
  })

  it('5. StreamPermissionControls exposes separate attendee requests and host approval/revocation', () => {
    const src = fs.readFileSync(
      path.join(repoRoot, 'src/components/meeting/StreamPermissionControls.jsx'),
      'utf8'
    )
    assert.ok(src.includes('stream-host-permission-panel'))
    assert.ok(src.includes('stream-attendee-permission-bar'))
    assert.ok(src.includes('STREAM_PERMISSIONS.SEND_AUDIO'))
    assert.ok(src.includes('STREAM_PERMISSIONS.SEND_VIDEO'))
    assert.ok(src.includes('STREAM_PERMISSIONS.SCREENSHARE'))
    assert.ok(src.includes('onApproveRequest'))
    assert.ok(src.includes('onRejectRequest'))
    assert.ok(src.includes('onRevokePermission'))
    assert.ok(src.includes('onCancelSelfRequest'))
  })
})
