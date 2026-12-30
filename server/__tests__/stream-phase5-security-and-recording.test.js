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
  getRemoteAudioTracks,
  subscribeToRoomAudio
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
  it('1. meetly_meeting call type enforces member-only access, default audio/video, and screenshare-only access requests', () => {
    const cfg = getMeetlyCallTypeConfig()

    // Non-members cannot bypass waiting-room admission
    assert.deepEqual(cfg.grants.user, [])
    assert.deepEqual(cfg.grants.guest, [])
    assert.deepEqual(cfg.grants.anonymous, [])

    // Explicitly added call members get independent mic/camera, NOT screenshare
    assert.deepEqual(cfg.grants.call_member, ['join-call', 'read-call', 'send-audio', 'send-video'])

    // Built-in Stream access requests disabled (custom backend approval workflow is authoritative)
    assert.equal(cfg.settings.audio.access_request_enabled, false)
    assert.equal(cfg.settings.video.access_request_enabled, false)
    assert.equal(cfg.settings.screensharing.access_request_enabled, false)
  })

  it('2. Server-managed call membership add/remove works and kick/block remove membership first', async () => {
    const ops = []
    const client = {
      upsertUsers: async (users) => ops.push(['upsertUsers', users]),
      video: {
        call: (type, id) => ({
          updateCallMembers: async (req) => ops.push(['updateCallMembers', type, id, req]),
          kickUser: async (req) => ops.push(['kickUser', type, id, req]),
          blockUser: async (req) => ops.push(['blockUser', type, id, req])
        })
      }
    }

    await addStreamCallMember({ callId: 'room-1', userId: 'u-admitted', role: 'call_member', options: { client } })
    await removeStreamCallMember({ callId: 'room-1', userId: 'u-admitted', options: { client } })

    assert.deepEqual(ops[0], ['upsertUsers', [{ id: 'u-admitted' }]])
    assert.deepEqual(ops[1], ['updateCallMembers', 'meetly_meeting', 'room-1', { update_members: [{ user_id: 'u-admitted', role: 'call_member' }] }])
    assert.deepEqual(ops[2], ['updateCallMembers', 'meetly_meeting', 'room-1', { remove_members: ['u-admitted'] }])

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
          { user_id: 'host-old', role: 'call_member' }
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

  it('5. StreamPermissionControls handles host screen-share approval/revocation and attendee confirmation modal without mic/cam requests', () => {
    const src = fs.readFileSync(
      path.join(repoRoot, 'src/components/meeting/StreamPermissionControls.jsx'),
      'utf8'
    )
    assert.ok(src.includes('stream-host-permission-panel'))
    assert.ok(src.includes('stream-attendee-permission-bar'))
    assert.ok(src.includes('screen-share-request-modal'))
    assert.ok(src.includes('STREAM_PERMISSIONS.SCREENSHARE'))
    assert.equal(src.includes('STREAM_PERMISSIONS.SEND_AUDIO'), false)
    assert.equal(src.includes('STREAM_PERMISSIONS.SEND_VIDEO'), false)
    assert.ok(src.includes('onApproveRequest'))
    assert.ok(src.includes('onRejectRequest'))
    assert.ok(src.includes('onRevokePermission'))
    assert.ok(src.includes('onCancelSelfRequest'))
  })

  it('6. subscribeToRoomAudio dynamically captures Stream joins, unmutes, track replacements, screenshare audio, leaves & cleanup', () => {
    const makeSubject = (initial) => {
      const listeners = new Set()
      let unsubCount = 0
      return {
        getUnsubCount: () => unsubCount,
        subscribe: (fn) => {
          listeners.add(fn)
          fn(initial)
          return {
            unsubscribe: () => {
              unsubCount += 1
              listeners.delete(fn)
            }
          }
        },
        emit: (val) => {
          for (const fn of listeners) fn(val)
        }
      }
    }

    const localTrack = makeAudioTrack('local-1')
    const bobMic1 = makeAudioTrack('bob-mic-1')
    const bobMic2 = makeAudioTrack('bob-mic-2')
    const bobShare = makeAudioTrack('bob-share-audio')

    const local$ = makeSubject({ sessionId: 's-host', audioStream: makeStream([localTrack]) })
    const remote$ = makeSubject([])
    const room = { state: { callingState: 'joined', localParticipant$: local$, remoteParticipants$: remote$ } }

    const added = []
    const removed = []
    const unsubscribe = subscribeToRoomAudio({
      provider: 'stream',
      room,
      onTrackAdded: (ev) => added.push(ev),
      onTrackRemoved: (ev) => removed.push(ev)
    })

    // 1. Host local mic captured immediately
    assert.equal(added.length, 1)
    assert.equal(added[0].id, 'local-mic')
    assert.strictEqual(added[0].track, localTrack)

    // 2. Attendee joins muted after recording starts (no remote audio yet)
    remote$.emit([{ sessionId: 's-bob', audioStream: null }])
    assert.equal(added.length, 1)

    // 3. Attendee unmutes after recording starts
    remote$.emit([{ sessionId: 's-bob', audioStream: makeStream([bobMic1]) }])
    assert.equal(added.length, 2)
    assert.equal(added[1].id, 'stream-s-bob-audio')
    assert.strictEqual(added[1].track, bobMic1)

    // Duplicate emission must NOT duplicate track
    remote$.emit([{ sessionId: 's-bob', audioStream: makeStream([bobMic1]) }])
    assert.equal(added.length, 2)

    // 4. Track replacement + screen-share audio enabled
    remote$.emit([
      {
        sessionId: 's-bob',
        audioStream: makeStream([bobMic2]),
        screenShareAudioStream: makeStream([bobShare])
      }
    ])
    assert.equal(removed.some((r) => r.id === 'stream-s-bob-audio' && r.track === bobMic1), true)
    assert.equal(added.some((a) => a.id === 'stream-s-bob-audio' && a.track === bobMic2), true)
    assert.equal(added.some((a) => a.id === 'stream-s-bob-screenshare-audio' && a.track === bobShare), true)

    // 5. Attendee leaves during recording
    remote$.emit([])
    assert.equal(removed.some((r) => r.id === 'stream-s-bob-audio' && r.track === bobMic2), true)
    assert.equal(removed.some((r) => r.id === 'stream-s-bob-screenshare-audio' && r.track === bobShare), true)

    // 6. Recording stops and cleans up all subscriptions idempotently
    unsubscribe()
    unsubscribe()
    assert.equal(local$.getUnsubCount(), 1)
    assert.equal(remote$.getUnsubCount(), 1)
    const countBefore = added.length
    remote$.emit([{ sessionId: 's-late', audioStream: makeStream([makeAudioTrack('late-mic')]) }])
    assert.equal(added.length, countBefore)
  })
})
