/**
 * Meetly AI — Provider Selection Utilities
 * GetStream.io Video SDK is the sole supported meeting provider.
 * Cloudflare RealtimeKit and LiveKit have been removed.
 */

/**
 * Resolves the effective media provider ('stream').
 */
export function resolveEffectiveProvider() {
  return 'stream'
}

/**
 * Determines mounting decision for the meeting provider.
 * Stream Video SDK is the sole active provider.
 */
export function shouldMountProvider({ hasMeetingData = true } = {}) {
  const mountStream = Boolean(hasMeetingData)
  return {
    mountStream,
    hasUsableCredentials: mountStream,
    selectedProvider: mountStream ? 'stream' : null
  }
}

/**
 * Verifies that all required shared meeting adapter props are present.
 */
export function validateSharedAdapterProps(props) {
  const required = [
    'meetingData',
    'setMeetingData',
    'isHost',
    'handleLeave',
    'handleEndMeeting',
    'handleDeleteMeeting',
    'handleRename',
    'handleCopyCode',
    'handleCopyLink',
    'lockMeeting',
    'activateMeeting',
    'showToast',
    'user',
    'attendanceConsent',
    'endMeeting',
    'expireMeeting',
    'socket',
    'socketReady',
    'chatMessages',
    'setChatMessages',
    'ephemeralChatMessages',
    'setEphemeralChatMessages',
    'ephemeralChatPolicy',
    'setEphemeralChatPolicy',
    'activeChatConvTab',
    'setActiveChatConvTab',
    'selectedChatRecipient',
    'setSelectedChatRecipient',
    'typingUsers',
    'setTypingUsers',
    'handleLeaveWithAttendanceRef',
    'waitingRequests',
    'fetchWaitingRequests',
    'isIntentionalLeaveRef',
    'dbParticipants'
  ]

  const missing = required.filter((key) => !(key in props))
  return {
    isValid: missing.length === 0,
    missing
  }
}
