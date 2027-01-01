/**
 * GetStream.io Video SDK Backend Configuration & Service
 *
 * Provides server-side Stream client initialization, environment validation,
 * user upsert, call-type/role configuration, meeting-scoped authorization,
 * host-transfer permission sync, moderation helpers, and secure token generation
 * using `@stream-io/node-sdk`.
 *
 * Official GetStream Video API Documentation:
 * https://getstream.io/video/docs/api/
 * https://getstream.io/video/docs/api/call-types/permissions/
 */

import dotenv from 'dotenv'
import path from 'path'
import { fileURLToPath } from 'url'
import { StreamClient } from '@stream-io/node-sdk'

// Ensure local .env is loaded if this module is imported independently
const __dirname = path.dirname(fileURLToPath(import.meta.url))
dotenv.config({ path: path.resolve(__dirname, '../../.env') })

const DEFAULT_TOKEN_VALIDITY_SECONDS = 60 * 60 // 1 hour

export const STREAM_CALL_TYPE = 'meetly_meeting'

export const STREAM_HOST_MODERATION_CAPABILITIES = [
  'update-call-permissions',
  'mute-users',
  'kick-user',
  'end-call',
  'block-user'
]

export const STREAM_HOST_CAPABILITIES = [
  'join-call',
  'read-call',
  'send-audio',
  'send-video',
  'screenshare',
  ...STREAM_HOST_MODERATION_CAPABILITIES
]

export const STREAM_ATTENDEE_BASE_CAPABILITIES = [
  'join-call',
  'read-call',
  'send-audio',
  'send-video'
]

export const STREAM_ATTENDEE_REQUESTABLE_CAPABILITIES = [
  'screenshare'
]

// Cached default client keyed by apiKey + secret (never logs secrets)
let cachedClient = null
let cachedApiKey = null
let cachedApiSecret = null

/**
 * Returns the declarative Stream call-type definition for `meetly_meeting`.
 * Hosts receive full publish + moderation capabilities.
 * Attendees join with independent microphone (`send-audio`) and camera (`send-video`)
 * access; ONLY screen sharing (`screenshare`) requires host approval.
 */
export const getMeetlyCallTypeConfig = () => ({
  name: STREAM_CALL_TYPE,
  grants: {
    host: [...STREAM_HOST_CAPABILITIES],
    admin: [...STREAM_HOST_CAPABILITIES],
    // Member-only access policy: only explicitly added call members may join.
    call_member: [...STREAM_ATTENDEE_BASE_CAPABILITIES],
    // Ordinary users, guests, and anonymous users cannot bypass waiting-room admission.
    user: [],
    guest: [],
    anonymous: []
  },
  settings: {
    audio: {
      mic_default_on: false,
      default_device: 'speaker',
      access_request_enabled: false
    },
    video: {
      camera_default_on: false,
      enabled: true,
      access_request_enabled: false,
      target_resolution: {
        width: 1280,
        height: 720
      }
    },
    screensharing: {
      enabled: true,
      // Custom backend approval workflow (/api/meetings/security/screen-share/*)
      // is the sole approval mechanism; disable built-in Stream access requests.
      access_request_enabled: false
    }
  }
})

/**
 * Validates and retrieves required GetStream.io Video credentials.
 * Never includes credential values in error messages.
 */
export const getStreamConfig = (overrides = {}) => {
  const apiKey =
    overrides.apiKey !== undefined
      ? String(overrides.apiKey || '').trim()
      : String(process.env.STREAM_API_KEY || '').trim()

  const apiSecret =
    overrides.apiSecret !== undefined
      ? String(overrides.apiSecret || '').trim()
      : String(process.env.STREAM_API_SECRET || '').trim()

  const missing = []
  if (!apiKey) missing.push('STREAM_API_KEY')
  if (!apiSecret) missing.push('STREAM_API_SECRET')

  if (missing.length > 0) {
    const err = new Error(
      `Stream Video configuration error: Missing required environment variable(s): ${missing.join(', ')}.`
    )
    err.code = 'STREAM_CONFIG_MISSING'
    err.status = 503
    throw err
  }

  return { apiKey, apiSecret }
}

/**
 * Safe check to verify whether required Stream Video credentials are configured.
 */
export const isStreamConfigured = (overrides = {}) => {
  try {
    getStreamConfig(overrides)
    return true
  } catch {
    return false
  }
}

/**
 * Clears the cached StreamClient instance (intended for unit tests).
 */
export const resetStreamClientCache = () => {
  cachedClient = null
  cachedApiKey = null
  cachedApiSecret = null
}

/**
 * Returns a configured StreamClient instance.
 */
export const getStreamClient = (options = {}) => {
  const { configOverrides = {}, clientFactory = null } = options
  const { apiKey, apiSecret } = getStreamConfig(configOverrides)

  if (typeof clientFactory === 'function') {
    return clientFactory(apiKey, apiSecret)
  }

  const hasOverrides =
    configOverrides.apiKey !== undefined || configOverrides.apiSecret !== undefined

  if (hasOverrides) {
    return new StreamClient(apiKey, apiSecret, { timeout: 10000 })
  }

  if (!cachedClient || cachedApiKey !== apiKey || cachedApiSecret !== apiSecret) {
    cachedClient = new StreamClient(apiKey, apiSecret, { timeout: 10000 })
    cachedApiKey = apiKey
    cachedApiSecret = apiSecret
  }

  return cachedClient
}

/**
 * Validates that a Stream user ID is a non-empty string.
 */
export const normalizeStreamUserId = (userId) => {
  if (typeof userId !== 'string' || !userId.trim()) {
    const err = new Error('Stream Video error: A valid non-empty user ID is required.')
    err.code = 'INVALID_USER_ID'
    err.status = 400
    throw err
  }
  return userId.trim()
}

/**
 * Derives a stable, Stream-safe call ID from a Meetly meeting record.
 * Matches frontend `resolveStreamCallId` priority: room_name -> meeting_code -> meeting_id.
 */
export const deriveStreamCallId = (meeting) => {
  if (!meeting || typeof meeting !== 'object') return null
  const candidate = meeting.room_name || meeting.meeting_code || meeting.meeting_id || null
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
 * Registers or updates a user in GetStream.io using `client.upsertUsers`.
 */
export const upsertStreamUser = async (user, options = {}) => {
  const id = normalizeStreamUserId(user?.id)

  const userPayload = { id }
  if (typeof user?.name === 'string' && user.name.trim()) {
    userPayload.name = user.name.trim()
  }
  if (typeof user?.image === 'string' && user.image.trim()) {
    userPayload.image = user.image.trim()
  }
  if (typeof user?.role === 'string' && user.role.trim()) {
    userPayload.role = user.role.trim()
  }
  if (user?.custom && typeof user.custom === 'object' && !Array.isArray(user.custom)) {
    userPayload.custom = user.custom
  }

  const client = options.client || getStreamClient(options)

  try {
    return await client.upsertUsers([userPayload])
  } catch (err) {
    const wrapped = new Error(`Stream Video error: Failed to upsert user (${err?.message || 'Unknown error'}).`)
    wrapped.code = err?.code || 'STREAM_UPSERT_ERROR'
    wrapped.status = err?.status || 502
    throw wrapped
  }
}

/**
 * Ensures the `meetly_meeting` call type exists in Stream.
 */
export const ensureMeetlyCallType = async (options = {}) => {
  const client = options.client || getStreamClient(options)
  const config = getMeetlyCallTypeConfig()

  try {
    await client.video.getCallType({ name: STREAM_CALL_TYPE })
    return { created: false, name: STREAM_CALL_TYPE }
  } catch {
    await client.video.createCallType(config)
    return { created: true, name: STREAM_CALL_TYPE }
  }
}

/**
 * Generates a short-lived Stream user authentication token.
 * Never logs the token or API secret.
 */
export const generateStreamUserToken = (userId, options = {}) => {
  const normalizedUserId = normalizeStreamUserId(userId)
  const { validityInSeconds = DEFAULT_TOKEN_VALIDITY_SECONDS } = options

  if (
    typeof validityInSeconds !== 'number' ||
    !Number.isFinite(validityInSeconds) ||
    validityInSeconds <= 0
  ) {
    const err = new Error('Stream Video error: validityInSeconds must be a positive number.')
    err.code = 'INVALID_TOKEN_VALIDITY'
    err.status = 400
    throw err
  }

  const client = options.client || getStreamClient(options)

  try {
    const now = Math.floor(Date.now() / 1000)
    const iat = now - 60
    const exp = now + Math.floor(validityInSeconds)
    return client.generateUserToken({
      user_id: normalizedUserId,
      iat,
      exp
    })
  } catch (err) {
    const wrapped = new Error('Stream Video error: Failed to generate user token.')
    wrapped.code = err?.code || 'STREAM_TOKEN_ERROR'
    wrapped.status = 500
    throw wrapped
  }
}

/**
 * Generates a call-scoped Stream token bound strictly to one meeting CID.
 */
export const generateStreamCallToken = (
  userId,
  { callId, callType = STREAM_CALL_TYPE, role = 'call_member', validityInSeconds = DEFAULT_TOKEN_VALIDITY_SECONDS, ...options } = {}
) => {
  const normalizedUserId = normalizeStreamUserId(userId)
  if (typeof callId !== 'string' || !callId.trim()) {
    const err = new Error('Stream Video error: A valid callId is required.')
    err.code = 'INVALID_CALL_ID'
    err.status = 400
    throw err
  }

  const cid = `${callType}:${callId.trim()}`
  const client = options.client || getStreamClient(options)

  try {
    return client.generateCallToken({
      user_id: normalizedUserId,
      role,
      call_cids: [cid],
      validity_in_seconds: Math.floor(validityInSeconds)
    })
  } catch (err) {
    const wrapped = new Error('Stream Video error: Failed to generate call token.')
    wrapped.code = err?.code || 'STREAM_TOKEN_ERROR'
    wrapped.status = 500
    throw wrapped
  }
}

const isUuid = (val) =>
  typeof val === 'string' &&
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(val.trim())

/**
 * Backend-authoritative meeting authorization for Stream Video sessions.
 *
 * Verifies:
 * - Meeting exists, is not deleted/ended, and is not locked.
 * - Host roles strictly from Supabase (`host_id`, `assigned_host_id`, `active_host_id`).
 * - Removed/banned status and waiting-room admission for ordinary attendees.
 * - Never trusts client-supplied `isHost` or `role` values.
 */
export const authorizeStreamCallSession = async ({
  userId,
  meetingIdOrCode,
  supabaseClient,
  deviceFingerprint = null
}) => {
  const normalizedUserId = normalizeStreamUserId(userId)
  const cleanId = typeof meetingIdOrCode === 'string' ? meetingIdOrCode.trim() : ''

  if (!cleanId) {
    return {
      authorized: false,
      status: 400,
      code: 'MEETING_ID_REQUIRED',
      message: 'Meeting identifier is required.'
    }
  }

  const query = isUuid(cleanId)
    ? supabaseClient.from('meetings').select('*').eq('meeting_id', cleanId)
    : supabaseClient.from('meetings').select('*').eq('meeting_code', cleanId.toUpperCase())

  const { data: meeting, error: meetingErr } = await query.maybeSingle()

  if (meetingErr) {
    return {
      authorized: false,
      status: 500,
      code: 'DB_ERROR',
      message: 'Failed to verify meeting record.'
    }
  }

  if (!meeting) {
    return {
      authorized: false,
      status: 404,
      code: 'MEETING_NOT_FOUND',
      message: 'Meeting not found.'
    }
  }

  if (meeting.is_deleted || meeting.meeting_status === 'Ended') {
    return {
      authorized: false,
      status: 410,
      code: 'MEETING_ENDED',
      message: 'This meeting has ended.'
    }
  }

  const uidLower = normalizedUserId.toLowerCase()
  const originalHostLower = String(meeting.host_id || '').trim().toLowerCase()
  const assignedHostLower = String(meeting.assigned_host_id || '').trim().toLowerCase()
  const activeHostLower = meeting.active_host_id
    ? String(meeting.active_host_id).trim().toLowerCase()
    : originalHostLower

  const isOriginalHost = Boolean(originalHostLower) && uidLower === originalHostLower
  const isAssignedHost = Boolean(assignedHostLower) && uidLower === assignedHostLower
  const isActiveHost = Boolean(activeHostLower) && uidLower === activeHostLower

  if (meeting.meeting_status === 'Locked' && !isActiveHost) {
    return {
      authorized: false,
      status: 403,
      code: 'MEETING_LOCKED',
      message: 'This meeting is locked by the host.'
    }
  }

  // Enforce device bans for non-host users
  if (!isActiveHost && deviceFingerprint && meeting.meeting_code) {
    const { data: banRow } = await supabaseClient
      .from('meeting_device_bans')
      .select('id')
      .eq('meeting_code', meeting.meeting_code)
      .eq('device_fingerprint', deviceFingerprint)
      .maybeSingle()

    if (banRow) {
      return {
        authorized: false,
        status: 403,
        code: 'DEVICE_BANNED',
        message: 'This device has been blocked by the meeting host.'
      }
    }
  }

  if (!isActiveHost) {
    const { data: participant } = await supabaseClient
      .from('participants')
      .select('participant_id, participant_status, device_fingerprint')
      .eq('meeting_id', meeting.meeting_id)
      .eq('user_id', normalizedUserId)
      .maybeSingle()

    if (participant?.participant_status === 'removed') {
      return {
        authorized: false,
        status: 403,
        code: 'PARTICIPANT_REMOVED',
        message: 'You have been removed from this meeting.'
      }
    }

    const admittedStatuses = ['joined', 'active', 'disconnected']
    if (!participant || !admittedStatuses.includes(participant.participant_status)) {
      return {
        authorized: false,
        status: 403,
        code: 'MEETING_ADMISSION_REQUIRED',
        message: 'Waiting-room admission is required before joining this meeting.'
      }
    }
  }

  const callId = deriveStreamCallId(meeting)
  if (!callId) {
    return {
      authorized: false,
      status: 500,
      code: 'INVALID_CALL_ID',
      message: 'Unable to derive a stable Stream call ID for this meeting.'
    }
  }

  return {
    authorized: true,
    meeting,
    callId,
    callType: STREAM_CALL_TYPE,
    role: isActiveHost ? 'host' : 'call_member',
    canCreateCall: isActiveHost,
    isHost: isActiveHost,
    isOriginalHost,
    isAssignedHost,
    isActiveHost,
    capabilities: isActiveHost ? [...STREAM_HOST_CAPABILITIES] : [...STREAM_ATTENDEE_BASE_CAPABILITIES]
  }
}

/**
 * Adds or updates a member on a Stream call (server-managed call membership).
 * Ensures the Stream user record exists via `upsertUsers` before enrolling.
 */
export const addStreamCallMember = async ({
  callId,
  userId,
  role = 'call_member',
  callType = STREAM_CALL_TYPE,
  name = null,
  image = null,
  options = {}
}) => {
  const normalizedUserId = normalizeStreamUserId(userId)
  if (!callId || typeof callId !== 'string' || !callId.trim()) {
    return { synced: false, reason: 'MISSING_CALL_ID' }
  }
  const client = options.client || getStreamClient(options)

  // Stream requires the user record to exist before updateCallMembers can succeed
  const userPayload = { id: normalizedUserId }
  if (typeof name === 'string' && name.trim()) {
    userPayload.name = name.trim()
  }
  if (typeof image === 'string' && image.trim()) {
    userPayload.image = image.trim()
  }
  await upsertStreamUser(userPayload, { client })

  const call = client.video.call(callType, callId.trim())
  await call.updateCallMembers({
    update_members: [{ user_id: normalizedUserId, role }]
  })
  return { synced: true, callId: callId.trim(), userId: normalizedUserId, role }
}

/**
 * Removes a user's Stream call membership so they can no longer rejoin.
 */
export const removeStreamCallMember = async ({
  callId,
  userId,
  callType = STREAM_CALL_TYPE,
  options = {}
}) => {
  const normalizedUserId = normalizeStreamUserId(userId)
  if (!callId || typeof callId !== 'string' || !callId.trim()) {
    return { synced: false, reason: 'MISSING_CALL_ID' }
  }
  const client = options.client || getStreamClient(options)
  const call = client.video.call(callType, callId.trim())
  await call.updateCallMembers({
    remove_members: [normalizedUserId]
  })
  return { synced: true, callId: callId.trim(), userId: normalizedUserId }
}

/**
 * Synchronizes Stream call permissions and membership roles during host transfer
 * so there are never two simultaneous active hosts holding moderation authority.
 */
export const transferStreamHostPermissions = async ({
  callId,
  previousHostId,
  newHostId,
  callType = STREAM_CALL_TYPE,
  options = {}
}) => {
  if (!callId || !newHostId) {
    return { synced: false, reason: 'MISSING_PARAMS' }
  }

  const client = options.client || getStreamClient(options)
  const call = client.video.call(callType, callId)

  if (typeof call.updateCallMembers === 'function') {
    const updateMembers = [{ user_id: newHostId, role: 'host' }]
    if (previousHostId && String(previousHostId).toLowerCase() !== String(newHostId).toLowerCase()) {
      updateMembers.push({ user_id: previousHostId, role: 'call_member' })
    }
    await call.updateCallMembers({ update_members: updateMembers })
  }

  await call.updateUserPermissions({
    user_id: newHostId,
    grant_permissions: [...STREAM_HOST_CAPABILITIES]
  })

  if (previousHostId && String(previousHostId).toLowerCase() !== String(newHostId).toLowerCase()) {
    await call.updateUserPermissions({
      user_id: previousHostId,
      revoke_permissions: [...STREAM_HOST_MODERATION_CAPABILITIES]
    })
  }

  return {
    synced: true,
    callId,
    newHostId,
    previousHostId: previousHostId || null
  }
}

/**
 * Executes server-side Stream moderation actions aligned with Meetly's security controls.
 * For 'kick' and 'block', also removes server-managed call membership so removed/banned
 * users cannot rejoin using an existing user token.
 * For 'mute-all', mutes non-host participants AND revokes `send-audio` so they cannot
 * bypass the lock by calling Stream APIs directly.
 * For 'unlock-all', restores `send-audio` without modifying camera or screen-share permissions.
 */
export const moderateStreamParticipant = async ({
  callId,
  action,
  targetUserId = null,
  targetUserIds = [],
  callType = STREAM_CALL_TYPE,
  options = {}
}) => {
  if (!callId) {
    return { synced: false, reason: 'MISSING_CALL_ID' }
  }

  const client = options.client || getStreamClient(options)
  const call = client.video.call(callType, callId)
  const normalizedTargetIds = Array.isArray(targetUserIds)
    ? Array.from(new Set(targetUserIds.map((id) => String(id || '').trim()).filter(Boolean)))
    : []

  switch (action) {
    case 'kick':
      if (!targetUserId) return { synced: false, reason: 'MISSING_TARGET_USER' }
      if (typeof call.updateCallMembers === 'function') {
        await call.updateCallMembers({ remove_members: [targetUserId] })
      }
      await call.kickUser({ user_id: targetUserId })
      return { synced: true, action }
    case 'block':
      if (!targetUserId) return { synced: false, reason: 'MISSING_TARGET_USER' }
      if (typeof call.updateCallMembers === 'function') {
        await call.updateCallMembers({ remove_members: [targetUserId] })
      }
      await call.blockUser({ user_id: targetUserId })
      return { synced: true, action }
    case 'mute':
      if (!targetUserId) return { synced: false, reason: 'MISSING_TARGET_USER' }
      await call.muteUsers({ user_ids: [targetUserId], audio: true })
      return { synced: true, action }
    case 'mute-all':
      if (normalizedTargetIds.length > 0) {
        // Mute only non-host participants so the host retains control of their own mic
        await call.muteUsers({ user_ids: normalizedTargetIds, audio: true })
        if (typeof call.updateUserPermissions === 'function') {
          await Promise.all(
            normalizedTargetIds.map((uid) =>
              call.updateUserPermissions({
                user_id: uid,
                revoke_permissions: ['send-audio']
              })
            )
          )
        }
      } else {
        await call.muteUsers({ mute_all_users: true, audio: true })
      }
      return { synced: true, action, lockedCount: normalizedTargetIds.length }
    case 'unlock-all':
      if (normalizedTargetIds.length > 0 && typeof call.updateUserPermissions === 'function') {
        await Promise.all(
          normalizedTargetIds.map((uid) =>
            call.updateUserPermissions({
              user_id: uid,
              grant_permissions: ['send-audio']
            })
          )
        )
      }
      return { synced: true, action, unlockedCount: normalizedTargetIds.length }
    case 'grant-screenshare':
      if (!targetUserId) return { synced: false, reason: 'MISSING_TARGET_USER' }
      await call.updateUserPermissions({
        user_id: targetUserId,
        grant_permissions: ['screenshare']
      })
      return { synced: true, action, targetUserId }
    case 'revoke-screenshare':
      if (!targetUserId) return { synced: false, reason: 'MISSING_TARGET_USER' }
      await call.updateUserPermissions({
        user_id: targetUserId,
        revoke_permissions: ['screenshare']
      })
      return { synced: true, action, targetUserId }
    case 'end':
      await call.end()
      return { synced: true, action }
    default:
      return { synced: false, reason: 'UNKNOWN_ACTION' }
  }
}
