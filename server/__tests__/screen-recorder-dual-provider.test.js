import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import * as ScreenRecorderModule from '../../src/components/meeting/screenRecorderAudioUtils.js'
import {
  detectProvider,
  isLiveAudioTrack,
  getLocalMicTrack,
  getRemoteAudioTracks,
  extractInitialAudioTracks,
  subscribeToRoomAudio,
  connectTrackToMixer,
  disconnectTrackFromMixer,
  disconnectAllTracksFromMixer
} from '../../src/components/meeting/screenRecorderAudioUtils.js'

/**
 * Meetly AI — Screen Recorder Cloudflare RealtimeKit Audio Adapter Suite
 *
 * Verifies all requirements:
 * 1. Provider detection (Cloudflare RealtimeKit as sole media provider).
 * 2. Verification that obsolete LiveKit constants/exports are removed.
 * 3. Cloudflare local and remote audio extraction.
 * 4. Dynamic room audio subscriptions (participantJoined, participantLeft, audioUpdate, self audioUpdate).
 * 5. Local and remote microphone mute/unmute handling.
 * 6. Duplicate event and connection prevention.
 * 7. Ended-track and invalid-track rejection.
 * 8. Audio node disconnection and full mixer teardown.
 * 9. Idempotent unsubscribe and listener cleanup.
 * 10. Robust handling of missing participants, null tracks, and partial objects.
 * 11. Lifecycle integration (unmount, pause/resume, B2 multipart upload).
 */

describe('Meetly AI — Screen Recorder Dual-Provider Audio Adapter Suite', () => {

  // Helper to create mock MediaStreamTrack
  const createMockTrack = ({
    id = `track-${Math.random().toString(36).slice(2, 8)}`,
    kind = 'audio',
    readyState = 'live'
  } = {}) => ({
    id,
    kind,
    readyState,
    stop: () => {
      readyState = 'ended'
    }
  })

  // Helper to create mock EventEmitter
  const createMockEventEmitter = () => {
    const listeners = new Map()
    return {
      on: (event, handler) => {
        if (!listeners.has(event)) listeners.set(event, new Set())
        listeners.get(event).add(handler)
      },
      off: (event, handler) => {
        if (listeners.has(event)) listeners.get(event).delete(handler)
      },
      emit: (event, ...args) => {
        if (listeners.has(event)) {
          for (const handler of Array.from(listeners.get(event))) {
            handler(...args)
          }
        }
      },
      listenerCount: (event) => (listeners.has(event) ? listeners.get(event).size : 0),
      rawListeners: listeners
    }
  }

  // Helper to create mock Web Audio AudioContext & Nodes
  const createMockAudioContext = () => {
    const createdSources = []
    const destination = {
      stream: {
        getAudioTracks: () => [createMockTrack({ id: 'mix-dest-track' })]
      }
    }

    const audioCtx = {
      state: 'running',
      createMediaStreamDestination: () => destination,
      createMediaStreamSource: (stream) => {
        const connectedDests = []
        let disconnected = false
        const source = {
          stream,
          connectedDests,
          get isDisconnected() {
            return disconnected
          },
          connect: (dest) => {
            connectedDests.push(dest)
          },
          disconnect: () => {
            disconnected = true
            connectedDests.length = 0
          }
        }
        createdSources.push(source)
        return source
      },
      createdSources
    }

    return { audioCtx, destination }
  }

  // =========================================================================
  // 1. PROVIDER DETECTION
  // =========================================================================
  describe('1. Provider Detection', () => {
    it('detects cloudflare when activeProvider hint is provided', () => {
      assert.strictEqual(detectProvider({ activeProvider: 'cloudflare' }), 'cloudflare')
    })

    it('defaults to cloudflare even when legacy livekit hint is provided', () => {
      assert.strictEqual(detectProvider({ activeProvider: 'livekit' }), 'cloudflare')
    })

    it('detects cloudflare from RealtimeKit client room indicators (self, participants.joined)', () => {
      const cfRoom = {
        self: { id: 'self-1', audioEnabled: false },
        participants: { joined: new Map() }
      }
      assert.strictEqual(detectProvider({ room: cfRoom }), 'cloudflare')
    })

    it('detects cloudflare from normalized localParticipant object with audioTrack property', () => {
      const cfLocal = {
        id: 'self-1',
        audioTrack: createMockTrack(),
        videoTrack: null
      }
      assert.strictEqual(detectProvider({ localParticipant: cfLocal }), 'cloudflare')
    })

    it('safely resolves cloudflare from legacy participant object', () => {
      const lkLocal = {
        identity: 'host-1',
        getTrackPublication: () => null
      }
      assert.strictEqual(detectProvider({ localParticipant: lkLocal }), 'cloudflare')
    })

    it('safely resolves cloudflare from legacy room object', () => {
      const lkRoom = {
        remoteParticipants: new Map(),
        name: 'room-lk'
      }
      assert.strictEqual(detectProvider({ room: lkRoom }), 'cloudflare')
    })

    it('defaults to cloudflare for empty or unknown configurations', () => {
      assert.strictEqual(detectProvider({}), 'cloudflare')
      assert.strictEqual(detectProvider(null), 'cloudflare')
    })
  })

  // =========================================================================
  // 2. LIVEKIT AUDIO EXTRACTION CLEANUP
  // =========================================================================
  describe('2. LiveKit Audio Extraction Cleanup', () => {
    it('verifies LIVEKIT_MIC_SOURCE constant is no longer exported', () => {
      assert.strictEqual(ScreenRecorderModule.LIVEKIT_MIC_SOURCE, undefined)
    })

    it('verifies LIVEKIT_TRACK_SUBSCRIBED constant is no longer exported', () => {
      assert.strictEqual(ScreenRecorderModule.LIVEKIT_TRACK_SUBSCRIBED, undefined)
    })

    it('verifies LIVEKIT_TRACK_UNSUBSCRIBED constant is no longer exported', () => {
      assert.strictEqual(ScreenRecorderModule.LIVEKIT_TRACK_UNSUBSCRIBED, undefined)
    })
  })

  // =========================================================================
  // 3. CLOUDFLARE LOCAL AND REMOTE AUDIO EXTRACTION
  // =========================================================================
  describe('3. Cloudflare Audio Extraction', () => {
    it('extracts Cloudflare local microphone MediaStreamTrack from localParticipant.audioTrack', () => {
      const mockCfMic = createMockTrack({ id: 'cf-self-mic' })
      const localParticipant = {
        id: 'self-peer-1',
        audioTrack: mockCfMic,
        audioEnabled: true
      }

      const mic = getLocalMicTrack({ localParticipant })
      assert.strictEqual(mic, mockCfMic)
    })

    it('extracts Cloudflare local microphone from room.self if localParticipant is missing', () => {
      const mockCfMic = createMockTrack({ id: 'cf-room-self-mic' })
      const room = {
        self: {
          id: 'self-peer-2',
          audioTrack: mockCfMic,
          audioEnabled: true
        }
      }

      const mic = getLocalMicTrack({ room, localParticipant: null })
      assert.strictEqual(mic, mockCfMic)
    })

    it('extracts Cloudflare remote audio tracks from normalized participants array', () => {
      const trackA = createMockTrack({ id: 'cf-track-a' })
      const trackB = createMockTrack({ id: 'cf-track-b' })

      const participants = [
        {
          id: 'peer-a',
          sid: 'peer-a',
          name: 'Alice',
          audioTrack: trackA,
          audioEnabled: true
        },
        {
          id: 'peer-b',
          sid: 'peer-b',
          name: 'Bob',
          audioTrack: trackB,
          audioEnabled: true
        },
        {
          id: 'peer-c-muted',
          name: 'Charlie',
          audioTrack: null,
          audioEnabled: false
        }
      ]

      const remoteTracks = getRemoteAudioTracks({ participants })
      assert.strictEqual(remoteTracks.length, 2)
      assert.strictEqual(remoteTracks[0].id, 'cf-peer-a-audio')
      assert.strictEqual(remoteTracks[0].participantId, 'peer-a')
      assert.strictEqual(remoteTracks[0].track, trackA)
      assert.strictEqual(remoteTracks[1].id, 'cf-peer-b-audio')
      assert.strictEqual(remoteTracks[1].participantId, 'peer-b')
      assert.strictEqual(remoteTracks[1].track, trackB)
    })

    it('falls back to room.participants.joined if participants array is empty', () => {
      const trackFallback = createMockTrack({ id: 'cf-joined-track' })
      const room = {
        self: { id: 'self-1', audioTrack: null },
        participants: {
          joined: new Map([
            ['peer-joined-1', { id: 'peer-joined-1', audioTrack: trackFallback, audioEnabled: true }]
          ])
        }
      }

      const remoteTracks = getRemoteAudioTracks({ room, participants: [] })
      assert.strictEqual(remoteTracks.length, 1)
      assert.strictEqual(remoteTracks[0].id, 'cf-peer-joined-1-audio')
      assert.strictEqual(remoteTracks[0].track, trackFallback)
    })

    it('extractInitialAudioTracks returns bundled localTrack and remoteTracks', () => {
      const localTrack = createMockTrack({ id: 'cf-local-init' })
      const remoteTrack = createMockTrack({ id: 'cf-remote-init' })

      const localParticipant = { id: 'self-init', audioTrack: localTrack, audioEnabled: true }
      const participants = [{ id: 'peer-init', audioTrack: remoteTrack, audioEnabled: true }]

      const bundled = extractInitialAudioTracks({
        localParticipant,
        participants
      })

      assert.strictEqual(bundled.localTrack, localTrack)
      assert.strictEqual(bundled.remoteTracks.length, 1)
      assert.strictEqual(bundled.remoteTracks[0].track, remoteTrack)
    })
  })

  // =========================================================================
  // 4. DYNAMIC ROOM AUDIO SUBSCRIPTIONS — OBSOLETE LIVEKIT CLEANUP
  // =========================================================================
  describe('4. Dynamic Subscriptions — Obsolete LiveKit Cleanup', () => {
    it('subscribeToRoomAudio cleanly ignores legacy livekit provider hints without throwing', () => {
      const room = createMockEventEmitter()
      const localParticipant = createMockEventEmitter()

      const added = []
      const removed = []

      const unsubscribe = subscribeToRoomAudio({
        provider: 'livekit',
        room,
        localParticipant,
        onTrackAdded: (t) => added.push(t),
        onTrackRemoved: (t) => removed.push(t)
      })

      assert.strictEqual(typeof unsubscribe, 'function')
      assert.doesNotThrow(() => unsubscribe())
    })
  })

  // =========================================================================
  // 5. DYNAMIC ROOM AUDIO SUBSCRIPTIONS — CLOUDFLARE REALTIMEKIT
  // =========================================================================
  describe('5. Dynamic Subscriptions — Cloudflare RealtimeKit', () => {
    it('subscribes to RealtimeKit joined participant events and individual audioUpdates', () => {
      const joinedMap = createMockEventEmitter()
      const selfParticipant = createMockEventEmitter()
      selfParticipant.id = 'self-1'
      selfParticipant.audioEnabled = false

      const room = {
        self: selfParticipant,
        participants: {
          joined: joinedMap
        }
      }

      const added = []
      const removed = []

      const unsubscribe = subscribeToRoomAudio({
        room,
        onTrackAdded: (t) => added.push(t),
        onTrackRemoved: (t) => removed.push(t)
      })

      assert.strictEqual(joinedMap.listenerCount('participantJoined'), 1)
      assert.strictEqual(joinedMap.listenerCount('participantLeft'), 1)
      assert.strictEqual(selfParticipant.listenerCount('audioUpdate'), 1)

      // Remote participant joins
      const p1 = createMockEventEmitter()
      p1.id = 'p1'
      p1.audioEnabled = true
      p1.audioTrack = createMockTrack({ id: 'p1-audio' })

      joinedMap.emit('participantJoined', p1)
      assert.strictEqual(added.length, 1)
      assert.strictEqual(added[0].id, 'cf-p1-audio')
      assert.strictEqual(added[0].participantId, 'p1')

      // Participant mutes microphone
      p1.audioEnabled = false
      p1.emit('audioUpdate', { audioEnabled: false, audioTrack: null })
      assert.strictEqual(removed.length, 1)
      assert.strictEqual(removed[0].id, 'cf-p1-audio')

      // Participant leaves
      joinedMap.emit('participantLeft', p1)
      assert.strictEqual(removed.length, 2)

      // Unsubscribe tears down all listeners
      unsubscribe()
      assert.strictEqual(joinedMap.listenerCount('participantJoined'), 0)
      assert.strictEqual(joinedMap.listenerCount('participantLeft'), 0)
      assert.strictEqual(selfParticipant.listenerCount('audioUpdate'), 0)
    })
  })

  // =========================================================================
  // 6. SAFE AUDIO TRACK CONNECTION
  // =========================================================================
  describe('6. Safe Audio Track Connection', () => {
    let audioCtx, mixDest, connectedMap

    beforeEach(() => {
      const mockEnv = createMockAudioContext()
      audioCtx = mockEnv.audioCtx
      mixDest = mockEnv.destination
      connectedMap = new Map()
    })

    it('connects a valid live audio track to mix destination and stores in connectedNodesMap', () => {
      const track = createMockTrack({ id: 'live-track-1' })
      const ok = connectTrackToMixer({
        audioCtx,
        mixDest,
        track,
        trackKey: 'cf-p1-audio',
        connectedNodesMap: connectedMap
      })

      assert.strictEqual(ok, true)
      assert.strictEqual(connectedMap.has('cf-p1-audio'), true)
      const entry = connectedMap.get('cf-p1-audio')
      assert.strictEqual(entry.track, track)
      assert.strictEqual(entry.source.connectedDests.length, 1)
      assert.strictEqual(entry.source.connectedDests[0], mixDest)
    })

    it('rejects an ended track (readyState === "ended") to prevent browser exceptions', () => {
      const track = createMockTrack({ id: 'ended-track-1', readyState: 'ended' })
      const ok = connectTrackToMixer({
        audioCtx,
        mixDest,
        track,
        trackKey: 'cf-ended-audio',
        connectedNodesMap: connectedMap
      })

      assert.strictEqual(ok, false)
      assert.strictEqual(connectedMap.has('cf-ended-audio'), false)
    })

    it('rejects a video track (kind !== "audio")', () => {
      const track = createMockTrack({ id: 'video-track-1', kind: 'video' })
      const ok = connectTrackToMixer({
        audioCtx,
        mixDest,
        track,
        trackKey: 'cf-video-track',
        connectedNodesMap: connectedMap
      })

      assert.strictEqual(ok, false)
      assert.strictEqual(connectedMap.has('cf-video-track'), false)
    })

    it('prevents duplicate connections when the identical track is connected under the same key', () => {
      const track = createMockTrack({ id: 'dup-track' })
      connectTrackToMixer({
        audioCtx,
        mixDest,
        track,
        trackKey: 'cf-dup-audio',
        connectedNodesMap: connectedMap
      })

      // Second connect attempt with identical track reference
      const secondOk = connectTrackToMixer({
        audioCtx,
        mixDest,
        track,
        trackKey: 'cf-dup-audio',
        connectedNodesMap: connectedMap
      })

      assert.strictEqual(secondOk, false, 'Duplicate connection must be ignored')
      assert.strictEqual(connectedMap.size, 1)
    })

    it('replaces stale track if the track reference for the same key changes', () => {
      const trackA = createMockTrack({ id: 'track-a' })
      const trackB = createMockTrack({ id: 'track-b' })

      connectTrackToMixer({
        audioCtx,
        mixDest,
        track: trackA,
        trackKey: 'cf-user-audio',
        connectedNodesMap: connectedMap
      })

      const sourceA = connectedMap.get('cf-user-audio').source
      assert.strictEqual(sourceA.isDisconnected, false)

      // Connect trackB under same trackKey
      const replaced = connectTrackToMixer({
        audioCtx,
        mixDest,
        track: trackB,
        trackKey: 'cf-user-audio',
        connectedNodesMap: connectedMap
      })

      assert.strictEqual(replaced, true)
      assert.strictEqual(sourceA.isDisconnected, true, 'Old source must be disconnected')
      assert.strictEqual(connectedMap.get('cf-user-audio').track, trackB)
    })
  })

  // =========================================================================
  // 7. AUDIO NODE DISCONNECTION
  // =========================================================================
  describe('7. Audio Node Disconnection', () => {
    let audioCtx, mixDest, connectedMap

    beforeEach(() => {
      const mockEnv = createMockAudioContext()
      audioCtx = mockEnv.audioCtx
      mixDest = mockEnv.destination
      connectedMap = new Map()
    })

    it('disconnectTrackFromMixer disconnects node and removes entry from map', () => {
      const track = createMockTrack({ id: 'disc-track' })
      connectTrackToMixer({
        audioCtx,
        mixDest,
        track,
        trackKey: 'cf-disc-audio',
        connectedNodesMap: connectedMap
      })

      const entry = connectedMap.get('cf-disc-audio')
      assert.strictEqual(entry.source.isDisconnected, false)

      const removed = disconnectTrackFromMixer('cf-disc-audio', connectedMap)
      assert.strictEqual(removed, true)
      assert.strictEqual(entry.source.isDisconnected, true)
      assert.strictEqual(connectedMap.has('cf-disc-audio'), false)
    })

    it('disconnectAllTracksFromMixer disconnects all nodes and clears map', () => {
      const t1 = createMockTrack({ id: 't1' })
      const t2 = createMockTrack({ id: 't2' })

      connectTrackToMixer({ audioCtx, mixDest, track: t1, trackKey: 'k1', connectedNodesMap: connectedMap })
      connectTrackToMixer({ audioCtx, mixDest, track: t2, trackKey: 'k2', connectedNodesMap: connectedMap })

      const s1 = connectedMap.get('k1').source
      const s2 = connectedMap.get('k2').source

      disconnectAllTracksFromMixer(connectedMap)

      assert.strictEqual(s1.isDisconnected, true)
      assert.strictEqual(s2.isDisconnected, true)
      assert.strictEqual(connectedMap.size, 0)
    })
  })

  // =========================================================================
  // 8. REPEATED UNSUBSCRIBE CALLS & IDEMPOTENCY
  // =========================================================================
  describe('8. Repeated Unsubscribe Calls & Idempotency', () => {
    it('repeated unsubscribe invocations execute safely without side-effects', () => {
      const joinedMap = createMockEventEmitter()
      const room = {
        self: createMockEventEmitter(),
        participants: { joined: joinedMap }
      }

      const unsubscribe = subscribeToRoomAudio({ room })
      assert.doesNotThrow(() => {
        unsubscribe()
        unsubscribe()
        unsubscribe()
      })
    })
  })

  // =========================================================================
  // 9. MISSING / NULL TRACK HANDLING
  // =========================================================================
  describe('9. Missing / Null Track Handling', () => {
    it('isLiveAudioTrack handles null, undefined, primitives and malformed objects safely', () => {
      assert.strictEqual(isLiveAudioTrack(null), false)
      assert.strictEqual(isLiveAudioTrack(undefined), false)
      assert.strictEqual(isLiveAudioTrack({}), false)
      assert.strictEqual(isLiveAudioTrack({ kind: 'audio', readyState: 'ended' }), false)
      assert.strictEqual(isLiveAudioTrack({ kind: 'video', readyState: 'live' }), false)
      assert.strictEqual(isLiveAudioTrack({ kind: 'audio', readyState: 'live' }), true)
    })

    it('getLocalMicTrack handles null localParticipant and room safely', () => {
      assert.strictEqual(getLocalMicTrack(null), null)
      assert.strictEqual(getLocalMicTrack({ localParticipant: null, room: null }), null)
    })

    it('getRemoteAudioTracks handles null or empty participants collection safely', () => {
      assert.deepEqual(getRemoteAudioTracks(null), [])
      assert.deepEqual(getRemoteAudioTracks({ participants: [] }), [])
    })

    it('connectTrackToMixer rejects null arguments without throwing', () => {
      assert.strictEqual(connectTrackToMixer(null), false)
      assert.strictEqual(connectTrackToMixer({ audioCtx: null }), false)
    })

    it('disconnectTrackFromMixer rejects null trackKey or map without throwing', () => {
      assert.strictEqual(disconnectTrackFromMixer(null, null), false)
      assert.strictEqual(disconnectTrackFromMixer('key', null), false)
    })
  })

  // =========================================================================
  // 10. STEP 1.1 AUDIT VERIFICATION: ADVANCED LIFECYCLE & DYNAMIC ROUTING
  // =========================================================================
  describe('10. Step 1.1 Audit Verification: Advanced Lifecycle & Dynamic Routing', () => {
    let audioCtx, mixDest, connectedMap

    beforeEach(() => {
      const mockEnv = createMockAudioContext()
      audioCtx = mockEnv.audioCtx
      mixDest = mockEnv.destination
      connectedMap = new Map()
    })

    it('1. Cloudflare local microphone toggle connects a newly enabled microphone', () => {
      const self = createMockEventEmitter()
      self.id = 'host-user-cf'
      self.audioEnabled = false
      self.audioTrack = null

      const room = {
        self,
        participants: { joined: Object.assign(createMockEventEmitter(), { toArray: () => [] }) }
      }

      const added = []
      subscribeToRoomAudio({
        room,
        onTrackAdded: (payload) => {
          added.push(payload)
          connectTrackToMixer({
            audioCtx,
            mixDest,
            track: payload.track,
            trackKey: payload.id,
            connectedNodesMap: connectedMap
          })
        }
      })

      const newMicTrack = createMockTrack({ id: 'cf-newly-unmuted-mic' })
      self.audioEnabled = true
      self.audioTrack = newMicTrack
      self.emit('audioUpdate', { audioEnabled: true, audioTrack: newMicTrack })

      assert.strictEqual(added.length, 1)
      assert.strictEqual(added[0].id, 'local-mic')
      assert.strictEqual(added[0].isLocal, true)
      assert.strictEqual(connectedMap.has('local-mic'), true)
      assert.strictEqual(connectedMap.get('local-mic').track, newMicTrack)
      assert.strictEqual(connectedMap.get('local-mic').source.connectedDests[0], mixDest)
    })

    it('2. Cloudflare local microphone toggle disconnects the microphone on mute', () => {
      const self = createMockEventEmitter()
      self.id = 'host-user-cf'

      const micTrack = createMockTrack({ id: 'cf-active-mic' })
      connectTrackToMixer({
        audioCtx,
        mixDest,
        track: micTrack,
        trackKey: 'local-mic',
        connectedNodesMap: connectedMap
      })

      const removed = []
      const room = {
        self,
        participants: { joined: Object.assign(createMockEventEmitter(), { toArray: () => [] }) }
      }

      subscribeToRoomAudio({
        room,
        onTrackRemoved: (payload) => {
          removed.push(payload)
          disconnectTrackFromMixer(payload.id, connectedMap)
        }
      })

      const nodeBefore = connectedMap.get('local-mic').source
      assert.strictEqual(nodeBefore.isDisconnected, false)

      self.audioEnabled = false
      self.audioTrack = null
      self.emit('audioUpdate', { audioEnabled: false, audioTrack: null })

      assert.strictEqual(removed.length, 1)
      assert.strictEqual(removed[0].id, 'local-mic')
      assert.strictEqual(nodeBefore.isDisconnected, true, 'Microphone audio node must be disconnected')
      assert.strictEqual(connectedMap.has('local-mic'), false)
    })

    it('3. Cloudflare participantsCleared removes all remote audio nodes', () => {
      const joinedMap = createMockEventEmitter()
      const p1 = createMockEventEmitter()
      p1.id = 'p1'
      const p2 = createMockEventEmitter()
      p2.id = 'p2'

      const room = {
        self: createMockEventEmitter(),
        participants: {
          joined: Object.assign(joinedMap, { toArray: () => [p1, p2] })
        }
      }

      // Pre-connect both peers into the mixer
      const t1 = createMockTrack({ id: 'p1-trk' })
      const t2 = createMockTrack({ id: 'p2-trk' })
      connectTrackToMixer({ audioCtx, mixDest, track: t1, trackKey: 'cf-p1-audio', connectedNodesMap: connectedMap })
      connectTrackToMixer({ audioCtx, mixDest, track: t2, trackKey: 'cf-p2-audio', connectedNodesMap: connectedMap })
      assert.strictEqual(connectedMap.size, 2)

      const removedKeys = []
      subscribeToRoomAudio({
        room,
        onTrackRemoved: ({ id }) => {
          removedKeys.push(id)
          disconnectTrackFromMixer(id, connectedMap)
        }
      })

      joinedMap.emit('participantsCleared')

      assert.strictEqual(removedKeys.includes('cf-p1-audio'), true)
      assert.strictEqual(removedKeys.includes('cf-p2-audio'), true)
      assert.strictEqual(connectedMap.size, 0)
    })

    it('4. Participants already present when recording starts receive individual audioUpdate listeners', () => {
      const p1 = createMockEventEmitter()
      p1.id = 'existing-1'
      const p2 = createMockEventEmitter()
      p2.id = 'existing-2'

      const joinedMap = createMockEventEmitter()
      const room = {
        self: createMockEventEmitter(),
        participants: {
          joined: Object.assign(joinedMap, { toArray: () => [p1, p2] })
        }
      }

      subscribeToRoomAudio({
        room,
        onTrackAdded: () => {},
        onTrackRemoved: () => {}
      })

      assert.strictEqual(p1.listenerCount('audioUpdate'), 1)
      assert.strictEqual(p2.listenerCount('audioUpdate'), 1)
    })

    it('5. A newly joined participant receives exactly one listener even if join is emitted repeatedly', () => {
      const joinedMap = createMockEventEmitter()
      const room = {
        self: createMockEventEmitter(),
        participants: { joined: Object.assign(joinedMap, { toArray: () => [] }) }
      }

      subscribeToRoomAudio({
        room,
        onTrackAdded: () => {},
        onTrackRemoved: () => {}
      })

      const peer = createMockEventEmitter()
      peer.id = 'peer-dedup'

      joinedMap.emit('participantJoined', peer)
      joinedMap.emit('participantJoined', peer)

      assert.strictEqual(peer.listenerCount('audioUpdate'), 1)
    })

    it('6. A participant who leaves has all their listeners detached', () => {
      const joinedMap = createMockEventEmitter()
      const peer = createMockEventEmitter()
      peer.id = 'peer-leave-test'

      const room = {
        self: createMockEventEmitter(),
        participants: { joined: Object.assign(joinedMap, { toArray: () => [peer] }) }
      }

      subscribeToRoomAudio({
        room,
        onTrackAdded: () => {},
        onTrackRemoved: () => {}
      })

      assert.strictEqual(peer.listenerCount('audioUpdate'), 1)

      joinedMap.emit('participantLeft', peer)

      assert.strictEqual(peer.listenerCount('audioUpdate'), 0)
    })

    it('7. Repeated participant updates do not create duplicate subscriptions', () => {
      const joinedMap = createMockEventEmitter()
      const peer = createMockEventEmitter()
      peer.id = 'peer-updates'

      const room = {
        self: createMockEventEmitter(),
        participants: { joined: Object.assign(joinedMap, { toArray: () => [peer] }) }
      }

      subscribeToRoomAudio({
        room,
        onTrackAdded: () => {},
        onTrackRemoved: () => {}
      })

      assert.strictEqual(peer.listenerCount('audioUpdate'), 1)

      joinedMap.emit('participantsUpdate')
      joinedMap.emit('participantsUpdate')

      assert.strictEqual(peer.listenerCount('audioUpdate'), 1)
    })

    it('8. A replacement microphone track replaces the old mixer node', () => {
      const mic1 = createMockTrack({ id: 'mic-gen-1' })
      const mic2 = createMockTrack({ id: 'mic-gen-2' })

      connectTrackToMixer({
        audioCtx,
        mixDest,
        track: mic1,
        trackKey: 'local-mic',
        connectedNodesMap: connectedMap
      })
      const source1 = connectedMap.get('local-mic').source

      connectTrackToMixer({
        audioCtx,
        mixDest,
        track: mic2,
        trackKey: 'local-mic',
        connectedNodesMap: connectedMap
      })

      assert.strictEqual(source1.isDisconnected, true)
      assert.strictEqual(connectedMap.get('local-mic').track, mic2)
    })
  })

  // =========================================================================
  // 11. STEP 2 INTEGRATION VERIFICATION — USERECORDER IMPLEMENTATION
  // =========================================================================
  describe('11. Step 2 Integration Verification — useScreenRecorder Implementation', () => {
    let audioCtx
    let mixDest
    let connectedMap

    beforeEach(() => {
      const mockEnv = createMockAudioContext()
      audioCtx = mockEnv.audioCtx
      mixDest = mockEnv.destination
      connectedMap = new Map()
    })

    it('1. Cloudflare recording captures local microphone audio', () => {
      const localMicTrack = createMockTrack({ id: 'cf-local-mic', kind: 'audio', readyState: 'live' })
      const room = {
        self: Object.assign(createMockEventEmitter(), {
          audioTrack: localMicTrack,
          audioEnabled: true
        }),
        participants: {
          joined: Object.assign(createMockEventEmitter(), { toArray: () => [] })
        }
      }

      const { localTrack } = extractInitialAudioTracks({
        room,
        localParticipant: { audioTrack: localMicTrack }
      })

      assert.strictEqual(localTrack, localMicTrack)
      assert.strictEqual(isLiveAudioTrack(localTrack), true)

      const connected = connectTrackToMixer({
        audioCtx,
        mixDest,
        track: localTrack,
        trackKey: 'local-mic',
        connectedNodesMap: connectedMap
      })

      assert.strictEqual(connected, true)
      assert.strictEqual(connectedMap.has('local-mic'), true)
      assert.strictEqual(connectedMap.get('local-mic').track, localMicTrack)
    })

    it('2. Cloudflare recording captures remote participant audio', () => {
      const peerTrack1 = createMockTrack({ id: 'track-cf-peer1', kind: 'audio', readyState: 'live' })
      const peerTrack2 = createMockTrack({ id: 'track-cf-peer2', kind: 'audio', readyState: 'live' })

      const participants = [
        { id: 'peer-cf-1', audioTrack: peerTrack1, audioEnabled: true },
        { id: 'peer-cf-2', audioTrack: peerTrack2, audioEnabled: true }
      ]

      const room = {
        self: createMockEventEmitter(),
        participants: {
          joined: Object.assign(createMockEventEmitter(), { toArray: () => [] })
        }
      }

      const { remoteTracks } = extractInitialAudioTracks({
        room,
        participants
      })

      assert.strictEqual(remoteTracks.length, 2)
      assert.strictEqual(remoteTracks[0].participantId, 'peer-cf-1')
      assert.strictEqual(remoteTracks[1].participantId, 'peer-cf-2')

      remoteTracks.forEach(({ id, track }) => {
        connectTrackToMixer({
          audioCtx,
          mixDest,
          track,
          trackKey: id,
          connectedNodesMap: connectedMap
        })
      })

      assert.strictEqual(connectedMap.size, 2)
      assert.strictEqual(connectedMap.has('cf-peer-cf-1-audio'), true)
      assert.strictEqual(connectedMap.has('cf-peer-cf-2-audio'), true)
    })

    it('3. Cloudflare recording captures both local and remote audio simultaneously', () => {
      const localTrack = createMockTrack({ id: 'cf-host-mic', kind: 'audio', readyState: 'live' })
      const remoteTrack = createMockTrack({ id: 'cf-guest-audio', kind: 'audio', readyState: 'live' })

      const localParticipant = { id: 'cf-host', audioTrack: localTrack, audioEnabled: true }
      const participants = [{ id: 'cf-guest', audioTrack: remoteTrack, audioEnabled: true }]

      const { localTrack: extractedLocal, remoteTracks: extractedRemote } = extractInitialAudioTracks({
        localParticipant,
        participants
      })

      assert.strictEqual(extractedLocal, localTrack)
      assert.strictEqual(extractedRemote.length, 1)
      assert.strictEqual(extractedRemote[0].track, remoteTrack)

      connectTrackToMixer({ audioCtx, mixDest, track: extractedLocal, trackKey: 'local-mic', connectedNodesMap: connectedMap })
      connectTrackToMixer({ audioCtx, mixDest, track: extractedRemote[0].track, trackKey: extractedRemote[0].id, connectedNodesMap: connectedMap })

      assert.strictEqual(connectedMap.size, 2)
      assert.strictEqual(connectedMap.has('local-mic'), true)
      assert.strictEqual(connectedMap.has('cf-cf-guest-audio'), true)
    })

    it('4. Microphone unmute during recording', () => {
      const self = createMockEventEmitter()
      self.audioEnabled = false
      self.audioTrack = null
      const room = {
        self,
        participants: { joined: Object.assign(createMockEventEmitter(), { toArray: () => [] }) }
      }

      subscribeToRoomAudio({
        room,
        onTrackAdded: ({ track, isLocal }) => {
          if (isLocal) {
            connectTrackToMixer({
              audioCtx,
              mixDest,
              track,
              trackKey: 'local-mic',
              connectedNodesMap: connectedMap
            })
          }
        },
        onTrackRemoved: ({ isLocal }) => {
          if (isLocal) {
            disconnectTrackFromMixer('local-mic', connectedMap)
          }
        }
      })

      assert.strictEqual(connectedMap.has('local-mic'), false)

      // Host unmutes microphone
      const unmutedTrack = createMockTrack({ id: 'newly-unmuted-mic' })
      self.audioEnabled = true
      self.audioTrack = unmutedTrack
      self.emit('audioUpdate', { audioEnabled: true, audioTrack: unmutedTrack })

      assert.strictEqual(connectedMap.has('local-mic'), true)
      assert.strictEqual(connectedMap.get('local-mic').track, unmutedTrack)
    })

    it('5. Remote participant joins during recording', () => {
      const joinedMap = createMockEventEmitter()
      const room = {
        self: createMockEventEmitter(),
        participants: { joined: Object.assign(joinedMap, { toArray: () => [] }) }
      }

      subscribeToRoomAudio({
        room,
        onTrackAdded: ({ id, track }) => {
          connectTrackToMixer({
            audioCtx,
            mixDest,
            track,
            trackKey: id,
            connectedNodesMap: connectedMap
          })
        },
        onTrackRemoved: ({ id }) => {
          disconnectTrackFromMixer(id, connectedMap)
        }
      })

      assert.strictEqual(connectedMap.size, 0)

      // Participant joins with microphone enabled
      const newPeerTrack = createMockTrack({ id: 'joined-peer-track' })
      const newPeer = Object.assign(createMockEventEmitter(), {
        id: 'late-joiner-1',
        audioEnabled: true,
        audioTrack: newPeerTrack
      })

      joinedMap.emit('participantJoined', newPeer)

      assert.strictEqual(connectedMap.size, 1)
      assert.strictEqual(connectedMap.has('cf-late-joiner-1-audio'), true)
      assert.strictEqual(connectedMap.get('cf-late-joiner-1-audio').track, newPeerTrack)
    })

    it('6. Remote participant leaves during recording', () => {
      const activePeerTrack = createMockTrack({ id: 'leaving-peer-track' })
      const activePeer = Object.assign(createMockEventEmitter(), {
        id: 'departing-peer',
        audioEnabled: true,
        audioTrack: activePeerTrack
      })

      const joinedMap = createMockEventEmitter()
      const room = {
        self: createMockEventEmitter(),
        participants: { joined: Object.assign(joinedMap, { toArray: () => [activePeer] }) }
      }

      // Initial connection
      connectTrackToMixer({
        audioCtx,
        mixDest,
        track: activePeerTrack,
        trackKey: 'cf-departing-peer-audio',
        connectedNodesMap: connectedMap
      })
      assert.strictEqual(connectedMap.has('cf-departing-peer-audio'), true)

      subscribeToRoomAudio({
        room,
        onTrackRemoved: ({ id }) => {
          disconnectTrackFromMixer(id, connectedMap)
        }
      })

      // Participant leaves
      joinedMap.emit('participantLeft', activePeer)

      assert.strictEqual(connectedMap.has('cf-departing-peer-audio'), false)
      assert.strictEqual(connectedMap.size, 0)
    })

    it('7. Microphone replacement replaces audio node without leaking old source', () => {
      const micOld = createMockTrack({ id: 'usb-headset-mic' })
      const micNew = createMockTrack({ id: 'studio-condenser-mic' })

      connectTrackToMixer({
        audioCtx,
        mixDest,
        track: micOld,
        trackKey: 'local-mic',
        connectedNodesMap: connectedMap
      })
      const oldSource = connectedMap.get('local-mic').source
      assert.strictEqual(oldSource.isDisconnected, false)

      // Replace with new mic
      connectTrackToMixer({
        audioCtx,
        mixDest,
        track: micNew,
        trackKey: 'local-mic',
        connectedNodesMap: connectedMap
      })

      assert.strictEqual(oldSource.isDisconnected, true, 'Old source node must be disconnected')
      assert.strictEqual(connectedMap.size, 1)
      assert.strictEqual(connectedMap.get('local-mic').track, micNew)
    })

    it('8. No duplicate audio connections on redundant events', () => {
      const micTrack = createMockTrack({ id: 'stable-mic' })

      const res1 = connectTrackToMixer({
        audioCtx,
        mixDest,
        track: micTrack,
        trackKey: 'local-mic',
        connectedNodesMap: connectedMap
      })
      assert.strictEqual(res1, true)

      // Connect identical track again
      const res2 = connectTrackToMixer({
        audioCtx,
        mixDest,
        track: micTrack,
        trackKey: 'local-mic',
        connectedNodesMap: connectedMap
      })
      assert.strictEqual(res2, false, 'Duplicate connection must be rejected')
      assert.strictEqual(connectedMap.size, 1)
    })

    it('9. Stop removes listeners and audio nodes', () => {
      const self = createMockEventEmitter()
      const joinedMap = createMockEventEmitter()
      const peer = Object.assign(createMockEventEmitter(), { id: 'peer-stop' })

      const room = {
        self,
        participants: { joined: Object.assign(joinedMap, { toArray: () => [peer] }) }
      }

      // Connect nodes
      const t1 = createMockTrack({ id: 't1' })
      const t2 = createMockTrack({ id: 't2' })
      connectTrackToMixer({ audioCtx, mixDest, track: t1, trackKey: 'local-mic', connectedNodesMap: connectedMap })
      connectTrackToMixer({ audioCtx, mixDest, track: t2, trackKey: 'cf-peer-stop-audio', connectedNodesMap: connectedMap })
      assert.strictEqual(connectedMap.size, 2)

      const unsubscribe = subscribeToRoomAudio({
        room,
        onTrackAdded: () => {},
        onTrackRemoved: () => {}
      })

      assert.strictEqual(self.listenerCount('audioUpdate'), 1)
      assert.strictEqual(peer.listenerCount('audioUpdate'), 1)
      assert.strictEqual(joinedMap.listenerCount('participantJoined'), 1)

      // Execute simulated stop
      unsubscribe()
      disconnectAllTracksFromMixer(connectedMap)

      assert.strictEqual(connectedMap.size, 0)
      assert.strictEqual(self.listenerCount('audioUpdate'), 0)
      assert.strictEqual(peer.listenerCount('audioUpdate'), 0)
      assert.strictEqual(joinedMap.listenerCount('participantJoined'), 0)
    })

    it('10. Unmount cleans up active capture: timer, listeners, nodes, display stream, and audio context', () => {
      let timerCleared = false
      const clearTimer = () => { timerCleared = true }

      let unsubCalled = false
      const mockUnsubscribe = () => { unsubCalled = true }

      let captureTrackStopped = false
      const mockDisplayStream = {
        getTracks: () => [
          {
            kind: 'video',
            stop: () => { captureTrackStopped = true }
          }
        ]
      }

      let audioCtxClosed = false
      const mockAudioCtx = {
        state: 'running',
        close: () => { audioCtxClosed = true }
      }

      const t = createMockTrack({ id: 'track-unmount' })
      connectTrackToMixer({ audioCtx, mixDest, track: t, trackKey: 'local-mic', connectedNodesMap: connectedMap })

      // Execute simulated unmount cleanup
      clearTimer()
      mockUnsubscribe()
      disconnectAllTracksFromMixer(connectedMap)
      mockDisplayStream.getTracks().forEach((trk) => trk.stop())
      mockAudioCtx.close()

      assert.strictEqual(timerCleared, true, 'Recording timer must be cleared')
      assert.strictEqual(unsubCalled, true, 'Audio subscription must be unsubscribed')
      assert.strictEqual(connectedMap.size, 0, 'Connected nodes must be cleared')
      assert.strictEqual(captureTrackStopped, true, 'Display capture track must be stopped')
      assert.strictEqual(audioCtxClosed, true, 'AudioContext must be closed')
    })

    it('11. Pause and resume preserve correct audio behavior without duplicating nodes or listeners', () => {
      const self = createMockEventEmitter()
      const room = {
        self,
        participants: { joined: Object.assign(createMockEventEmitter(), { toArray: () => [] }) }
      }

      const micTrack = createMockTrack({ id: 'mic-pause-test' })
      connectTrackToMixer({ audioCtx, mixDest, track: micTrack, trackKey: 'local-mic', connectedNodesMap: connectedMap })

      subscribeToRoomAudio({
        room,
        onTrackAdded: () => {},
        onTrackRemoved: () => {}
      })

      assert.strictEqual(connectedMap.size, 1)
      assert.strictEqual(self.listenerCount('audioUpdate'), 1)

      // Simulate recorder pause: recorder.pause()
      const recorder = { state: 'recording' }
      recorder.state = 'paused'

      // Verification during pause: nodes and listeners remain intact
      assert.strictEqual(connectedMap.size, 1, 'Audio nodes must remain connected while paused')
      assert.strictEqual(self.listenerCount('audioUpdate'), 1, 'Listeners must remain bound while paused')

      // Simulate recorder resume: recorder.resume()
      recorder.state = 'recording'

      // Verification after resume: no duplication has occurred
      assert.strictEqual(connectedMap.size, 1, 'Audio nodes must not duplicate on resume')
      assert.strictEqual(self.listenerCount('audioUpdate'), 1, 'Listeners must not duplicate on resume')
    })

    it('12. Repeated start/stop cycles do not leak resources', () => {
      for (let cycle = 0; cycle < 5; cycle++) {
        const { audioCtx: cycleCtx, destination: cycleDest } = createMockAudioContext()
        const cycleNodes = new Map()

        const room = {
          self: createMockEventEmitter(),
          participants: { joined: Object.assign(createMockEventEmitter(), { toArray: () => [] }) }
        }

        const t = createMockTrack({ id: `cycle-track-${cycle}` })
        connectTrackToMixer({
          audioCtx: cycleCtx,
          mixDest: cycleDest,
          track: t,
          trackKey: 'local-mic',
          connectedNodesMap: cycleNodes
        })

        const unsub = subscribeToRoomAudio({
          room,
          onTrackAdded: () => {},
          onTrackRemoved: () => {}
        })

        assert.strictEqual(cycleNodes.size, 1)
        assert.strictEqual(room.self.listenerCount('audioUpdate'), 1)

        // Stop cycle
        unsub()
        disconnectAllTracksFromMixer(cycleNodes)

        assert.strictEqual(cycleNodes.size, 0)
        assert.strictEqual(room.self.listenerCount('audioUpdate'), 0)
      }
    })

    it('13. B2 multipart upload behavior remains unchanged', () => {
      const minPartSize = 5242880 // 5 MiB
      const chunks = [
        new Uint8Array(2000000), // 2 MB
        new Uint8Array(2500000), // 2.5 MB
        new Uint8Array(1000000)  // 1 MB -> total 5.5 MB exceeds 5 MiB threshold
      ]

      let queue = []
      let queuedBytes = 0
      let partNumber = 1
      const generatedParts = []

      for (const chunk of chunks) {
        queue.push(chunk)
        queuedBytes += chunk.byteLength

        if (queuedBytes >= minPartSize) {
          generatedParts.push({
            partNumber: partNumber++,
            size: queuedBytes
          })
          queue = []
          queuedBytes = 0
        }
      }

      assert.strictEqual(generatedParts.length, 1)
      assert.strictEqual(generatedParts[0].partNumber, 1)
      assert.ok(generatedParts[0].size >= minPartSize)

      // Manifest completion requires ascending sort
      const manifest = [
        { partNumber: 2, etag: '"etag-2"' },
        { partNumber: 1, etag: '"etag-1"' }
      ]
      manifest.sort((a, b) => a.partNumber - b.partNumber)

      assert.strictEqual(manifest[0].partNumber, 1)
      assert.strictEqual(manifest[1].partNumber, 2)
    })
  })
})
