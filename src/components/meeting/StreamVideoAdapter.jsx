import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react'
import {
  StreamCall,
  OwnCapability,
  ParticipantsAudio,
  useCallStateHooks,
  useStreamVideoClient
} from '@stream-io/video-react-sdk'
import { AlertTriangle } from 'lucide-react'
import MeetingRoomView from './MeetingRoomView'
import { requestStreamCallSession } from '../../services/streamClient'
import { getAuthHeaders } from '../../utils/authHeaders'
import {
  STREAM_CALL_TYPE,
  getCameraErrorMessage,
  resolveStreamCallId,
  mapStreamCallingState,
  hasStreamCapability,
  normalizeStreamParticipant,
  normalizeStreamScreenShareTracks,
  createSharedCameraManager,
  registerStreamVirtualCamera,
  joinStreamCallSession,
  leaveStreamCallSession
} from './streamVideoAdapterUtils'
import {
  STREAM_PERMISSIONS,
  createPermissionRequestStore
} from './streamPermissionUtils'
import StreamPermissionControls from './StreamPermissionControls'

const SCREEN_SHARE_API_BASE =
  (typeof import.meta !== 'undefined' && import.meta.env?.VITE_API_URL) || 'http://localhost:5000'

export {
  STREAM_CALL_TYPE,
  resolveStreamCallId,
  mapStreamCallingState,
  hasStreamCapability,
  normalizeStreamParticipant,
  normalizeStreamScreenShareTracks,
  createSharedCameraManager,
  registerStreamVirtualCamera,
  joinStreamCallSession,
  leaveStreamCallSession
}

/**
 * Inner coordinator residing inside <StreamCall call={call}>.
 * Connects Stream reactive hooks, Virtual Device camera sharing, and media controls
 * to the existing MeetingRoomView prop contract.
 */
export function StreamVideoInner({
  call,
  meetingData,
  setMeetingData,
  isHost: isHostProp,
  handleLeave,
  handleEndMeeting,
  handleDeleteMeeting,
  handleRename,
  handleCopyCode,
  handleCopyLink,
  lockMeeting,
  activateMeeting,
  showToast,
  user,
  attendanceConsent,
  endMeeting,
  expireMeeting,
  socket,
  socketReady,
  chatMessages,
  setChatMessages,
  ephemeralChatMessages,
  setEphemeralChatMessages,
  ephemeralChatPolicy,
  setEphemeralChatPolicy,
  activeChatConvTab,
  setActiveChatConvTab,
  selectedChatRecipient,
  setSelectedChatRecipient,
  typingUsers,
  setTypingUsers,
  handleLeaveWithAttendanceRef,
  waitingRequests,
  fetchWaitingRequests,
  isIntentionalLeaveRef,
  dbParticipants = []
}) {
  const { useCallCallingState, useLocalParticipant, useRemoteParticipants, useOwnCapabilities, useMicrophoneState } = useCallStateHooks()
  const callingState = useCallCallingState()
  const rawLocalParticipant = useLocalParticipant()
  const rawRemoteParticipants = useRemoteParticipants()
  const ownCapabilities = typeof useOwnCapabilities === 'function' ? useOwnCapabilities() : null
  const micState = typeof useMicrophoneState === 'function' ? useMicrophoneState() : null
  const wasMutedByHostRef = useRef(false)

  const isMountedRef = useRef(true)
  const isLeavingRef = useRef(false)
  const activatedRef = useRef(false)
  const micActionInFlightRef = useRef(false)
  const camActionInFlightRef = useRef(false)
  const shareActionInFlightRef = useRef(false)
  const virtualDeviceHandleRef = useRef(null)
  const clonedTrackRef = useRef(null)

  const [micActive, setMicActive] = useState(false)
  const [camActive, setCamActive] = useState(false)
  const [sharingActive, setSharingActive] = useState(false)
  const [camError, setCamError] = useState(null)
  const [camInitializing, setCamInitializing] = useState(false)
  const [pendingPermissionRequests, setPendingPermissionRequests] = useState([])
  const [approvedParticipants, setApprovedParticipants] = useState([])
  const [screenShareStatus, setScreenShareStatus] = useState('none')
  const [showScreenShareConfirm, setShowScreenShareConfirm] = useState(false)
  const [screenShareRequestLoading, setScreenShareRequestLoading] = useState(false)
  const permissionStoreRef = useRef(null)
  if (!permissionStoreRef.current) {
    permissionStoreRef.current = createPermissionRequestStore()
  }

  // Derive actual Stream capabilities (never rely on conflicting local booleans)
  const checkOwnCapability = useCallback(
    (cap) => {
      if (Array.isArray(ownCapabilities)) {
        return ownCapabilities.includes(cap)
      }
      return hasStreamCapability(call, cap)
    },
    [ownCapabilities, call]
  )

  const canModerate = checkOwnCapability(OwnCapability?.UPDATE_CALL_PERMISSIONS || 'update-call-permissions')

  // Host role calculations
  const originalHostId = meetingData?.host_id || meetingData?.hostId
  const assignedHostId = meetingData?.assigned_host_id
  const activeHostId = meetingData?.active_host_id
  const currentUserId = user?.id

  const isOriginalHost = Boolean(currentUserId) && Boolean(originalHostId) &&
    String(currentUserId).trim().toLowerCase() === String(originalHostId).trim().toLowerCase()
  const isAssignedHost = Boolean(currentUserId) && Boolean(assignedHostId) &&
    String(currentUserId).trim().toLowerCase() === String(assignedHostId).trim().toLowerCase()
  const isActiveHost = Boolean(currentUserId) && Boolean(activeHostId) &&
    String(currentUserId).trim().toLowerCase() === String(activeHostId).trim().toLowerCase()

  const canManageMeeting = isOriginalHost || isActiveHost || Boolean(isHostProp)
  const canManageHostAssignment = isOriginalHost
  const isHost = canManageMeeting

  // Shared single-owner physical camera manager (MediaPipe attendance + Stream Virtual Device)
  const cameraManagerRef = useRef(null)
  if (!cameraManagerRef.current) {
    cameraManagerRef.current = createSharedCameraManager()
  }

  const attendanceNeedsCameraRef = useRef(
    Boolean(meetingData?.enable_ai_attendance && attendanceConsent === 'Granted')
  )
  const meetingCamActiveRef = useRef(false)
  const meetingDataRef = useRef(meetingData)
  const attendanceConsentRef = useRef(attendanceConsent)

  useEffect(() => {
    meetingDataRef.current = meetingData
  }, [meetingData])

  useEffect(() => {
    attendanceConsentRef.current = attendanceConsent
  }, [attendanceConsent])

  useEffect(() => {
    if (meetingData?.enable_ai_attendance && attendanceConsent === 'Granted') {
      attendanceNeedsCameraRef.current = true
    }
  }, [meetingData?.enable_ai_attendance, attendanceConsent])

  const getOrCreatePhysicalTrack = useCallback(
    () => cameraManagerRef.current.getOrCreatePhysicalTrack(),
    []
  )

  const releasePhysicalCameraIfUnneeded = useCallback(() => {
    const isConsentGranted = attendanceConsentRef.current === 'Granted' || attendanceConsent === 'Granted'
    const isAttendanceMeeting = Boolean(
      meetingDataRef.current?.enable_ai_attendance || meetingData?.enable_ai_attendance
    )
    const isLeaving = Boolean(isIntentionalLeaveRef?.current)

    const attendanceNeeds =
      (isAttendanceMeeting && isConsentGranted && !isLeaving) ||
      Boolean(attendanceNeedsCameraRef.current && !isLeaving)
    const meetingNeeds = Boolean(meetingCamActiveRef.current && !isLeaving)

    return cameraManagerRef.current.releasePhysicalCameraIfUnneeded({
      attendanceNeeds,
      meetingNeeds
    })
  }, [attendanceConsent, meetingData?.enable_ai_attendance, isIntentionalLeaveRef])

  // Register Stream Virtual Device once per call so Stream always publishes a cloned track
  // and leaves the original physical track untouched for MediaPipe attendance.
  useEffect(() => {
    if (!call) return undefined
    isMountedRef.current = true
    let active = true

    const setupVirtualCamera = async () => {
      if (virtualDeviceHandleRef.current) return
      try {
        const handle = await registerStreamVirtualCamera({
          call,
          getOrCreatePhysicalTrack,
          releasePhysicalCameraIfUnneeded,
          clonedTrackRef,
          meetingCamActiveRef
        })
        if (!active) {
          await handle.unregister()
          return
        }
        virtualDeviceHandleRef.current = handle
      } catch (err) {
        if (active && isMountedRef.current) {
          console.warn('[StreamVideoAdapter] Virtual camera registration warning:', err?.message)
        }
      }
    }

    setupVirtualCamera()

    return () => {
      active = false
      isMountedRef.current = false
      const handle = virtualDeviceHandleRef.current
      virtualDeviceHandleRef.current = null
      if (handle) {
        handle.unregister().catch(() => {})
      } else {
        meetingCamActiveRef.current = false
        releasePhysicalCameraIfUnneeded()
      }
    }
  }, [call, getOrCreatePhysicalTrack, releasePhysicalCameraIfUnneeded])

  // Hydrate server-authoritative screen-share approval state on mount / meeting change
  const meetingCode = meetingData?.meeting_code || meetingData?.meetingCode || ''
  useEffect(() => {
    if (!meetingCode) return undefined
    let active = true

    const fetchScreenShareStatus = async () => {
      try {
        const res = await fetch(
          `${SCREEN_SHARE_API_BASE}/api/meetings/security/screen-share/status/${encodeURIComponent(meetingCode)}`,
          { headers: getAuthHeaders(), credentials: 'include' }
        )
        if (!res.ok) return
        const data = await res.json()
        if (!active || !isMountedRef.current) return
        if (data?.isHost) {
          setPendingPermissionRequests(Array.isArray(data.pendingRequests) ? data.pendingRequests : [])
          setApprovedParticipants(Array.isArray(data.approvedParticipants) ? data.approvedParticipants : [])
        } else {
          setScreenShareStatus(data?.myStatus || 'none')
        }
      } catch {}
    }

    fetchScreenShareStatus()
    return () => {
      active = false
    }
  }, [meetingCode, isHost])

  // Real-time Socket.IO listeners for backend-verified screen-share approval workflow
  useEffect(() => {
    const currentSocket = socket?.current
    if (!currentSocket) return undefined

    const handleScreenShareCreated = (record) => {
      if (!record || !isMountedRef.current) return
      if (isHost || canModerate) {
        setPendingPermissionRequests((prev) => {
          const exists = prev.some((r) => r.userId === record.userId)
          return exists ? prev.map((r) => (r.userId === record.userId ? record : r)) : [...prev, record]
        })
        showToast?.(`${record.userName || 'A participant'} requested to share their screen.`, 'info')
      }
    }

    const handleScreenShareUpdated = (record) => {
      if (!record || !isMountedRef.current) return
      const isMe = user?.id && String(record.userId) === String(user.id)

      if (isHost || canModerate) {
        if (record.status === 'pending') {
          setPendingPermissionRequests((prev) =>
            prev.some((r) => r.userId === record.userId)
              ? prev.map((r) => (r.userId === record.userId ? record : r))
              : [...prev, record]
          )
        } else {
          setPendingPermissionRequests((prev) => prev.filter((r) => r.userId !== record.userId))
        }

        if (record.status === 'approved') {
          setApprovedParticipants((prev) =>
            prev.some((p) => p.userId === record.userId)
              ? prev.map((p) => (p.userId === record.userId ? record : p))
              : [...prev, record]
          )
        } else {
          setApprovedParticipants((prev) => prev.filter((p) => p.userId !== record.userId))
        }
      }

      if (isMe) {
        setScreenShareStatus(record.status || 'none')
        if (record.status === 'approved') {
          showToast?.('Host approved your screen-sharing request! Click Share Screen to start.', 'success')
        } else if (record.status === 'rejected') {
          showToast?.('Host rejected your screen-sharing request.', 'info')
        } else if (record.status === 'expired') {
          showToast?.('Your screen-sharing request expired.', 'info')
        } else if (record.status === 'revoked') {
          setSharingActive(false)
          call?.screenShare?.disable?.().catch(() => {})
          showToast?.('Screen-sharing permission was revoked.', 'info')
        }
      }
    }

    currentSocket.on('screen_share_request_created', handleScreenShareCreated)
    currentSocket.on('screen_share_request_updated', handleScreenShareUpdated)

    return () => {
      currentSocket.off('screen_share_request_created', handleScreenShareCreated)
      currentSocket.off('screen_share_request_updated', handleScreenShareUpdated)
    }
  }, [socket, socketReady, isHost, canModerate, user?.id, call, showToast])

  // Attendee sends screen-sharing request via backend API (never starts sharing directly)
  const handleConfirmSendScreenShareRequest = useCallback(async () => {
    if (!meetingCode || screenShareRequestLoading) return
    setScreenShareRequestLoading(true)
    try {
      const res = await fetch(`${SCREEN_SHARE_API_BASE}/api/meetings/security/screen-share/request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
        credentials: 'include',
        body: JSON.stringify({ meetingCode })
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        if (data?.code === 'DUPLICATE_REQUEST') {
          setScreenShareStatus('pending')
          setShowScreenShareConfirm(false)
          showToast?.('You already have a pending screen-sharing request.', 'info')
          return
        }
        throw new Error(data?.message || 'Failed to send screen-sharing request.')
      }
      if (isMountedRef.current) {
        setScreenShareStatus(data?.status || 'pending')
        setShowScreenShareConfirm(false)
      }
      showToast?.('Screen-sharing request sent to host.', 'info')
    } catch (err) {
      showToast?.(err?.message || 'Failed to send screen-sharing request.', 'error')
    } finally {
      if (isMountedRef.current) setScreenShareRequestLoading(false)
    }
  }, [meetingCode, screenShareRequestLoading, showToast])

  const handleCancelPermissionRequest = useCallback(async () => {
    if (!meetingCode) return
    try {
      const res = await fetch(`${SCREEN_SHARE_API_BASE}/api/meetings/security/screen-share/cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
        credentials: 'include',
        body: JSON.stringify({ meetingCode })
      })
      if (res.ok && isMountedRef.current) {
        setScreenShareStatus('cancelled')
        showToast?.('Screen-sharing request cancelled.', 'info')
      }
    } catch {
      showToast?.('Failed to cancel screen-sharing request.', 'error')
    }
  }, [meetingCode, showToast])

  // Host approves screen-sharing request via backend (server verifies host + grants Stream permission)
  const handleApprovePermission = useCallback(
    async (targetUserId) => {
      if (!meetingCode || !(isHost || canModerate)) return
      try {
        const res = await fetch(`${SCREEN_SHARE_API_BASE}/api/meetings/security/screen-share/approve`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
          credentials: 'include',
          body: JSON.stringify({ meetingCode, targetUserId })
        })
        const data = await res.json().catch(() => ({}))
        if (!res.ok) {
          throw new Error(data?.message || 'Failed to approve screen-sharing request.')
        }
        showToast?.('Screen-sharing request approved.', 'success')
      } catch (err) {
        showToast?.(err?.message || 'Failed to approve screen-sharing request.', 'error')
      }
    },
    [meetingCode, isHost, canModerate, showToast]
  )

  const handleRejectPermission = useCallback(
    async (targetUserId) => {
      if (!meetingCode || !(isHost || canModerate)) return
      try {
        const res = await fetch(`${SCREEN_SHARE_API_BASE}/api/meetings/security/screen-share/reject`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
          credentials: 'include',
          body: JSON.stringify({ meetingCode, targetUserId })
        })
        const data = await res.json().catch(() => ({}))
        if (!res.ok) {
          throw new Error(data?.message || 'Failed to reject screen-sharing request.')
        }
        showToast?.('Screen-sharing request rejected.', 'info')
      } catch (err) {
        showToast?.(err?.message || 'Failed to reject screen-sharing request.', 'error')
      }
    },
    [meetingCode, isHost, canModerate, showToast]
  )

  const handleRevokePermission = useCallback(
    async (targetUserId) => {
      if (!meetingCode || !(isHost || canModerate)) return
      try {
        const res = await fetch(`${SCREEN_SHARE_API_BASE}/api/meetings/security/screen-share/revoke`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
          credentials: 'include',
          body: JSON.stringify({ meetingCode, targetUserId })
        })
        const data = await res.json().catch(() => ({}))
        if (!res.ok) {
          throw new Error(data?.message || 'Failed to revoke screen-sharing permission.')
        }
        showToast?.('Screen-sharing permission revoked.', 'info')
      } catch (err) {
        showToast?.(err?.message || 'Failed to revoke screen-sharing permission.', 'error')
      }
    },
    [meetingCode, isHost, canModerate, showToast]
  )

  // Keep micActive aligned with Stream's authoritative microphone state
  useEffect(() => {
    if (micState && typeof micState.isMute === 'boolean' && isMountedRef.current) {
      setMicActive(!micState.isMute)
    }
  }, [micState?.isMute])

  // Socket.IO listener for host_mute_toggle (server-initiated individual mute)
  useEffect(() => {
    const currentSocket = socket?.current
    if (!currentSocket) return undefined

    const handleHostMuteToggle = async ({ userId: targetUid, participantIdentity, mute }) => {
      const currentUid = user?.id
      const isMe =
        (currentUid && targetUid && String(targetUid) === String(currentUid)) ||
        (currentUid && participantIdentity && String(participantIdentity) === String(currentUid))
      if (!isMe || !call?.microphone) return

      if (mute) {
        wasMutedByHostRef.current = true
        try {
          await call.microphone.disable()
        } catch {}
        if (isMountedRef.current) setMicActive(false)
        showToast?.('The host muted your microphone.', 'info')
      } else if (wasMutedByHostRef.current) {
        wasMutedByHostRef.current = false
        try {
          await call.microphone.enable()
          if (isMountedRef.current) setMicActive(true)
          showToast?.('Microphone unmuted.', 'success')
        } catch {}
      }
    }

    currentSocket.on('host_mute_toggle', handleHostMuteToggle)
    return () => {
      currentSocket.off('host_mute_toggle', handleHostMuteToggle)
    }
  }, [socket, socketReady, user?.id, call, showToast])

  // Socket.IO listener for meeting_mute_all_changed (server-initiated mute-all lock)
  useEffect(() => {
    const currentSocket = socket?.current
    if (!currentSocket) return undefined

    const handleMuteAllChanged = async ({ muteAllEnabled }) => {
      setMeetingData((prev) => (prev ? { ...prev, mute_all_enabled: Boolean(muteAllEnabled) } : null))

      if (muteAllEnabled && !isHost && call?.microphone) {
        wasMutedByHostRef.current = true
        try {
          await call.microphone.disable()
        } catch {}
        if (isMountedRef.current) setMicActive(false)
        showToast?.('The host has locked all participant microphones.', 'info')
      } else if (!muteAllEnabled && !isHost) {
        showToast?.('Microphones are no longer locked by the host.', 'info')
      }
    }

    currentSocket.on('meeting_mute_all_changed', handleMuteAllChanged)
    return () => {
      currentSocket.off('meeting_mute_all_changed', handleMuteAllChanged)
    }
  }, [socket, socketReady, isHost, call, setMeetingData, showToast])

  // Activate meeting once Stream call reports joined
  useEffect(() => {
    if (callingState !== 'joined' || activatedRef.current || !meetingData?.meeting_id) return
    activatedRef.current = true
    if (typeof activateMeeting === 'function') {
      activateMeeting(meetingData.meeting_id)
        .then((res) => {
          if (res?.scheduledEndTime) {
            setMeetingData((prev) =>
              prev
                ? {
                    ...prev,
                    scheduled_end_time: res.scheduledEndTime,
                    meeting_status: 'Active'
                  }
                : null
            )
          }
        })
        .catch(() => {})
    }
  }, [callingState, meetingData?.meeting_id, activateMeeting, setMeetingData])

  // Camera ON/OFF via Stream Virtual Device (independent — no host approval required)
  const handleToggleCam = useCallback(async () => {
    if (!call?.camera || camActionInFlightRef.current) return
    camActionInFlightRef.current = true
    setCamError(null)

    try {
      if (camActive) {
        meetingCamActiveRef.current = false
        await call.camera.disable()
        if (isMountedRef.current) {
          setCamActive(false)
        }
        releasePhysicalCameraIfUnneeded()
        showToast?.('Camera turned off', 'info')
      } else {
        if (isMountedRef.current) setCamInitializing(true)

        if (!virtualDeviceHandleRef.current) {
          virtualDeviceHandleRef.current = await registerStreamVirtualCamera({
            call,
            getOrCreatePhysicalTrack,
            releasePhysicalCameraIfUnneeded,
            clonedTrackRef,
            meetingCamActiveRef
          })
        }

        meetingCamActiveRef.current = true
        await call.camera.enable()
        if (isMountedRef.current) {
          setCamActive(true)
        }
        showToast?.('Camera turned on', 'success')
      }
    } catch (err) {
      meetingCamActiveRef.current = false
      releasePhysicalCameraIfUnneeded()
      const msg = getCameraErrorMessage(err)
      if (isMountedRef.current) {
        setCamError(msg)
        setCamActive(false)
      }
      showToast?.(msg, 'error')
    } finally {
      camActionInFlightRef.current = false
      if (isMountedRef.current) setCamInitializing(false)
    }
  }, [call, camActive, getOrCreatePhysicalTrack, releasePhysicalCameraIfUnneeded, showToast])

  // Microphone ON/OFF
  const handleToggleMic = useCallback(async () => {
    if (!call?.microphone || micActionInFlightRef.current) return
    if (!isHost && meetingData?.mute_all_enabled) {
      showToast?.('The host has locked all participant microphones.', 'info')
      return
    }
    micActionInFlightRef.current = true
    try {
      if (micActive) {
        await call.microphone.disable()
        if (isMountedRef.current) setMicActive(false)
        showToast?.('Microphone muted', 'info')
      } else {
        await call.microphone.enable()
        if (isMountedRef.current) setMicActive(true)
        showToast?.('Microphone unmuted', 'success')
      }
    } catch (err) {
      console.error('[StreamVideoAdapter] Microphone toggle failed:', err)
      showToast?.('Failed to toggle microphone.', 'error')
    } finally {
      micActionInFlightRef.current = false
    }
  }, [call, micActive, isHost, meetingData?.mute_all_enabled, showToast])

  // Screen Share ON/OFF — Host shares directly; participants require backend-verified host approval
  const startScreenShareVerified = useCallback(async () => {
    if (!call?.screenShare || shareActionInFlightRef.current) return
    shareActionInFlightRef.current = true
    try {
      if (!isHost && meetingCode) {
        const verifyRes = await fetch(`${SCREEN_SHARE_API_BASE}/api/meetings/security/screen-share/verify`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
          credentials: 'include',
          body: JSON.stringify({ meetingCode })
        })
        if (!verifyRes.ok) {
          if (isMountedRef.current) {
            setScreenShareStatus('none')
            setShowScreenShareConfirm(true)
          }
          showToast?.('Host approval is required before sharing your screen.', 'info')
          return
        }
      }

      await call.screenShare.enable()
      if (isMountedRef.current) setSharingActive(true)
      showToast?.('Screen sharing started', 'info')
    } catch (err) {
      console.error('[StreamVideoAdapter] Screen share start failed:', err)
      showToast?.('Failed to start screen sharing.', 'error')
    } finally {
      shareActionInFlightRef.current = false
    }
  }, [call, isHost, meetingCode, showToast])

  const handleToggleShare = useCallback(async () => {
    if (!call?.screenShare || shareActionInFlightRef.current) return

    if (sharingActive) {
      shareActionInFlightRef.current = true
      try {
        await call.screenShare.disable()
        if (isMountedRef.current) setSharingActive(false)
        if (!isHost && meetingCode) {
          await fetch(`${SCREEN_SHARE_API_BASE}/api/meetings/security/screen-share/revoke`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
            credentials: 'include',
            body: JSON.stringify({ meetingCode })
          }).catch(() => {})
          if (isMountedRef.current) setScreenShareStatus('revoked')
        }
        showToast?.('Screen sharing stopped', 'info')
      } catch (err) {
        console.error('[StreamVideoAdapter] Screen share stop failed:', err)
        showToast?.('Failed to stop screen sharing.', 'error')
      } finally {
        shareActionInFlightRef.current = false
      }
      return
    }

    // Host can share directly; participants must request approval first
    if (isHost) {
      await startScreenShareVerified()
      return
    }

    if (screenShareStatus === 'approved') {
      await startScreenShareVerified()
      return
    }

    if (screenShareStatus === 'pending') {
      showToast?.('Your screen-sharing request is awaiting host approval.', 'info')
      return
    }

    setShowScreenShareConfirm(true)
  }, [call, sharingActive, isHost, meetingCode, screenShareStatus, startScreenShareVerified, showToast])

  // Normalized participants matching MeetingRoomView contract
  const localParticipant = useMemo(
    () =>
      normalizeStreamParticipant(rawLocalParticipant, {
        isLocal: true,
        isHost,
        user,
        call
      }),
    [rawLocalParticipant, isHost, user, call]
  )

  const participants = useMemo(
    () =>
      (rawRemoteParticipants || [])
        .map((p) => normalizeStreamParticipant(p, { isLocal: false }))
        .filter(Boolean),
    [rawRemoteParticipants]
  )

  const allParticipants = useMemo(() => {
    const raw = [localParticipant, ...participants].filter(Boolean)
    const pMap = new Map()
    raw.forEach((p) => {
      const key = p.id || p.identity || p.sid
      if (key && !pMap.has(key)) pMap.set(key, p)
    })
    return Array.from(pMap.values())
  }, [localParticipant, participants])

  const tracks = useMemo(
    () => normalizeStreamScreenShareTracks({ localParticipant, remoteParticipants: participants }),
    [localParticipant, participants]
  )

  const connectionState = useMemo(() => mapStreamCallingState(callingState), [callingState])
  const isReconnecting = connectionState === 'reconnecting'

  // Participant leave (does NOT end the meeting for everyone)
  const handleAdapterLeave = useCallback(async () => {
    if (isLeavingRef.current) return
    isLeavingRef.current = true
    if (isIntentionalLeaveRef) {
      isIntentionalLeaveRef.current = true
    }

    await leaveStreamCallSession({
      call,
      virtualDeviceHandle: virtualDeviceHandleRef.current,
      clonedTrackRef,
      meetingCamActiveRef,
      releasePhysicalCameraIfUnneeded,
      endForEveryone: false
    })
    virtualDeviceHandleRef.current = null

    if (typeof handleLeave === 'function') {
      await handleLeave()
    }
  }, [call, handleLeave, isIntentionalLeaveRef, releasePhysicalCameraIfUnneeded])

  // Host end call for everyone — ONLY leave/end Stream call AFTER backend confirms termination
  const handleAdapterEndMeeting = useCallback(async () => {
    if (isLeavingRef.current) return

    let endResult = { success: true }
    if (typeof handleEndMeeting === 'function') {
      endResult = await handleEndMeeting()
    }

    // Do NOT tear down the Stream call if user cancelled or backend rejected (e.g. 403)
    if (!endResult || endResult.success === false) {
      return
    }

    isLeavingRef.current = true
    if (isIntentionalLeaveRef) {
      isIntentionalLeaveRef.current = true
    }

    await leaveStreamCallSession({
      call,
      virtualDeviceHandle: virtualDeviceHandleRef.current,
      clonedTrackRef,
      meetingCamActiveRef,
      releasePhysicalCameraIfUnneeded,
      endForEveryone: true
    })
    virtualDeviceHandleRef.current = null
  }, [call, handleEndMeeting, isIntentionalLeaveRef, releasePhysicalCameraIfUnneeded])

  return (
    <>
      <ParticipantsAudio participants={rawRemoteParticipants || []} />
      <MeetingRoomView
        room={call}
        localParticipant={localParticipant}
        participants={participants}
        allParticipants={allParticipants}
        tracks={tracks}
        connectionState={connectionState}
        isReconnecting={isReconnecting}
        roomState={connectionState === 'connected' ? 'connected' : callingState || 'init'}
        micActive={micActive}
        camActive={camActive}
        sharingActive={sharingActive}
        camInitializing={camInitializing}
        camError={camError}
        onToggleMic={handleToggleMic}
        onToggleCam={handleToggleCam}
        onToggleShare={handleToggleShare}
        getOrCreatePhysicalTrack={getOrCreatePhysicalTrack}
        releasePhysicalCameraIfUnneeded={releasePhysicalCameraIfUnneeded}
        attendanceNeedsCameraRef={attendanceNeedsCameraRef}
        meetingCamActiveRef={meetingCamActiveRef}
        physicalCameraStreamRef={cameraManagerRef.current.physicalCameraStreamRef}
        meetingData={meetingData}
        setMeetingData={setMeetingData}
        isHost={isHost}
        canManageMeeting={canManageMeeting}
        canManageHostAssignment={canManageHostAssignment}
        isOriginalHost={isOriginalHost}
        isAssignedHost={isAssignedHost}
        isActiveHost={isActiveHost}
        handleLeave={handleAdapterLeave}
        handleEndMeeting={handleAdapterEndMeeting}
        handleDeleteMeeting={handleDeleteMeeting}
        handleRename={handleRename}
        handleCopyCode={handleCopyCode}
        handleCopyLink={handleCopyLink}
        lockMeeting={lockMeeting}
        activateMeeting={activateMeeting}
        showToast={showToast}
        user={user}
        attendanceConsent={attendanceConsent}
        endMeeting={endMeeting}
        expireMeeting={expireMeeting}
        socket={socket}
        socketReady={socketReady}
        chatMessages={chatMessages}
        setChatMessages={setChatMessages}
        ephemeralChatMessages={ephemeralChatMessages}
        setEphemeralChatMessages={setEphemeralChatMessages}
        ephemeralChatPolicy={ephemeralChatPolicy}
        setEphemeralChatPolicy={setEphemeralChatPolicy}
        activeChatConvTab={activeChatConvTab}
        setActiveChatConvTab={setActiveChatConvTab}
        selectedChatRecipient={selectedChatRecipient}
        setSelectedChatRecipient={setSelectedChatRecipient}
        typingUsers={typingUsers}
        setTypingUsers={setTypingUsers}
        handleLeaveWithAttendanceRef={handleLeaveWithAttendanceRef}
        waitingRequests={waitingRequests}
        fetchWaitingRequests={fetchWaitingRequests}
        isIntentionalLeaveRef={isIntentionalLeaveRef}
        dbParticipants={dbParticipants}
        screenSharePendingRequests={pendingPermissionRequests}
        screenShareApprovedParticipants={approvedParticipants}
        onApproveScreenShare={handleApprovePermission}
        onRejectScreenShare={handleRejectPermission}
        onRevokeScreenShare={handleRevokePermission}
      />
      <div className="fixed bottom-24 right-4 z-40 pointer-events-auto">
        <StreamPermissionControls
          canModerate={isActiveHost || canModerate}
          hideHostPanel={true}
          screenShareStatus={screenShareStatus}
          showScreenShareConfirm={showScreenShareConfirm}
          screenShareRequestLoading={screenShareRequestLoading}
          pendingHostRequests={pendingPermissionRequests}
          approvedParticipants={approvedParticipants}
          onConfirmSendScreenShareRequest={handleConfirmSendScreenShareRequest}
          onDismissScreenShareConfirm={() => setShowScreenShareConfirm(false)}
          onCancelSelfRequest={handleCancelPermissionRequest}
          onStartApprovedScreenShare={startScreenShareVerified}
          onApproveRequest={handleApprovePermission}
          onRejectRequest={handleRejectPermission}
          onRevokePermission={handleRevokePermission}
        />
      </div>
    </>
  )
}

/**
 * StreamVideoAdapter
 *
 * Sole media provider adapter for GetStream.io Video SDK.
 * Authorizes every call session through backend `POST /api/stream/session`
 * before calling `call.join({ create: false })` on the client.
 */
export default function StreamVideoAdapter(props) {
  const hookClient = useStreamVideoClient()
  const client = props.client || hookClient
  const meetingIdentifier =
    props.meetingData?.meeting_id ||
    props.meetingData?.meeting_code ||
    resolveStreamCallId(props.meetingData)

  const [call, setCall] = useState(props.call || null)
  const [joinError, setJoinError] = useState(null)
  const [retryCount, setRetryCount] = useState(0)

  const callRef = useRef(props.call || null)
  const unmountTimerRef = useRef(null)

  useEffect(() => {
    if (props.call) {
      callRef.current = props.call
      setCall(props.call)
      return undefined
    }

    if (!client || !meetingIdentifier) {
      return undefined
    }

    let cancelled = false
    const abortController = new AbortController()
    setJoinError(null)

    if (unmountTimerRef.current) {
      clearTimeout(unmountTimerRef.current)
      unmountTimerRef.current = null
    }

    const authorizeAndJoin = async () => {
      // 1. Authoritative backend session check:
      //    - Active host: server creates/retrieves call with role='host'
      //    - Admitted attendee: server verifies admission & enrolls role='call_member'
      const session = await requestStreamCallSession({
        meetingId: meetingIdentifier,
        signal: abortController.signal
      })

      if (cancelled) return null

      // 2. Client ALWAYS joins existing call with { create: false }
      return await joinStreamCallSession({
        client,
        callId: session.callId,
        callType: session.callType || props.callType || STREAM_CALL_TYPE
      })
    }

    authorizeAndJoin()
      .then((joinedCall) => {
        if (!joinedCall) return
        if (cancelled) {
          joinedCall.leave?.().catch(() => {})
          return
        }
        callRef.current = joinedCall
        setCall(joinedCall)
      })
      .catch((err) => {
        if (!cancelled && err?.name !== 'AbortError') {
          console.error('[StreamVideoAdapter] Failed to authorize/join Stream call:', err?.code || err?.message)
          setJoinError(err)
        }
      })

    return () => {
      cancelled = true
      abortController.abort()
      const activeCall = callRef.current
      if (!activeCall) return

      if (props.isIntentionalLeaveRef?.current) {
        activeCall.leave?.().catch(() => {})
        callRef.current = null
        return
      }

      // Deferred leave protects React 19 Strict Mode's synchronous remount
      unmountTimerRef.current = setTimeout(() => {
        if (callRef.current === activeCall) {
          activeCall.leave?.().catch(() => {})
          callRef.current = null
        }
      }, 150)
    }
  }, [client, meetingIdentifier, props.call, props.callType, props.isIntentionalLeaveRef, retryCount])

  if (joinError) {
    return (
      <div className="fixed inset-0 z-50 bg-[#04050b] flex flex-col items-center justify-center p-6 text-center select-none">
        <div className="max-w-md w-full bg-slate-900/90 border border-red-500/20 rounded-2xl p-6 flex flex-col items-center gap-4 shadow-2xl">
          <div className="w-12 h-12 rounded-full bg-red-500/10 border border-red-500/20 flex items-center justify-center text-red-400">
            <AlertTriangle size={24} />
          </div>
          <h2 className="text-base font-bold text-white">Stream Video Error</h2>
          <p className="text-xs text-red-300 bg-red-950/40 border border-red-900/50 p-3 rounded-xl w-full text-left font-mono break-words">
            {joinError?.message || String(joinError)}
          </p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setJoinError(null)
                setRetryCount((c) => c + 1)
              }}
              className="px-4 py-2 rounded-xl bg-purple-600 hover:bg-purple-700 text-white text-xs font-semibold cursor-pointer"
            >
              Retry Connection
            </button>
            <button
              type="button"
              onClick={() => (props.handleLeave ? props.handleLeave() : window.location.reload())}
              className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-white text-xs font-semibold cursor-pointer"
            >
              Return to Dashboard
            </button>
          </div>
        </div>
      </div>
    )
  }

  if (!client || !meetingIdentifier || !call) {
    return (
      <div className="fixed inset-0 z-50 bg-[#04050b] flex flex-col items-center justify-center p-6 text-center select-none">
        <div className="w-8 h-8 rounded-full border-2 border-white/10 border-t-purple-500 animate-spin mb-3" />
        <span className="text-xs font-semibold text-gray-300">Connecting to Stream Video...</span>
      </div>
    )
  }

  return (
    <StreamCall call={call}>
      <StreamVideoInner {...props} call={call} />
    </StreamCall>
  )
}
