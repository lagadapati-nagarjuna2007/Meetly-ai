/**
 * Meetly AI — Screen Recorder Cloudflare RealtimeKit Audio Adapter Utilities
 *
 * Provides audio track extraction, dynamic event subscription,
 * and safe Web Audio API mixer management for Cloudflare RealtimeKit.
 */

/**
 * Validates that an object is a live MediaStream audio track.
 *
 * @param {MediaStreamTrack|any} track
 * @returns {boolean}
 */
export function isLiveAudioTrack(track) {
  if (!track || typeof track !== 'object') return false
  if (track.kind !== 'audio') return false
  // readyState must be 'live' (not 'ended' or uninitialized)
  if (track.readyState !== 'live') return false
  return true
}

/**
 * Detects the active meeting media provider.
 * Cloudflare RealtimeKit is the sole active media provider.
 *
 * @param {Object} [_params]
 * @returns {'cloudflare'}
 */
export function detectProvider(_params) {
  return 'cloudflare'
}

/**
 * Extracts the active local microphone MediaStreamTrack from Cloudflare RealtimeKit.
 *
 * @param {Object} [params]
 * @param {any} [params.room]
 * @param {any} [params.localParticipant]
 * @returns {MediaStreamTrack|null}
 */
export function getLocalMicTrack(params) {
  const { room, localParticipant } = params || {}
  const cfTrack = localParticipant?.audioTrack || room?.self?.audioTrack || null
  if (cfTrack && cfTrack.kind === 'audio') {
    return cfTrack
  }
  return null
}

/**
 * Extracts all currently active remote participant audio tracks from Cloudflare RealtimeKit.
 *
 * @param {Object} [params]
 * @param {any} [params.room]
 * @param {Array|any} [params.participants]
 * @returns {Array<{ id: string, participantId: string, track: MediaStreamTrack }>}
 */
export function getRemoteAudioTracks(params) {
  const { room, participants } = params || {}
  const result = []
  const seenIds = new Set()

  // 1. Iterate normalized participants array from MeetingRoomView
  if (Array.isArray(participants) && participants.length > 0) {
    participants.forEach((p) => {
      if (!p) return
      const pId = p.id || p.customParticipantId || 'remote'
      const track = p.audioTrack || p.rawParticipant?.audioTrack || null
      if (track && track.kind === 'audio') {
        const trackKey = `cf-${pId}-audio`
        if (!seenIds.has(trackKey)) {
          seenIds.add(trackKey)
          result.push({
            id: trackKey,
            participantId: pId,
            track
          })
        }
      }
    })
  }

  // 2. Fallback to room.participants.joined if participants array was empty
  if (result.length === 0 && room?.participants?.joined) {
    const joinedMap = room.participants.joined
    const joinedList =
      typeof joinedMap.toArray === 'function'
        ? joinedMap.toArray()
        : Array.from(joinedMap.values ? joinedMap.values() : [])

    joinedList.forEach((p) => {
      if (!p) return
      const pId = p.id || p.customParticipantId || 'remote'
      const track = p.audioTrack
      if (track && track.kind === 'audio') {
        const trackKey = `cf-${pId}-audio`
        if (!seenIds.has(trackKey)) {
          seenIds.add(trackKey)
          result.push({
            id: trackKey,
            participantId: pId,
            track
          })
        }
      }
    })
  }

  return result
}

/**
 * Extracts all initial audio tracks (local microphone + remote participants).
 *
 * @param {Object} [params]
 * @param {any} [params.room]
 * @param {any} [params.localParticipant]
 * @param {Array|any} [params.participants]
 * @returns {{ localTrack: MediaStreamTrack|null, remoteTracks: Array<{ id: string, participantId: string, track: MediaStreamTrack }> }}
 */
export function extractInitialAudioTracks(params) {
  const { room, localParticipant, participants } = params || {}
  return {
    localTrack: getLocalMicTrack({ room, localParticipant }),
    remoteTracks: getRemoteAudioTracks({ room, participants })
  }
}

/**
 * Subscribes to dynamic room audio events on Cloudflare RealtimeKit:
 * - room.participants.joined on participantJoined / participantLeft
 * - each remote participant on audioUpdate
 * - room.self on audioUpdate
 *
 * @param {Object} [params]
 * @param {any} [params.room]
 * @param {any} [params.localParticipant]
 * @param {Array|any} [params.participants]
 * @param {Function} [params.onTrackAdded] - ({ id, participantId, track, isLocal }) => void
 * @param {Function} [params.onTrackRemoved] - ({ id, participantId, track, isLocal }) => void
 * @returns {() => void} Idempotent unsubscribe function
 */
export function subscribeToRoomAudio(params) {
  const {
    room,
    localParticipant,
    participants,
    onTrackAdded,
    onTrackRemoved
  } = params || {}

  let isUnsubscribed = false
  const cleanupTasks = []

  // Idempotent unsubscribe executor
  const unsubscribe = () => {
    if (isUnsubscribed) return
    isUnsubscribed = true
    while (cleanupTasks.length > 0) {
      try {
        const cleanup = cleanupTasks.pop()
        if (typeof cleanup === 'function') cleanup()
      } catch (err) {
        console.warn('[ScreenRecorderAudio] Error during audio listener cleanup:', err)
      }
    }
  }

  const boundParticipants = new Map() // participantId -> listener cleanup

  const bindParticipantAudioListener = (p) => {
    if (!p || typeof p.on !== 'function') return
    const pId = p.id || p.customParticipantId || 'remote'
    const trackKey = `cf-${pId}-audio`

    // If already bound, skip
    if (boundParticipants.has(pId)) return

    const handleAudioUpdate = (payload) => {
      if (isUnsubscribed) return
      const audioEnabled = payload?.audioEnabled !== undefined ? payload.audioEnabled : p.audioEnabled
      const audioTrack = payload?.audioTrack !== undefined ? payload.audioTrack : p.audioTrack

      if (audioEnabled && audioTrack && isLiveAudioTrack(audioTrack)) {
        onTrackAdded?.({
          id: trackKey,
          participantId: pId,
          track: audioTrack,
          isLocal: false
        })
      } else if (!audioEnabled || !audioTrack || audioTrack.readyState === 'ended') {
        onTrackRemoved?.({
          id: trackKey,
          participantId: pId,
          track: audioTrack || null,
          isLocal: false
        })
      }
    }

    p.on('audioUpdate', handleAudioUpdate)

    const unbindParticipant = () => {
      if (typeof p.off === 'function') {
        p.off('audioUpdate', handleAudioUpdate)
      } else if (typeof p.removeListener === 'function') {
        p.removeListener('audioUpdate', handleAudioUpdate)
      }
    }

    boundParticipants.set(pId, unbindParticipant)
    cleanupTasks.push(unbindParticipant)
  }

  // A. Bind existing participants (from room.participants.joined or participants array)
  const existingJoined = room?.participants?.joined
  if (existingJoined) {
    const list =
      typeof existingJoined.toArray === 'function'
        ? existingJoined.toArray()
        : Array.from(existingJoined.values ? existingJoined.values() : [])
    list.forEach(bindParticipantAudioListener)
  } else if (Array.isArray(participants)) {
    participants.forEach((p) => {
      const raw = p?.rawParticipant || p
      bindParticipantAudioListener(raw)
    })
  }

  // B. Listen for new participants joining and leaving
  if (existingJoined && typeof existingJoined.on === 'function') {
    const handleParticipantJoined = (p) => {
      if (isUnsubscribed || !p) return
      const pId = p.id || p.customParticipantId || 'remote'
      const trackKey = `cf-${pId}-audio`

      bindParticipantAudioListener(p)

      // If participant joins with mic already active
      if (p.audioEnabled && p.audioTrack && isLiveAudioTrack(p.audioTrack)) {
        onTrackAdded?.({
          id: trackKey,
          participantId: pId,
          track: p.audioTrack,
          isLocal: false
        })
      }
    }

    const handleParticipantLeft = (p) => {
      if (isUnsubscribed || !p) return
      const pId = p.id || p.customParticipantId || 'remote'
      const trackKey = `cf-${pId}-audio`

      // Unbind participant audio listener
      const unbind = boundParticipants.get(pId)
      if (unbind) {
        unbind()
        boundParticipants.delete(pId)
      }

      onTrackRemoved?.({
        id: trackKey,
        participantId: pId,
        track: p.audioTrack || null,
        isLocal: false
      })
    }

    const handleParticipantsCleared = () => {
      if (isUnsubscribed) return
      boundParticipants.forEach((unbind, pId) => {
        unbind()
        onTrackRemoved?.({
          id: `cf-${pId}-audio`,
          participantId: pId,
          isLocal: false
        })
      })
      boundParticipants.clear()
    }

    const handleParticipantsUpdate = () => {
      if (isUnsubscribed) return
      const list =
        typeof existingJoined.toArray === 'function'
          ? existingJoined.toArray()
          : Array.from(existingJoined.values ? existingJoined.values() : [])
      list.forEach(bindParticipantAudioListener)
    }

    existingJoined.on('participantJoined', handleParticipantJoined)
    existingJoined.on('participantLeft', handleParticipantLeft)
    try { existingJoined.on('participantsCleared', handleParticipantsCleared) } catch (_) {}
    try { existingJoined.on('participantsUpdate', handleParticipantsUpdate) } catch (_) {}

    cleanupTasks.push(() => {
      if (typeof existingJoined.off === 'function') {
        existingJoined.off('participantJoined', handleParticipantJoined)
        existingJoined.off('participantLeft', handleParticipantLeft)
        existingJoined.off('participantsCleared', handleParticipantsCleared)
        existingJoined.off('participantsUpdate', handleParticipantsUpdate)
      } else if (typeof existingJoined.removeListener === 'function') {
        existingJoined.removeListener('participantJoined', handleParticipantJoined)
        existingJoined.removeListener('participantLeft', handleParticipantLeft)
        existingJoined.removeListener('participantsCleared', handleParticipantsCleared)
        existingJoined.removeListener('participantsUpdate', handleParticipantsUpdate)
      }
    })
  }

  // C. Listen for local microphone toggle on room.self
  const selfObj = room?.self || localParticipant?.rawParticipant || null
  if (selfObj && typeof selfObj.on === 'function') {
    const handleSelfAudioUpdate = (payload) => {
      if (isUnsubscribed) return
      const audioEnabled = payload?.audioEnabled !== undefined ? payload.audioEnabled : selfObj.audioEnabled
      const audioTrack = payload?.audioTrack !== undefined ? payload.audioTrack : selfObj.audioTrack

      if (audioEnabled && audioTrack && isLiveAudioTrack(audioTrack)) {
        onTrackAdded?.({
          id: 'local-mic',
          participantId: selfObj.id || 'local',
          track: audioTrack,
          isLocal: true
        })
      } else if (!audioEnabled || !audioTrack || audioTrack.readyState === 'ended') {
        onTrackRemoved?.({
          id: 'local-mic',
          participantId: selfObj.id || 'local',
          track: audioTrack || null,
          isLocal: true
        })
      }
    }

    selfObj.on('audioUpdate', handleSelfAudioUpdate)
    cleanupTasks.push(() => {
      if (typeof selfObj.off === 'function') {
        selfObj.off('audioUpdate', handleSelfAudioUpdate)
      } else if (typeof selfObj.removeListener === 'function') {
        selfObj.removeListener('audioUpdate', handleSelfAudioUpdate)
      }
    })
  }

  return unsubscribe
}

/**
 * Safely creates a MediaStreamAudioSourceNode and connects it to the Web Audio destination node.
 *
 * Requirements:
 * - Only connects tracks with readyState === 'live'.
 * - Prevents duplicate connections using stable track/participant identifiers.
 * - Replaces stale tracks if an existing entry under the same trackKey changed.
 * - Captures connection errors cleanly.
 *
 * @param {Object} params
 * @param {AudioContext} params.audioCtx
 * @param {AudioNode} params.mixDest
 * @param {MediaStreamTrack} params.track
 * @param {string} params.trackKey - Stable identifier (e.g. 'local-mic', 'cf-peer1-audio')
 * @param {Map<string, { source: AudioNode, track: MediaStreamTrack, trackKey: string }>} params.connectedNodesMap
 * @returns {boolean} true if newly connected or replaced, false if rejected/skipped
 */
export function connectTrackToMixer(params) {
  const {
    audioCtx,
    mixDest,
    track,
    trackKey,
    connectedNodesMap
  } = params || {}
  if (!audioCtx || !mixDest || !track || !trackKey || !connectedNodesMap) {
    return false
  }

  // 1. Enforce live audio track constraint
  if (!isLiveAudioTrack(track)) {
    return false
  }

  // 2. Prevent duplicate connections if the identical track is already connected
  if (connectedNodesMap.has(trackKey)) {
    const existing = connectedNodesMap.get(trackKey)
    if (existing?.track === track) {
      return false // Already connected, duplicate ignored
    }
    // Track reference changed for this key: disconnect old source before connecting new
    try {
      existing?.source?.disconnect()
    } catch (_) {}
    connectedNodesMap.delete(trackKey)
  }

  // 3. Connect new MediaStream source to mix destination
  try {
    const stream = typeof MediaStream !== 'undefined' ? new MediaStream([track]) : { getAudioTracks: () => [track] }
    const sourceNode = audioCtx.createMediaStreamSource(stream)
    sourceNode.connect(mixDest)

    connectedNodesMap.set(trackKey, {
      source: sourceNode,
      track,
      trackKey
    })

    return true
  } catch (err) {
    console.warn(`[ScreenRecorderAudio] Error connecting track ${trackKey} to mixer:`, err)
    return false
  }
}

/**
 * Safely disconnects and removes an audio node from the Web Audio mixer.
 * Idempotent.
 *
 * @param {string} trackKey
 * @param {Map<string, { source: AudioNode, track: MediaStreamTrack, trackKey: string }>} connectedNodesMap
 * @returns {boolean} true if disconnected and removed, false if not found
 */
export function disconnectTrackFromMixer(trackKey, connectedNodesMap) {
  if (!trackKey || !connectedNodesMap || !connectedNodesMap.has(trackKey)) {
    return false
  }

  const entry = connectedNodesMap.get(trackKey)
  connectedNodesMap.delete(trackKey)

  if (entry?.source && typeof entry.source.disconnect === 'function') {
    try {
      entry.source.disconnect()
      return true
    } catch (err) {
      console.warn(`[ScreenRecorderAudio] Error disconnecting node for ${trackKey}:`, err)
      return true
    }
  }

  return true
}

/**
 * Disconnects and removes ALL audio nodes from the Web Audio mixer.
 * Idempotent.
 *
 * @param {Map<string, { source: AudioNode, track: MediaStreamTrack, trackKey: string }>} connectedNodesMap
 */
export function disconnectAllTracksFromMixer(connectedNodesMap) {
  if (!connectedNodesMap) return

  for (const entry of connectedNodesMap.values()) {
    if (entry?.source && typeof entry.source.disconnect === 'function') {
      try {
        entry.source.disconnect()
      } catch (_) {}
    }
  }

  connectedNodesMap.clear()
}
