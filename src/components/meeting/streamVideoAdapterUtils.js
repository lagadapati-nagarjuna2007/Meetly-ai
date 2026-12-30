/**
 * Pure normalization, lifecycle, and Virtual Device utilities for the
 * GetStream.io Video SDK adapter (StreamVideoAdapter.jsx).
 *
 * Extracted as a pure ES module so all lifecycle, camera-ownership, and
 * normalization logic can be unit-tested directly in Node.js.
 */

export const STREAM_CALL_TYPE = 'meetly_meeting'
export const STREAM_SEND_VIDEO_CAPABILITY = 'send-video'

/**
 * Converts camera/getUserMedia errors into user-friendly messages.
 */
export function getCameraErrorMessage(err) {
  const name = err?.name || ''
  const message = err?.message || ''

  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return 'Camera permission denied. Please allow camera access in your browser settings.'
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return 'No camera found. Please connect a camera and try again.'
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return 'Camera is in use by another application. Please close it and try again.'
  }
  if (name === 'OverconstrainedError') {
    return 'Camera does not support the requested settings. Try a different camera.'
  }
  if (name === 'AbortError') {
    return 'Camera initialization was interrupted. Please try again.'
  }
  if (message.toLowerCase().includes('could not start video source')) {
    return 'Camera is in use by another application. Please close it and try again.'
  }
  return `Camera error: ${message || name || 'Unknown error'}`
}

/**
 * Derives a stable, Stream-safe call ID from a Meetly AI meeting record.
 * Always produces the same call ID for every participant in the same meeting.
 *
 * Priority: room_name -> meeting_code -> meeting_id.
 *
 * @param {Object|null} meetingData
 * @returns {string|null}
 */
export function resolveStreamCallId(meetingData) {
  if (!meetingData || typeof meetingData !== 'object') return null

  const candidate =
    meetingData.room_name ||
    meetingData.meeting_code ||
    meetingData.meeting_id ||
    null

  if (typeof candidate !== 'string' || !candidate.trim()) return null

  const sanitized = candidate
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 64)

  return sanitized || null
}

/**
 * Maps Stream `CallingState` enum values to Meetly's normalized connection state
 * ('connected' | 'connecting' | 'reconnecting' | 'disconnected').
 *
 * @param {string|undefined|null} callingState
 * @returns {'connected'|'connecting'|'reconnecting'|'disconnected'}
 */
export function mapStreamCallingState(callingState) {
  switch (callingState) {
    case 'joined':
      return 'connected'
    case 'reconnecting':
    case 'migrating':
      return 'reconnecting'
    case 'joining':
    case 'idle':
    case 'ringing':
    case 'unknown':
    case undefined:
    case null:
      return 'connecting'
    case 'left':
    case 'offline':
    case 'reconnecting-failed':
    default:
      return 'disconnected'
  }
}

/**
 * Safely checks whether the current user has a given Stream call capability
 * (e.g. `OwnCapability.SEND_VIDEO` = `'send-video'`).
 *
 * @param {Object|null} call
 * @param {string} capability
 * @returns {boolean}
 */
export function hasStreamCapability(call, capability) {
  if (!call || !capability) return false

  if (typeof call.permissionsContext?.hasPermission === 'function') {
    try {
      return Boolean(call.permissionsContext.hasPermission(capability))
    } catch {
      return false
    }
  }

  const caps = call.state?.ownCapabilities
  if (Array.isArray(caps)) {
    return caps.includes(capability)
  }

  return false
}

/**
 * Extracts a MediaStreamTrack of the specified kind from a MediaStream-like object.
 *
 * @param {MediaStream|Object|null|undefined} stream
 * @param {'video'|'audio'} kind
 * @returns {MediaStreamTrack|null}
 */
export function extractTrackFromStream(stream, kind) {
  if (!stream) return null
  if (kind === 'video' && typeof stream.getVideoTracks === 'function') {
    return stream.getVideoTracks()[0] || null
  }
  if (kind === 'audio' && typeof stream.getAudioTracks === 'function') {
    return stream.getAudioTracks()[0] || null
  }
  if (typeof stream.getTracks === 'function') {
    return stream.getTracks().find((t) => t && t.kind === kind) || null
  }
  return null
}

/**
 * Safely checks whether a Stream participant is publishing video/audio/screenshare.
 * Falls back cleanly to checking the extracted track when `publishedTracks` is absent.
 *
 * @param {Object} p
 * @param {'video'|'audio'|'screenshare'} type
 * @param {MediaStreamTrack|null} track
 * @returns {boolean}
 */
function isParticipantPublishing(p, type, track) {
  if (!p) return false
  if (type === 'video' && typeof p.hasVideo === 'boolean') return p.hasVideo
  if (type === 'audio' && typeof p.hasAudio === 'boolean') return p.hasAudio
  if (type === 'screenshare' && typeof p.hasScreenShare === 'boolean') return p.hasScreenShare
  return Boolean(track && track.readyState !== 'ended')
}

/**
 * Normalizes a Stream Video participant into Meetly's MeetingRoomView contract.
 *
 * @param {Object|null} p - StreamVideoParticipant
 * @param {Object} [options]
 * @param {boolean} [options.isLocal=false]
 * @param {boolean} [options.isHost=false]
 * @param {Object|null} [options.user=null]
 * @param {Object|null} [options.call=null]
 * @returns {Object|null}
 */
export function normalizeStreamParticipant(
  p,
  { isLocal = false, isHost = false, user = null, call = null } = {}
) {
  if (!p) return null

  const sessionId = p.sessionId || p.id || p.userId
  const userId = p.userId || (isLocal ? user?.id : null) || sessionId
  const displayName = (
    (isLocal ? user?.name || user?.full_name : null) ||
    p.name ||
    (isLocal ? 'You' : 'Participant')
  ).trim()

  const videoTrack = extractTrackFromStream(p.videoStream, 'video')
  const audioTrack = extractTrackFromStream(p.audioStream, 'audio')
  const screenShareTrack = extractTrackFromStream(p.screenShareStream, 'video')
  const screenShareAudioTrack = extractTrackFromStream(p.screenShareAudioStream || p.screenShareStream, 'audio')

  const videoEnabled = isParticipantPublishing(p, 'video', videoTrack)
  const audioEnabled = isParticipantPublishing(p, 'audio', audioTrack)
  const screenShareEnabled = isParticipantPublishing(p, 'screenshare', screenShareTrack)

  const roles = Array.isArray(p.roles) ? p.roles : []
  const resolvedIsHost = Boolean(isHost || roles.includes('host') || roles.includes('admin'))

  const normalized = {
    id: sessionId,
    sid: sessionId,
    identity: userId,
    customParticipantId: userId,
    userId,
    name: displayName,
    isHost: resolvedIsHost,
    videoTrack,
    audioTrack,
    videoEnabled,
    audioEnabled,
    isCameraEnabled: videoEnabled,
    isMicrophoneEnabled: audioEnabled,
    screenShareEnabled,
    screenShareTracks: {
      video: screenShareTrack,
      audio: screenShareAudioTrack
    },
    isStream: true,
    rawParticipant: p
  }

  if (isLocal && call) {
    normalized.setName = async () => {
      // Stream user display names are managed via server-side upsertUsers
    }
    normalized.setMicrophoneEnabled = async (enabled) => {
      if (!call.microphone) return
      if (enabled) {
        await call.microphone.enable()
      } else {
        await call.microphone.disable()
      }
    }
    normalized.setScreenShareEnabled = async (enabled) => {
      if (!call.screenShare) return
      if (enabled) {
        await call.screenShare.enable()
      } else {
        await call.screenShare.disable()
      }
    }
  }

  return normalized
}

/**
 * Extracts active screen-share tracks from local and remote normalized Stream participants
 * into the format expected by ScreenShareView.jsx.
 *
 * @param {Object} params
 * @param {Object|null} [params.localParticipant]
 * @param {Array<Object>} [params.remoteParticipants=[]]
 * @returns {Array<Object>}
 */
export function normalizeStreamScreenShareTracks({ localParticipant, remoteParticipants = [] } = {}) {
  const tracks = []

  if (localParticipant?.screenShareEnabled && localParticipant?.screenShareTracks?.video) {
    tracks.push({
      id: `${localParticipant.id}-screenshare`,
      sid: `${localParticipant.id}-screenshare`,
      track: localParticipant.screenShareTracks.video,
      participant: localParticipant,
      isStream: true
    })
  }

  for (const p of remoteParticipants || []) {
    if (p?.screenShareEnabled && p?.screenShareTracks?.video) {
      tracks.push({
        id: `${p.id}-screenshare`,
        sid: `${p.id}-screenshare`,
        track: p.screenShareTracks.video,
        participant: p,
        isStream: true
      })
    }
  }

  return tracks
}

/**
 * Stops ONLY the cloned track safely without ever stopping the original physical track.
 *
 * @param {{ current: MediaStreamTrack|null }} clonedTrackRef
 */
export function stopClonedTrackOnly(clonedTrackRef) {
  if (!clonedTrackRef?.current) return
  try {
    if (typeof clonedTrackRef.current.stop === 'function') {
      clonedTrackRef.current.stop()
    }
  } catch {
    // Ignore stop errors during cleanup
  }
  clonedTrackRef.current = null
}

/**
 * Creates a single-owner physical camera manager shared between MediaPipe attendance
 * and Stream Video's Virtual Device.
 *
 * Guarantees:
 * - Only one physical webcam stream is acquired via `getUserMedia`.
 * - Transient `NotReadableError` / `TrackStartError` retries once after `retryDelayMs`.
 * - Physical track stays alive while either attendance OR meeting video requires it.
 *
 * @param {Object} [options]
 * @param {Function} [options.getMediaDevices]
 * @param {number} [options.retryDelayMs=400]
 */
export function createSharedCameraManager({
  getMediaDevices = () => (typeof navigator !== 'undefined' ? navigator.mediaDevices : null),
  retryDelayMs = 400
} = {}) {
  const physicalCameraStreamRef = { current: null }
  const physicalCameraTrackRef = { current: null }
  const acquiringCameraPromiseRef = { current: null }

  const acquireWithRetry = async (mediaDevices) => {
    const constraints = {
      video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' },
      audio: false
    }

    try {
      return await mediaDevices.getUserMedia(constraints)
    } catch (firstErr) {
      const isBusyError =
        firstErr?.name === 'NotReadableError' ||
        firstErr?.name === 'TrackStartError' ||
        (firstErr?.message && firstErr.message.toLowerCase().includes('could not start video source'))

      if (isBusyError) {
        await new Promise((r) => setTimeout(r, retryDelayMs))
        return await mediaDevices.getUserMedia(constraints)
      }
      throw firstErr
    }
  }

  const getOrCreatePhysicalTrack = async () => {
    if (physicalCameraTrackRef.current && physicalCameraTrackRef.current.readyState === 'live') {
      return physicalCameraTrackRef.current
    }
    if (physicalCameraTrackRef.current && physicalCameraTrackRef.current.readyState === 'ended') {
      physicalCameraTrackRef.current = null
      physicalCameraStreamRef.current = null
    }
    if (acquiringCameraPromiseRef.current) {
      const pending = await acquiringCameraPromiseRef.current
      if (pending && pending.readyState === 'live') {
        return pending
      }
      physicalCameraTrackRef.current = null
      physicalCameraStreamRef.current = null
    }

    const mediaDevices = getMediaDevices()
    if (!mediaDevices || typeof mediaDevices.getUserMedia !== 'function') {
      throw new Error('Camera API (navigator.mediaDevices.getUserMedia) is unavailable.')
    }

    acquiringCameraPromiseRef.current = (async () => {
      try {
        const stream = await acquireWithRetry(mediaDevices)
        physicalCameraStreamRef.current = stream
        const track = stream.getVideoTracks()[0]
        physicalCameraTrackRef.current = track

        if (track) {
          track.onended = () => {
            physicalCameraTrackRef.current = null
            physicalCameraStreamRef.current = null
          }
        }
        return track
      } finally {
        acquiringCameraPromiseRef.current = null
      }
    })()

    return await acquiringCameraPromiseRef.current
  }

  const releasePhysicalCameraIfUnneeded = ({ attendanceNeeds = false, meetingNeeds = false } = {}) => {
    if (attendanceNeeds || meetingNeeds) {
      return false
    }

    if (physicalCameraStreamRef.current) {
      try {
        physicalCameraStreamRef.current.getTracks().forEach((track) => track.stop())
      } catch {
        // Ignore teardown errors
      }
      physicalCameraStreamRef.current = null
    }
    if (physicalCameraTrackRef.current) {
      try {
        physicalCameraTrackRef.current.stop()
      } catch {
        // Ignore teardown errors
      }
      physicalCameraTrackRef.current = null
    }
    return true
  }

  return {
    physicalCameraStreamRef,
    physicalCameraTrackRef,
    getOrCreatePhysicalTrack,
    releasePhysicalCameraIfUnneeded
  }
}

/**
 * Registers Meetly AI's shared physical camera as a Stream Virtual Device on `call.camera`.
 *
 * - Original physical track stays owned by the shared camera manager (for MediaPipe attendance).
 * - Only a cloned track is passed to Stream inside `new MediaStream([clonedTrack])`.
 * - Stream's `stop` callback stops ONLY the cloned track and asks the shared manager to
 *   release the physical camera if neither attendance nor meeting video needs it.
 *
 * @param {Object} params
 * @param {Object} params.call - Stream Call instance
 * @param {Function} params.getOrCreatePhysicalTrack
 * @param {Function} params.releasePhysicalCameraIfUnneeded
 * @param {{ current: MediaStreamTrack|null }} params.clonedTrackRef
 * @param {{ current: boolean }} [params.meetingCamActiveRef]
 * @param {string} [params.label='Meetly AI Shared Camera']
 * @param {Function} [params.MediaStreamImpl] - Optional MediaStream constructor override for Node tests
 * @returns {Promise<{ deviceId: string, unregister: () => Promise<void> }>}
 */
export async function registerStreamVirtualCamera({
  call,
  getOrCreatePhysicalTrack,
  releasePhysicalCameraIfUnneeded,
  clonedTrackRef,
  meetingCamActiveRef,
  label = 'Meetly AI Shared Camera',
  MediaStreamImpl = globalThis.MediaStream
} = {}) {
  if (!call?.camera || typeof call.camera.registerVirtualDevice !== 'function') {
    throw new Error('Stream call camera manager does not support registerVirtualDevice.')
  }

  let unregistered = false

  const handle = call.camera.registerVirtualDevice({
    label,
    getUserMedia: async () => {
      if (meetingCamActiveRef) {
        meetingCamActiveRef.current = true
      }

      const physicalTrack = await getOrCreatePhysicalTrack()
      if (!physicalTrack || physicalTrack.readyState === 'ended') {
        if (meetingCamActiveRef) {
          meetingCamActiveRef.current = false
        }
        throw new Error('Unable to acquire a live physical camera track.')
      }

      // Stop any stale prior clone before replacing
      stopClonedTrackOnly(clonedTrackRef)

      const clonedTrack = physicalTrack.clone()
      if (clonedTrackRef) {
        clonedTrackRef.current = clonedTrack
      }

      const stream = new MediaStreamImpl([clonedTrack])

      return {
        stream,
        stop: () => {
          if (meetingCamActiveRef) {
            meetingCamActiveRef.current = false
          }
          // Stop ONLY the cloned track — never the original physical track!
          try {
            if (typeof clonedTrack.stop === 'function') {
              clonedTrack.stop()
            }
          } catch {
            // Ignore stop errors
          }
          if (clonedTrackRef && clonedTrackRef.current === clonedTrack) {
            clonedTrackRef.current = null
          }
          if (typeof releasePhysicalCameraIfUnneeded === 'function') {
            releasePhysicalCameraIfUnneeded()
          }
        }
      }
    }
  })

  if (typeof call.camera.select === 'function') {
    await call.camera.select(handle.deviceId)
  }

  const unregister = async () => {
    if (unregistered) return
    unregistered = true
    if (meetingCamActiveRef) {
      meetingCamActiveRef.current = false
    }
    stopClonedTrackOnly(clonedTrackRef)
    try {
      if (typeof handle.unregister === 'function') {
        await handle.unregister()
      }
    } catch {
      // Ignore unregister errors during teardown
    }
    if (typeof releasePhysicalCameraIfUnneeded === 'function') {
      releasePhysicalCameraIfUnneeded()
    }
  }

  return {
    deviceId: handle.deviceId,
    unregister
  }
}

/**
 * Creates/retrieves (for host) or joins (for attendee) a Stream Video call.
 *
 * Security rule:
 * - Only hosts (`isHost === true`) may create a call via `getOrCreate()` / `join({ create: true })`.
 * - Regular attendees call `join({ create: false })` so they cannot create arbitrary calls.
 *
 * @param {Object} params
 * @param {Object} params.client - Authenticated StreamVideoClient
 * @param {string} params.callId - Stable call ID derived from Meetly meeting record
 * @param {boolean} [params.isHost=false]
 * @param {string} [params.callType='default']
 * @returns {Promise<Object>} Stream Call instance
 */
export async function joinStreamCallSession({
  client,
  callId,
  isHost = false,
  callType = STREAM_CALL_TYPE
} = {}) {
  if (!client || typeof client.call !== 'function') {
    throw new Error('Authenticated Stream Video client is required to join a call.')
  }
  if (typeof callId !== 'string' || !callId.trim()) {
    throw new Error('A stable Stream callId is required to join a call.')
  }

  const call = client.call(callType, callId.trim())

  if (isHost) {
    if (typeof call.getOrCreate === 'function') {
      await call.getOrCreate()
    }
    await call.join({ create: false })
  } else {
    // Attendees must never create new meetings by submitting an arbitrary ID
    await call.join({ create: false })
  }

  return call
}

/**
 * Safely leaves (or ends, for hosts) a Stream Video call with full resource cleanup.
 * Keeps the original physical camera track alive when MediaPipe attendance still requires it.
 *
 * @param {Object} params
 * @param {Object|null} params.call
 * @param {Object|null} [params.virtualDeviceHandle]
 * @param {{ current: MediaStreamTrack|null }} [params.clonedTrackRef]
 * @param {{ current: boolean }} [params.meetingCamActiveRef]
 * @param {Function} [params.releasePhysicalCameraIfUnneeded]
 * @param {boolean} [params.endForEveryone=false]
 * @returns {Promise<{ success: boolean, error?: string }>}
 */
export async function leaveStreamCallSession({
  call,
  virtualDeviceHandle = null,
  clonedTrackRef = null,
  meetingCamActiveRef = null,
  releasePhysicalCameraIfUnneeded = null,
  endForEveryone = false
} = {}) {
  try {
    if (meetingCamActiveRef) {
      meetingCamActiveRef.current = false
    }

    if (call) {
      try {
        if (call.screenShare?.enabled && typeof call.screenShare.disable === 'function') {
          await call.screenShare.disable()
        }
      } catch {}

      try {
        if (call.camera?.enabled && typeof call.camera.disable === 'function') {
          await call.camera.disable()
        }
      } catch {}

      try {
        if (call.microphone?.enabled && typeof call.microphone.disable === 'function') {
          await call.microphone.disable()
        }
      } catch {}
    }

    if (virtualDeviceHandle && typeof virtualDeviceHandle.unregister === 'function') {
      await virtualDeviceHandle.unregister()
    } else {
      stopClonedTrackOnly(clonedTrackRef)
      if (typeof releasePhysicalCameraIfUnneeded === 'function') {
        releasePhysicalCameraIfUnneeded()
      }
    }

    if (call) {
      if (endForEveryone && typeof call.endCall === 'function') {
        await call.endCall()
      } else if (typeof call.leave === 'function') {
        await call.leave()
      }
    }

    return { success: true }
  } catch (err) {
    return {
      success: false,
      error: err?.message || 'Failed to leave Stream call.'
    }
  }
}
