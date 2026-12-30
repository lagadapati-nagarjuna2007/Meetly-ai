import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react'
import {
  StreamCall,
  OwnCapability,
  useCallStateHooks,
  useStreamVideoClient
} from '@stream-io/video-react-sdk'
import { AlertTriangle } from 'lucide-react'
import MeetingRoomView from './MeetingRoomView'
import { requestStreamCallSession } from '../../services/streamClient'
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
  requestStreamPermissions,
  approveStreamPermissionRequest,
  revokeStreamPermissions,
  createPermissionRequestStore
} from './streamPermissionUtils'
import StreamPermissionControls from './StreamPermissionControls'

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
  const [pendingSelfRequests, setPendingSelfRequests] = useState([])
  const [deniedPermissions, setDeniedPermissions] = useState([])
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
  const canSendAudio = checkOwnCapability(OwnCapability?.SEND_AUDIO || 'send-audio')
  const canSendVideo = checkOwnCapability(OwnCapability?.SEND_VIDEO || 'send-video')
  const canScreenShare = checkOwnCapability(OwnCapability?.SCREENSHARE || 'screenshare')

  // Automatically clear pending/denied flags once Stream actually grants the capability
  useEffect(() => {
    const grantedMap = {
      [STREAM_PERMISSIONS.SEND_AUDIO]: canSendAudio,
      [STREAM_PERMISSIONS.SEND_VIDEO]: canSendVideo,
      [STREAM_PERMISSIONS.SCREENSHARE]: canScreenShare
    }

    setPendingSelfRequests((prev) => prev.filter((p) => !grantedMap[p]))
    setDeniedPermissions((prev) => prev.filter((p) => !grantedMap[p]))
  }, [canSendAudio, canSendVideo, canScreenShare])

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

  // Subscribe to Stream permission requests and permission updates (cleanup on unmount)
  useEffect(() => {
    if (!call || typeof call.on !== 'function') return undefined

    const handlePermissionRequest = (event) => {
      const store = permissionStoreRef.current
      if (!store) return
      const added = store.add(event)
      if (!added) return
      if (isMountedRef.current) {
        setPendingPermissionRequests(store.list())
      }
      if (canModerate && event?.user?.name) {
        const labels = added.permissions.join(', ')
        showToast?.(`${event.user.name} requested permission: ${labels}`, 'info')
      }
    }

    const handlePermissionsUpdated = (event) => {
      const targetUserId = event?.user?.id || event?.userId
      const isMe = targetUserId && user?.id && String(targetUserId) === String(user.id)
      if (!isMe) return

      const revoked = Array.isArray(event?.revoked_permissions) ? event.revoked_permissions : []
      if (revoked.length > 0 && isMountedRef.current) {
        setDeniedPermissions((prev) => Array.from(new Set([...prev, ...revoked])))
        if (revoked.includes(STREAM_PERMISSIONS.SEND_AUDIO)) {
          setMicActive(false)
          call.microphone?.disable?.().catch(() => {})
        }
        if (revoked.includes(STREAM_PERMISSIONS.SEND_VIDEO)) {
          setCamActive(false)
          meetingCamActiveRef.current = false
          call.camera?.disable?.().catch(() => {})
          releasePhysicalCameraIfUnneeded()
        }
        if (revoked.includes(STREAM_PERMISSIONS.SCREENSHARE)) {
          setSharingActive(false)
          call.screenShare?.disable?.().catch(() => {})
        }
      }
    }

    const unsubscribeReq = call.on('call.permission_request', handlePermissionRequest)
    const unsubscribeUpd = call.on('call.permissions_updated', handlePermissionsUpdated)

    return () => {
      if (typeof unsubscribeReq === 'function') {
        unsubscribeReq()
      } else if (typeof call.off === 'function') {
        call.off('call.permission_request', handlePermissionRequest)
      }
      if (typeof unsubscribeUpd === 'function') {
        unsubscribeUpd()
      } else if (typeof call.off === 'function') {
        call.off('call.permissions_updated', handlePermissionsUpdated)
      }
      permissionStoreRef.current?.clear()
      if (isMountedRef.current) {
        setPendingPermissionRequests([])
        setApprovedParticipants([])
        setPendingSelfRequests([])
        setDeniedPermissions([])
      }
    }
  }, [call, canModerate, showToast, user?.id, releasePhysicalCameraIfUnneeded])

  // Attendee granular permission request (deduplicates already-pending requests)
  const handleRequestPermission = useCallback(
    async (permission) => {
      if (!call || !permission) return
      if (pendingSelfRequests.includes(permission)) return
      try {
        await requestStreamPermissions({ call, permissions: [permission] })
        if (isMountedRef.current) {
          setDeniedPermissions((prev) => prev.filter((p) => p !== permission))
          setPendingSelfRequests((prev) => (prev.includes(permission) ? prev : [...prev, permission]))
        }
        showToast?.(`Requested ${permission} permission.`, 'info')
      } catch (err) {
        showToast?.(err?.message || 'Failed to request permission.', 'error')
      }
    },
    [call, pendingSelfRequests, showToast]
  )

  const handleCancelPermissionRequest = useCallback(
    (permission) => {
      setPendingSelfRequests((prev) => (permission ? prev.filter((p) => p !== permission) : []))
      showToast?.('Permission request cleared.', 'info')
    },
    [showToast]
  )

  // Host approves ONLY the permissions actually requested
  const handleApprovePermission = useCallback(
    async (targetUserId, requestedPermissions) => {
      if (!call || !canModerate) return
      try {
        const result = await approveStreamPermissionRequest({
          call,
          userId: targetUserId,
          permissions: requestedPermissions
        })
        const entry = permissionStoreRef.current?.get(targetUserId)
        permissionStoreRef.current?.remove(targetUserId)
        if (isMountedRef.current) {
          setPendingPermissionRequests(permissionStoreRef.current.list())
          setApprovedParticipants((prev) => {
            const existing = prev.find((p) => p.userId === targetUserId)
            if (existing) {
              const merged = Array.from(new Set([...existing.permissions, ...result.permissions]))
              return prev.map((p) => (p.userId === targetUserId ? { ...p, permissions: merged } : p))
            }
            return [
              ...prev,
              {
                userId: targetUserId,
                name: entry?.user?.name || targetUserId,
                permissions: result.permissions
              }
            ]
          })
        }
        showToast?.('Permission request approved.', 'success')
      } catch (err) {
        showToast?.(err?.message || 'Failed to approve permission request.', 'error')
      }
    },
    [call, canModerate, showToast]
  )

  const handleRejectPermission = useCallback(
    (targetUserId) => {
      if (!canModerate) return
      permissionStoreRef.current?.remove(targetUserId)
      if (isMountedRef.current) {
        setPendingPermissionRequests(permissionStoreRef.current.list())
      }
      showToast?.('Permission request rejected.', 'info')
    },
    [canModerate, showToast]
  )

  const handleRevokePermission = useCallback(
    async (targetUserId, permissionsToRevoke) => {
      if (!call || !canModerate) return
      try {
        const result = await revokeStreamPermissions({
          call,
          userId: targetUserId,
          permissions: permissionsToRevoke
        })
        if (isMountedRef.current) {
          setApprovedParticipants((prev) =>
            prev
              .map((p) =>
                p.userId === targetUserId
                  ? { ...p, permissions: p.permissions.filter((perm) => !result.permissions.includes(perm)) }
                  : p
              )
              .filter((p) => p.permissions.length > 0)
          )
        }
        showToast?.('Participant permission revoked.', 'info')
      } catch (err) {
        showToast?.(err?.message || 'Failed to revoke permission.', 'error')
      }
    },
    [call, canModerate, showToast]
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

  // Camera ON/OFF via Stream Virtual Device, gated on SEND_VIDEO capability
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
        const canSendVideo = hasStreamCapability(call, OwnCapability?.SEND_VIDEO || 'send-video')
        if (!canSendVideo) {
          const msg = 'You do not have permission to turn on your camera in this meeting.'
          if (isMountedRef.current) setCamError(msg)
          showToast?.(msg, 'error')
          return
        }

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

  // Screen Share ON/OFF
  const handleToggleShare = useCallback(async () => {
    if (!call?.screenShare || shareActionInFlightRef.current) return
    shareActionInFlightRef.current = true
    try {
      const nextState = !sharingActive
      if (nextState) {
        await call.screenShare.enable()
        if (isMountedRef.current) setSharingActive(true)
        showToast?.('Screen sharing started', 'info')
      } else {
        await call.screenShare.disable()
        if (isMountedRef.current) setSharingActive(false)
        showToast?.('Screen sharing stopped', 'info')
      }
    } catch (err) {
      console.error('[StreamVideoAdapter] Screen share toggle failed:', err)
      showToast?.('Failed to toggle screen sharing.', 'error')
    } finally {
      shareActionInFlightRef.current = false
    }
  }, [call, sharingActive, showToast])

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

  // Host end call for everyone
  const handleAdapterEndMeeting = useCallback(async () => {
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
      endForEveryone: true
    })
    virtualDeviceHandleRef.current = null

    if (typeof handleEndMeeting === 'function') {
      await handleEndMeeting()
    }
  }, [call, handleEndMeeting, isIntentionalLeaveRef, releasePhysicalCameraIfUnneeded])

  return (
    <>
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
      />
      <div className="fixed bottom-24 right-4 z-40 pointer-events-auto">
        <StreamPermissionControls
          canModerate={canModerate}
          canSendAudio={canSendAudio}
          canSendVideo={canSendVideo}
          canScreenShare={canScreenShare}
          pendingSelfRequests={pendingSelfRequests}
          deniedPermissions={deniedPermissions}
          pendingHostRequests={pendingPermissionRequests}
          approvedParticipants={approvedParticipants}
          onRequestPermission={handleRequestPermission}
          onCancelSelfRequest={handleCancelPermissionRequest}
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
