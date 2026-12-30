import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react'
import {
  StreamCall,
  OwnCapability,
  useCallStateHooks,
  useStreamVideoClient
} from '@stream-io/video-react-sdk'
import { AlertTriangle } from 'lucide-react'
import MeetingRoomView from './MeetingRoomView'
import { getCameraErrorMessage } from './realtimeKitAdapterUtils'
import {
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
} from './streamVideoAdapterUtils'
import {
  STREAM_PERMISSIONS,
  requestStreamPermissions,
  approveStreamPermissionRequest,
  revokeStreamPermissions,
  createPermissionRequestStore
} from './streamPermissionUtils'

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
  const { useCallCallingState, useLocalParticipant, useRemoteParticipants } = useCallStateHooks()
  const callingState = useCallCallingState()
  const rawLocalParticipant = useLocalParticipant()
  const rawRemoteParticipants = useRemoteParticipants()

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
  const [pendingSelfRequest, setPendingSelfRequest] = useState(null)
  const permissionStoreRef = useRef(null)
  if (!permissionStoreRef.current) {
    permissionStoreRef.current = createPermissionRequestStore()
  }

  // Host role calculations (matches RealtimeKitAdapter)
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

  // Subscribe to Stream permission requests (hosts approve/reject/revoke granularly)
  useEffect(() => {
    if (!call || typeof call.on !== 'function') return undefined

    const handlePermissionRequest = (event) => {
      const store = permissionStoreRef.current
      if (!store) return
      store.add(event)
      if (isMountedRef.current) {
        setPendingPermissionRequests(store.list())
      }
      if (isHost && event?.user?.name) {
        const labels = (event.permissions || []).join(', ')
        showToast?.(`${event.user.name} requested permission: ${labels}`, 'info')
      }
    }

    const unsubscribe = call.on('call.permission_request', handlePermissionRequest)

    return () => {
      if (typeof unsubscribe === 'function') {
        unsubscribe()
      } else if (typeof call.off === 'function') {
        call.off('call.permission_request', handlePermissionRequest)
      }
      permissionStoreRef.current?.clear()
    }
  }, [call, isHost, showToast])

  // Attendee request-to-speak (mic only — never auto-requests camera or screen share)
  const handleRequestSpeak = useCallback(async () => {
    if (!call) return
    try {
      await requestStreamPermissions({ call, permissions: [STREAM_PERMISSIONS.SEND_AUDIO] })
      if (isMountedRef.current) setPendingSelfRequest([STREAM_PERMISSIONS.SEND_AUDIO])
      showToast?.('Requested permission to speak.', 'info')
    } catch (err) {
      showToast?.(err?.message || 'Failed to request microphone permission.', 'error')
    }
  }, [call, showToast])

  // Attendee separate video permission request
  const handleRequestVideo = useCallback(async () => {
    if (!call) return
    try {
      await requestStreamPermissions({ call, permissions: [STREAM_PERMISSIONS.SEND_VIDEO] })
      if (isMountedRef.current) setPendingSelfRequest([STREAM_PERMISSIONS.SEND_VIDEO])
      showToast?.('Requested permission to turn on camera.', 'info')
    } catch (err) {
      showToast?.(err?.message || 'Failed to request camera permission.', 'error')
    }
  }, [call, showToast])

  const handleCancelPermissionRequest = useCallback(() => {
    setPendingSelfRequest(null)
    showToast?.('Permission request cleared.', 'info')
  }, [showToast])

  // Host approves ONLY the permissions actually requested
  const handleApprovePermission = useCallback(async (targetUserId, requestedPermissions) => {
    if (!call || !isHost) return
    try {
      await approveStreamPermissionRequest({
        call,
        userId: targetUserId,
        permissions: requestedPermissions
      })
      permissionStoreRef.current?.remove(targetUserId)
      if (isMountedRef.current) {
        setPendingPermissionRequests(permissionStoreRef.current.list())
      }
      showToast?.('Permission request approved.', 'success')
    } catch (err) {
      showToast?.(err?.message || 'Failed to approve permission request.', 'error')
    }
  }, [call, isHost, showToast])

  const handleRejectPermission = useCallback((targetUserId) => {
    if (!isHost) return
    permissionStoreRef.current?.remove(targetUserId)
    if (isMountedRef.current) {
      setPendingPermissionRequests(permissionStoreRef.current.list())
    }
    showToast?.('Permission request rejected.', 'info')
  }, [isHost, showToast])

  const handleRevokePermission = useCallback(async (targetUserId, permissionsToRevoke) => {
    if (!call || !isHost) return
    try {
      await revokeStreamPermissions({
        call,
        userId: targetUserId,
        permissions: permissionsToRevoke
      })
      showToast?.('Participant permission revoked.', 'info')
    } catch (err) {
      showToast?.(err?.message || 'Failed to revoke permission.', 'error')
    }
  }, [call, isHost, showToast])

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
  )
}

/**
 * StreamVideoAdapter
 *
 * Opt-in provider adapter for GetStream.io Video SDK.
 * Preserves the exact MeetingRoomView prop contract so Cloudflare RealtimeKit
 * and Stream Video can coexist during the controlled migration.
 */
export default function StreamVideoAdapter(props) {
  const hookClient = useStreamVideoClient()
  const client = props.client || hookClient
  const callId = resolveStreamCallId(props.meetingData)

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

    if (!client || !callId) {
      return undefined
    }

    let cancelled = false
    setJoinError(null)

    if (unmountTimerRef.current) {
      clearTimeout(unmountTimerRef.current)
      unmountTimerRef.current = null
    }

    joinStreamCallSession({
      client,
      callId,
      isHost: Boolean(props.isHost),
      callType: props.callType || STREAM_CALL_TYPE
    })
      .then((joinedCall) => {
        if (cancelled) {
          joinedCall.leave?.().catch(() => {})
          return
        }
        callRef.current = joinedCall
        setCall(joinedCall)
      })
      .catch((err) => {
        if (!cancelled) {
          console.error('[StreamVideoAdapter] Failed to join Stream call:', err?.message)
          setJoinError(err)
        }
      })

    return () => {
      cancelled = true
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
  }, [client, callId, props.isHost, props.call, props.callType, props.isIntentionalLeaveRef, retryCount])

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

  if (!client || !callId || !call) {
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
