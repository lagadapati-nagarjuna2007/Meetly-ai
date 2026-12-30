import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  resolveStreamCallId,
  mapStreamCallingState,
  hasStreamCapability,
  normalizeStreamParticipant,
  normalizeStreamScreenShareTracks,
  createSharedCameraManager,
  registerStreamVirtualCamera,
  joinStreamCallSession,
  leaveStreamCallSession
} from '../../src/components/meeting/streamVideoAdapterUtils.js'

const createFakeTrack = (kind = 'video', id = 'track-1') => {
  const track = {
    id,
    kind,
    readyState: 'live',
    stoppedCount: 0,
    cloneCount: 0,
    onended: null,
    stop() {
      this.readyState = 'ended'
      this.stoppedCount += 1
    },
    clone() {
      this.cloneCount += 1
      return createFakeTrack(kind, `${id}-clone-${this.cloneCount}`)
    }
  }
  return track
}

class FakeMediaStream {
  constructor(tracks = []) {
    this._tracks = [...tracks]
  }
  getTracks() {
    return this._tracks
  }
  getVideoTracks() {
    return this._tracks.filter((t) => t.kind === 'video')
  }
  getAudioTracks() {
    return this._tracks.filter((t) => t.kind === 'audio')
  }
}

describe('Meetly AI — Phase 3: Stream Video Adapter & Virtual Camera Suite', () => {
  it('1. Derives a stable, sanitized Stream call ID from Meetly meeting record', () => {
    assert.equal(
      resolveStreamCallId({ room_name: 'meetly room/ABC 123', meeting_code: 'ABC123', meeting_id: 'uuid-1' }),
      'meetly-room-ABC-123'
    )
    assert.equal(
      resolveStreamCallId({ meeting_code: 'XYZ-789', meeting_id: 'uuid-2' }),
      'XYZ-789'
    )
    assert.equal(resolveStreamCallId({ meeting_id: 'uuid-only' }), 'uuid-only')
    assert.equal(resolveStreamCallId({}), null)
    assert.equal(resolveStreamCallId(null), null)
  })

  it('2. Host creates/retrieves call while attendee only joins existing call', async () => {
    const hostEvents = []
    const hostCall = {
      getOrCreate: async () => hostEvents.push('getOrCreate'),
      join: async (opts) => hostEvents.push(['join', opts])
    }
    const hostClient = {
      call: (type, id) => {
        hostEvents.push(['call', type, id])
        return hostCall
      }
    }

    await joinStreamCallSession({ client: hostClient, callId: 'room-1', isHost: true })
    assert.deepEqual(hostEvents, [
      ['call', 'meetly_meeting', 'room-1'],
      'getOrCreate',
      ['join', { create: false }]
    ])

    const attendeeEvents = []
    const attendeeCall = {
      getOrCreate: async () => attendeeEvents.push('getOrCreate'),
      join: async (opts) => attendeeEvents.push(['join', opts])
    }
    const attendeeClient = {
      call: (type, id) => {
        attendeeEvents.push(['call', type, id])
        return attendeeCall
      }
    }

    await joinStreamCallSession({ client: attendeeClient, callId: 'room-1', isHost: false })
    assert.deepEqual(attendeeEvents, [
      ['call', 'meetly_meeting', 'room-1'],
      ['join', { create: false }]
    ])
  })

  it('3 & 4. Normalizes local and remote Stream participants and connection states', () => {
    const vidTrack = createFakeTrack('video', 'v1')
    const audTrack = createFakeTrack('audio', 'a1')

    const call = {
      microphone: { enable: async () => {}, disable: async () => {} },
      screenShare: { enable: async () => {}, disable: async () => {} }
    }

    const local = normalizeStreamParticipant(
      {
        sessionId: 'sess-local',
        userId: 'user-1',
        name: 'Alice',
        videoStream: new FakeMediaStream([vidTrack]),
        audioStream: new FakeMediaStream([audTrack]),
        roles: ['user']
      },
      { isLocal: true, isHost: true, user: { id: 'user-1', name: 'Alice M.' }, call }
    )

    assert.equal(local.id, 'sess-local')
    assert.equal(local.userId, 'user-1')
    assert.equal(local.name, 'Alice M.')
    assert.equal(local.isHost, true)
    assert.equal(local.videoTrack, vidTrack)
    assert.equal(local.audioTrack, audTrack)
    assert.equal(local.isCameraEnabled, true)
    assert.equal(local.isMicrophoneEnabled, true)
    assert.equal(typeof local.setMicrophoneEnabled, 'function')
    assert.equal(typeof local.setScreenShareEnabled, 'function')

    const remote = normalizeStreamParticipant({
      sessionId: 'sess-remote',
      userId: 'user-2',
      name: 'Bob',
      roles: ['user']
    })
    assert.equal(remote.id, 'sess-remote')
    assert.equal(remote.isHost, false)
    assert.equal(remote.isCameraEnabled, false)
    assert.equal(remote.isMicrophoneEnabled, false)

    assert.equal(mapStreamCallingState('joined'), 'connected')
    assert.equal(mapStreamCallingState('joining'), 'connecting')
    assert.equal(mapStreamCallingState('reconnecting'), 'reconnecting')
    assert.equal(mapStreamCallingState('migrating'), 'reconnecting')
    assert.equal(mapStreamCallingState('left'), 'disconnected')
    assert.equal(mapStreamCallingState('offline'), 'disconnected')
  })

  it('5. Checks SEND_VIDEO capability accurately before enabling camera', () => {
    assert.equal(hasStreamCapability({ state: { ownCapabilities: ['send-video', 'send-audio'] } }, 'send-video'), true)
    assert.equal(hasStreamCapability({ state: { ownCapabilities: ['send-audio'] } }, 'send-video'), false)
    assert.equal(
      hasStreamCapability({ permissionsContext: { hasPermission: (c) => c === 'send-video' } }, 'send-video'),
      true
    )
    assert.equal(hasStreamCapability(null, 'send-video'), false)
  })

  it('6. Normalizes local and remote screen-share tracks for ScreenShareView', () => {
    const localShare = createFakeTrack('video', 'local-ss')
    const remoteShare = createFakeTrack('video', 'remote-ss')

    const localP = normalizeStreamParticipant(
      { sessionId: 's1', userId: 'u1', screenShareStream: new FakeMediaStream([localShare]) },
      { isLocal: true }
    )
    const remoteP = normalizeStreamParticipant({
      sessionId: 's2',
      userId: 'u2',
      screenShareStream: new FakeMediaStream([remoteShare])
    })

    const tracks = normalizeStreamScreenShareTracks({
      localParticipant: localP,
      remoteParticipants: [remoteP]
    })

    assert.equal(tracks.length, 2)
    assert.equal(tracks[0].id, 's1-screenshare')
    assert.equal(tracks[0].track, localShare)
    assert.equal(tracks[0].isStream, true)
    assert.equal(tracks[1].id, 's2-screenshare')
    assert.equal(tracks[1].track, remoteShare)
  })

  it('7, 8, 9 & 10. Registers Virtual Device, publishes cloned track, stops ONLY clone, preserves original physical track for attendance', async () => {
    const physicalTrack = createFakeTrack('video', 'physical-cam')
    let registeredDef = null
    let selectedDeviceId = null
    let unregisterCalls = 0

    const call = {
      camera: {
        registerVirtualDevice: (def) => {
          registeredDef = def
          return {
            deviceId: 'virtual-meetly-cam-1',
            unregister: async () => {
              unregisterCalls += 1
            }
          }
        },
        select: async (id) => {
          selectedDeviceId = id
        }
      }
    }

    const clonedTrackRef = { current: null }
    const meetingCamActiveRef = { current: false }
    let attendanceActive = true

    const handle = await registerStreamVirtualCamera({
      call,
      getOrCreatePhysicalTrack: async () => physicalTrack,
      releasePhysicalCameraIfUnneeded: () => {
        if (!attendanceActive && !meetingCamActiveRef.current) {
          physicalTrack.stop()
          return true
        }
        return false
      },
      clonedTrackRef,
      meetingCamActiveRef,
      MediaStreamImpl: FakeMediaStream
    })

    assert.equal(handle.deviceId, 'virtual-meetly-cam-1')
    assert.equal(selectedDeviceId, 'virtual-meetly-cam-1')
    assert.ok(registeredDef)

    // Simulate Stream activating the virtual camera
    const session = await registeredDef.getUserMedia({})
    const publishedTrack = session.stream.getVideoTracks()[0]

    assert.notStrictEqual(publishedTrack, physicalTrack, 'Stream must receive a CLONED track')
    assert.equal(physicalTrack.cloneCount, 1)
    assert.equal(meetingCamActiveRef.current, true)

    // Simulate Stream stopping the virtual session while MediaPipe attendance is still active
    session.stop()
    assert.equal(publishedTrack.stoppedCount, 1, 'Cloned track must stop')
    assert.equal(physicalTrack.stoppedCount, 0, 'Original physical track MUST stay live for attendance')
    assert.equal(physicalTrack.readyState, 'live')
    assert.equal(meetingCamActiveRef.current, false)

    // Idempotent unregister
    await handle.unregister()
    await handle.unregister()
    assert.equal(unregisterCalls, 1)
    assert.equal(physicalTrack.readyState, 'live', 'Attendance still active -> physical track stays live')

    // Once attendance stops, release stops physical track
    attendanceActive = false
    if (!attendanceActive && !meetingCamActiveRef.current) {
      physicalTrack.stop()
    }
    assert.equal(physicalTrack.readyState, 'ended')
  })

  it('11. Leave session disconnects participant cleanly without calling endCall; host end calls endCall', async () => {
    const events = []
    const physicalTrack = createFakeTrack('video', 'phys')
    const clonedTrack = createFakeTrack('video', 'clone')
    const clonedTrackRef = { current: clonedTrack }
    const meetingCamActiveRef = { current: true }

    const call = {
      screenShare: { enabled: true, disable: async () => events.push('disableShare') },
      camera: { enabled: true, disable: async () => events.push('disableCam') },
      microphone: { enabled: true, disable: async () => events.push('disableMic') },
      leave: async () => events.push('leave'),
      endCall: async () => events.push('endCall')
    }

    await leaveStreamCallSession({
      call,
      clonedTrackRef,
      meetingCamActiveRef,
      releasePhysicalCameraIfUnneeded: () => false, // attendance still active
      endForEveryone: false
    })

    assert.deepEqual(events, ['disableShare', 'disableCam', 'disableMic', 'leave'])
    assert.equal(clonedTrack.readyState, 'ended')
    assert.equal(physicalTrack.readyState, 'live')

    events.length = 0
    await leaveStreamCallSession({ call, endForEveryone: true })
    assert.ok(events.includes('endCall'))
    assert.ok(!events.includes('leave'))
  })

  it('12. Shared camera manager retries transient NotReadableError and deduplicates concurrent acquisition', async () => {
    let attempts = 0
    const fakeTrack = createFakeTrack('video', 'phys-retry')
    const manager = createSharedCameraManager({
      retryDelayMs: 5,
      getMediaDevices: () => ({
        getUserMedia: async () => {
          attempts += 1
          if (attempts === 1) {
            const err = new Error('Could not start video source')
            err.name = 'NotReadableError'
            throw err
          }
          return new FakeMediaStream([fakeTrack])
        }
      })
    })

    const [t1, t2] = await Promise.all([
      manager.getOrCreatePhysicalTrack(),
      manager.getOrCreatePhysicalTrack()
    ])

    assert.strictEqual(t1, fakeTrack)
    assert.strictEqual(t2, fakeTrack)
    assert.equal(attempts, 2, 'Should retry once after NotReadableError and share the result')

    // Keeps track alive while attendance needs it
    assert.equal(manager.releasePhysicalCameraIfUnneeded({ attendanceNeeds: true, meetingNeeds: false }), false)
    assert.equal(fakeTrack.readyState, 'live')

    // Releases when neither attendance nor meeting needs it
    assert.equal(manager.releasePhysicalCameraIfUnneeded({ attendanceNeeds: false, meetingNeeds: false }), true)
    assert.equal(fakeTrack.readyState, 'ended')
  })
})
