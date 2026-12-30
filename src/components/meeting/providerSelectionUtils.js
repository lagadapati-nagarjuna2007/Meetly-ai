/**
 * Meetly AI — Provider Selection Utilities
 * Pure decision and validation functions for controlled migration between
 * Cloudflare RealtimeKit (default) and GetStream.io Video SDK (opt-in).
 */

/**
 * Resolves the effective media provider ('stream' | 'cloudflare' | null).
 *
 * Rules:
 * 1. Stream is selected ONLY when explicitly opted in (`activeProvider === 'stream'`
 *    or `streamEnabled === true`) AND Stream is not explicitly unavailable.
 * 2. Otherwise Cloudflare RealtimeKit remains the default fallback when `cloudflareToken` exists.
 * 3. Returns null when neither provider has usable credentials.
 */
export function resolveEffectiveProvider({
  activeProvider = null,
  cloudflareToken = null,
  streamEnabled = false,
  streamConfigured = true
} = {}) {
  const wantsStream = activeProvider === 'stream' || streamEnabled === true
  if (wantsStream && streamConfigured !== false) {
    return 'stream'
  }

  const hasCfToken = Boolean(typeof cloudflareToken === 'string' && cloudflareToken.trim())
  if (hasCfToken) {
    return 'cloudflare'
  }

  return null
}

/**
 * Determines mounting decision for the meeting provider.
 * Ensures at most ONE provider ever mounts for a given meeting.
 * LiveKit remains permanently disabled.
 */
export function shouldMountProvider({
  effectiveProvider,
  cloudflareToken,
  streamEnabled = false,
  streamConfigured = true
} = {}) {
  const wantsStream = effectiveProvider === 'stream' || streamEnabled === true
  const mountStream = wantsStream && streamConfigured !== false

  const hasCfToken = Boolean(typeof cloudflareToken === 'string' && cloudflareToken.trim())
  const mountCloudflare = !mountStream && (effectiveProvider === 'cloudflare' || !effectiveProvider) && hasCfToken

  return {
    mountCloudflare,
    mountStream,
    mountLiveKit: false,
    hasUsableCredentials: mountStream || mountCloudflare,
    selectedProvider: mountStream ? 'stream' : (mountCloudflare ? 'cloudflare' : null)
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
