import { supabase } from '../config/supabase.js'
import { cancelCleanup } from '../services/meetingCleanup.js'
import { authorizeHost } from '../utils/authHelper.js'
import {
  isStreamConfigured,
  deriveStreamCallId,
  addStreamCallMember,
  removeStreamCallMember,
  moderateStreamParticipant
} from '../config/streamVideo.js'

// Helper for structured audit logging
const logAudit = ({ action, meetingCode, hostId, participantId, value }) => {
  const timestamp = new Date().toISOString()
  console.log(
    `[Audit Log] Action: ${action} | Timestamp: ${timestamp} | MeetingCode: ${meetingCode || 'N/A'} | HostId: ${hostId || 'N/A'} | ParticipantId: ${participantId || 'N/A'} | Value: ${value !== undefined ? value : 'N/A'}`
  )
}

// Authoritative database client (defaults to Supabase; configurable for test isolation)
let securityDbClient = supabase

export const setSecurityDatabaseClient = (client) => {
  securityDbClient = client || supabase
}

export const resetSecurityDatabaseClient = () => {
  securityDbClient = supabase
}

export const isMuteAllEnabled = (meeting) => {
  if (!meeting || typeof meeting !== 'object') return false
  return Boolean(meeting.mute_all_enabled)
}

// Active-host-only helper aligned with authorizeHost(..., 'manage').
// Deferred assigned_host_id is NEVER exempt until active_host_id transfers.
export const isActiveMeetingHost = (meeting, userId) => {
  if (!meeting || !userId) return false
  const activeHostId = meeting.active_host_id || meeting.host_id
  if (!activeHostId) return false
  return String(userId).trim().toLowerCase() === String(activeHostId).trim().toLowerCase()
}

// Process-local coalescing map (optimization only; PostgreSQL version columns remain authoritative)
const inFlightMuteAllSync = new Map()
let muteAllWorkerTimer = null
let muteAllWorkerStopping = false

const MUTE_ALL_PARTICIPANT_PAGE_SIZE = 200
const MUTE_ALL_MEETING_PAGE_SIZE = 50
const DEFAULT_MUTE_ALL_RECONCILE_INTERVAL_MS = 30_000

// UUID validation helper
const isUuid = (val) => {
  if (!val) return false
  return /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(val)
}

const invalidateUserRoomSockets = (req, roomName, userId) => {
  try {
    const io = req.app.get('io')
    const roomUserSockets = req.app.get('roomUserSockets')
    if (!io || !roomUserSockets || !roomName || !userId) return
    const userMap = roomUserSockets.get(roomName)
    if (!userMap) return
    const userKey = String(userId).trim().toLowerCase()
    const userSockets = userMap.get(userKey)
    if (!userSockets) return
    for (const sId of Array.from(userSockets)) {
      const targetSocket = io.sockets?.sockets?.get(sId)
      if (targetSocket) {
        if (targetSocket.data) {
          targetSocket.data.verifiedMeeting = null
        }
        targetSocket.leave(roomName)
      }
      userSockets.delete(sId)
    }
    if (userSockets.size === 0) userMap.delete(userKey)
    if (userMap.size === 0) roomUserSockets.delete(roomName)
  } catch (err) {
    console.warn('[Security] Socket invalidation warning:', err.message)
  }
}

let streamModerationService = {
  isConfigured: isStreamConfigured,
  deriveCallId: deriveStreamCallId,
  addMember: addStreamCallMember,
  removeMember: removeStreamCallMember,
  moderateParticipant: moderateStreamParticipant
}

export const setStreamModerationService = (service) => {
  streamModerationService = { ...streamModerationService, ...service }
}

export const resetStreamModerationService = () => {
  streamModerationService = {
    isConfigured: isStreamConfigured,
    deriveCallId: deriveStreamCallId,
    addMember: addStreamCallMember,
    removeMember: removeStreamCallMember,
    moderateParticipant: moderateStreamParticipant
  }
}

const syncStreamModeration = async (
  meeting,
  action,
  targetUserId = null,
  targetUserIds = [],
  { maxAttempts = 2 } = {}
) => {
  if (!meeting || !streamModerationService.isConfigured()) {
    return { synced: false, skipped: true, reason: 'STREAM_NOT_CONFIGURED' }
  }
  const callId = streamModerationService.deriveCallId(meeting)
  if (!callId) {
    return { synced: false, skipped: true, reason: 'MISSING_CALL_ID' }
  }

  let lastErr = null
  const attempts = Math.max(1, Number(maxAttempts) || 1)
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const result = await streamModerationService.moderateParticipant({
        callId,
        action,
        targetUserId,
        targetUserIds
      })
      return { synced: true, action, attempts: attempt, ...(result || {}) }
    } catch (err) {
      lastErr = err
      console.warn(
        `[Security] Stream ${action} sync attempt ${attempt}/${attempts} failed:`,
        err?.code || err?.message
      )
    }
  }

  return {
    synced: false,
    skipped: false,
    action,
    attempts,
    reason: lastErr?.code || lastErr?.message || 'STREAM_SYNC_FAILED'
  }
}

export const reconcileMuteAllForParticipant = async ({ meeting, userId }) => {
  if (!meeting || !userId || !isMuteAllEnabled(meeting)) {
    return { synced: true, skipped: true, reason: 'MUTE_ALL_DISABLED' }
  }
  if (isActiveMeetingHost(meeting, userId)) {
    return { synced: true, skipped: true, reason: 'HOST_EXEMPT' }
  }
  return syncStreamModeration(meeting, 'mute-all', null, [String(userId).trim()])
}

const fetchMeetingMuteAllState = async (meetingId) => {
  const { data, error } = await securityDbClient
    .from('meetings')
    .select(
      'meeting_id, meeting_code, room_name, host_id, active_host_id, meeting_status, mute_all_enabled, mute_all_version, mute_all_synced_version'
    )
    .eq('meeting_id', meetingId)
    .maybeSingle()
  if (error || !data) return { data: null, error }
  return { data, error: null }
}

/**
 * Reconciles a meeting's Stream permissions with the latest PostgreSQL Mute All version.
 * Re-reads PostgreSQL after every Stream call; if mute_all_version changed while Stream
 * was in flight, loops to converge on the latest desired state instead of marking stale
 * sync state as complete.
 */
export const reconcileMeetingMuteAllState = async (meetingId, { maxPasses = 3 } = {}) => {
  if (!meetingId) {
    return { synced: false, skipped: true, reason: 'MISSING_MEETING_ID' }
  }
  const key = String(meetingId)
  if (inFlightMuteAllSync.has(key)) {
    return inFlightMuteAllSync.get(key)
  }

  const runPromise = (async () => {
    let lastSyncResult = { synced: false, skipped: false, reason: 'MAX_PASSES_EXCEEDED' }
    const passes = Math.max(1, Number(maxPasses) || 1)

    for (let pass = 1; pass <= passes; pass++) {
      const { data: latest, error: readErr } = await fetchMeetingMuteAllState(meetingId)
      if (readErr) {
        return { synced: false, skipped: false, syncPending: true, reason: readErr.message || 'DB_READ_FAILED' }
      }
      if (!latest || latest.meeting_status === 'Ended') {
        return { synced: true, skipped: true, reason: 'MEETING_ENDED' }
      }

      const targetVersion = Number(latest.mute_all_version || 0)
      const targetEnabled = Boolean(latest.mute_all_enabled)
      const nonHostUserIds = await getAdmittedNonHostUserIds(latest)
      const action = targetEnabled ? 'mute-all' : 'unlock-all'

      lastSyncResult = await syncStreamModeration(latest, action, null, nonHostUserIds)
      if (!lastSyncResult.synced) {
        return {
          ...lastSyncResult,
          syncPending: !lastSyncResult.skipped,
          version: targetVersion,
          converged: false
        }
      }

      // Verify PostgreSQL desired state did not change while the Stream call was in flight
      const { data: after, error: afterErr } = await fetchMeetingMuteAllState(meetingId)
      if (afterErr || !after) {
        return {
          synced: false,
          skipped: false,
          syncPending: true,
          version: targetVersion,
          converged: false,
          reason: afterErr?.message || 'POST_SYNC_READ_FAILED'
        }
      }
      if (after.meeting_status === 'Ended') {
        return { synced: true, skipped: true, reason: 'MEETING_ENDED', converged: true }
      }

      const afterVersion = Number(after.mute_all_version || 0)
      if (afterVersion !== targetVersion) {
        console.log(
          `[Security Mute All] Version changed during sync for ${meetingId} (${targetVersion} -> ${afterVersion}); reconciling latest state.`
        )
        continue
      }

      // Mark this exact version as synced only if version has not advanced
      await securityDbClient
        .from('meetings')
        .update({ mute_all_synced_version: targetVersion })
        .eq('meeting_id', meetingId)
        .eq('mute_all_version', targetVersion)

      return {
        synced: true,
        skipped: false,
        syncPending: false,
        action,
        version: targetVersion,
        converged: true,
        passes: pass
      }
    }

    return {
      ...lastSyncResult,
      synced: false,
      syncPending: true,
      converged: false,
      reason: 'CONCURRENT_STATE_CHURN'
    }
  })()

  inFlightMuteAllSync.set(key, runPromise)
  try {
    return await runPromise
  } finally {
    inFlightMuteAllSync.delete(key)
  }
}

export const reconcileActiveMuteAllMeetings = async ({ pageSize = MUTE_ALL_MEETING_PAGE_SIZE } = {}) => {
  if (!streamModerationService.isConfigured()) {
    return { reconciled: 0, failed: 0, total: 0, skipped: true, reason: 'STREAM_NOT_CONFIGURED' }
  }

  let reconciled = 0
  let failed = 0
  let total = 0
  let offset = 0

  while (true) {
    let query = securityDbClient
      .from('meetings')
      .select(
        'meeting_id, meeting_code, room_name, host_id, active_host_id, meeting_status, mute_all_enabled, mute_all_version, mute_all_synced_version'
      )
      .neq('meeting_status', 'Ended')

    if (typeof query.range === 'function') {
      query = query.range(offset, offset + pageSize - 1)
    }

    const { data: meetingsPage, error } = await query
    if (error || !Array.isArray(meetingsPage)) {
      return { reconciled, failed, total, error: error?.message || null }
    }

    const candidates = meetingsPage.filter(
      (m) =>
        Boolean(m?.mute_all_enabled) ||
        Number(m?.mute_all_version || 0) > 0 ||
        Number(m?.mute_all_synced_version || 0) < Number(m?.mute_all_version || 0)
    )

    for (const meeting of candidates) {
      total++
      try {
        const result = await reconcileMeetingMuteAllState(meeting.meeting_id)
        if (result.synced) reconciled++
        else if (!result.skipped) failed++
      } catch (err) {
        failed++
        console.warn(`[Security Mute All] Reconciliation failed for ${meeting.meeting_id}:`, err?.message)
      }
    }

    if (meetingsPage.length < pageSize || typeof securityDbClient.from('meetings').range !== 'function') {
      break
    }
    offset += pageSize
  }

  return { reconciled, failed, total }
}

export const startMuteAllReconciliationWorker = ({
  intervalMs = Number(process.env.MUTE_ALL_RECONCILE_INTERVAL_MS || DEFAULT_MUTE_ALL_RECONCILE_INTERVAL_MS),
  enabled = process.env.ENABLE_BACKGROUND_WORKERS !== 'false'
} = {}) => {
  if (!enabled) {
    console.log('[Security Mute All Worker] Disabled (ENABLE_BACKGROUND_WORKERS=false)')
    return { started: false, reason: 'DISABLED' }
  }
  if (muteAllWorkerTimer) {
    return { started: false, reason: 'ALREADY_RUNNING' }
  }

  muteAllWorkerStopping = false

  const runCycle = () => {
    if (muteAllWorkerStopping) return
    reconcileActiveMuteAllMeetings().catch((err) => {
      console.warn('[Security Mute All Worker] Cycle error:', err?.message)
    })
  }

  runCycle()
  const safeIntervalMs = Math.max(1000, Number(intervalMs) || DEFAULT_MUTE_ALL_RECONCILE_INTERVAL_MS)
  muteAllWorkerTimer = setInterval(runCycle, safeIntervalMs)
  if (typeof muteAllWorkerTimer.unref === 'function') {
    muteAllWorkerTimer.unref()
  }
  return { started: true, intervalMs: safeIntervalMs }
}

export const stopMuteAllReconciliationWorker = () => {
  muteAllWorkerStopping = true
  if (muteAllWorkerTimer) {
    clearInterval(muteAllWorkerTimer)
    muteAllWorkerTimer = null
    return true
  }
  return false
}

const getAdmittedNonHostUserIds = async (meeting, { pageSize = MUTE_ALL_PARTICIPANT_PAGE_SIZE } = {}) => {
  if (!meeting?.meeting_id) return []
  const ids = new Set()
  let offset = 0

  try {
    while (true) {
      let query = securityDbClient
        .from('participants')
        .select('user_id, participant_status')
        .eq('meeting_id', meeting.meeting_id)

      if (typeof query.in === 'function') {
        query = query.in('participant_status', ['joined', 'active', 'disconnected'])
      }
      if (typeof query.range === 'function') {
        query = query.range(offset, offset + pageSize - 1)
      }

      const { data, error } = await query
      if (error || !Array.isArray(data)) break

      for (const p of data) {
        if (p?.user_id && !isActiveMeetingHost(meeting, p.user_id)) {
          ids.add(String(p.user_id).trim())
        }
      }

      if (data.length < pageSize) break
      offset += pageSize
    }
    return Array.from(ids)
  } catch {
    return Array.from(ids)
  }
}

/**
 * Safely roll back participant admission when provider enrollment or DB persistence fails.
 * Restores the pending join request and removes any falsely admitted participant record.
 */
const rollbackParticipantAdmission = async (meetingId, uppercaseCode, userId, fingerprint) => {
  try {
    // Check existing participant status: do not delete or restore if participant was banned/removed!
    const { data: existingPart } = await supabase
      .from('participants')
      .select('participant_status')
      .eq('meeting_id', meetingId)
      .eq('user_id', userId)
      .maybeSingle()

    if (existingPart?.participant_status === 'removed') {
      console.log(`[Security] Rollback skipping participant deletion because user ${userId} has status 'removed'.`)
      return
    }

    await supabase
      .from('participants')
      .delete()
      .eq('meeting_id', meetingId)
      .eq('user_id', userId)
      .eq('participant_status', 'enrolling')

    // Atomically restore join request under advisory lock; rejects if device was banned
    const { error: restoreErr } = await supabase
      .rpc('create_join_request_tx', {
        p_meeting_code: uppercaseCode,
        p_user_id: userId,
        p_device_fingerprint: fingerprint || 'unknown-fingerprint'
      })

    if (restoreErr) {
      console.warn(`[Security] Rollback join request restoration rejected: ${restoreErr.message}`)
    }
  } catch (err) {
    console.error('[Security] Failed to rollback participant admission:', err.message)
  }
}


/**
 * GET /api/meetings/security/pending/:meetingCode
 * Fetch list of pending join requests (host only)
 */
export const getPendingRequests = async (req, res) => {
  try {
    const { meetingCode } = req.params
    if (!meetingCode || !meetingCode.trim()) {
      return res.status(400).json({
        success: false,
        code: 'BAD_REQUEST',
        message: 'Required parameter meetingCode is missing.'
      })
    }

    const uppercaseCode = meetingCode.trim().toUpperCase()

    const auth = await authorizeHost(uppercaseCode, req.user.id, 'admin')
    if (!auth.passed) {
      if (auth.status === 403) {
        logAudit({
          action: 'GET_PENDING_UNAUTHORIZED',
          meetingCode: uppercaseCode,
          hostId: auth.meeting?.host_id,
          participantId: req.user.id
        })
      }
      return res.status(auth.status).json({
        success: false,
        code: auth.status === 403 ? 'FORBIDDEN' : (auth.status === 404 ? 'NOT_FOUND' : 'ERROR'),
        message: auth.message
      })
    }
    const meeting = auth.meeting

    // 3. Auto-expire requests older than 30 minutes
    const thirtyMinsAgo = new Date(Date.now() - 30 * 60 * 1000).toISOString()
    try {
      const { data: expiredReqs } = await supabase
        .from('meeting_join_requests')
        .select('id, user_id')
        .eq('meeting_code', uppercaseCode)
        .lt('created_at', thirtyMinsAgo)

      if (expiredReqs && expiredReqs.length > 0) {
        for (const req of expiredReqs) {
          logAudit({
            action: 'Waiting Request Expired',
            meetingCode: uppercaseCode,
            participantId: req.user_id
          })
        }
        await supabase
          .from('meeting_join_requests')
          .delete()
          .in('id', expiredReqs.map(r => r.id))
      }
    } catch (expireErr) {
      console.error('[Security] Failed to auto-expire old requests:', expireErr)
    }

    // 4. Fetch active pending requests
    const { data: requests, error: fetchErr } = await supabase
      .from('meeting_join_requests')
      .select('id, user_id, device_fingerprint, created_at')
      .eq('meeting_code', uppercaseCode)
      .order('created_at', { ascending: true })

    if (fetchErr) throw fetchErr

    // Fetch user details for each request
    const requestsWithUser = await Promise.all(
      (requests || []).map(async (r) => {
        const { data: usr } = await supabase
          .from('users')
          .select('full_name, email')
          .eq('id', r.user_id)
          .maybeSingle()
        return {
          id: r.id,
          userId: r.user_id,
          deviceFingerprint: r.device_fingerprint,
          createdAt: r.created_at,
          fullName: usr?.full_name || 'Anonymous',
          email: usr?.email || ''
        }
      })
    )

    return res.status(200).json({ success: true, requests: requestsWithUser })
  } catch (err) {
    console.error('[Security] getPendingRequests error:', err)
    return res.status(500).json({
      success: false,
      code: 'SERVER_ERROR',
      message: 'Server error retrieving pending requests.'
    })
  }
}

/**
 * POST /api/meetings/security/accept
 * Host accepts a pending participant using atomic db transaction and dual-provider enrollment
 */
export const acceptJoinRequest = async (req, res) => {
  let meeting = null
  let enrolledStreamMember = false
  try {
    const { meetingCode, userId } = req.body
    if (!meetingCode || !meetingCode.trim()) {
      return res.status(400).json({
        success: false,
        code: 'BAD_REQUEST',
        message: 'Required parameter meetingCode is missing.'
      })
    }
    if (!userId || !isUuid(userId)) {
      return res.status(400).json({
        success: false,
        code: 'BAD_REQUEST',
        message: 'Required parameter userId is missing or is not a valid UUID.'
      })
    }

    const uppercaseCode = meetingCode.trim().toUpperCase()

    // 1. Authorize caller is meeting Host (Original Host or Active Host)
    const auth = await authorizeHost(uppercaseCode, req.user.id)
    if (!auth.passed) {
      if (auth.status === 403) {
        logAudit({
          action: 'ACCEPT_UNAUTHORIZED',
          meetingCode: uppercaseCode,
          hostId: auth.meeting?.host_id,
          participantId: userId
        })
      }
      return res.status(auth.status).json({
        success: false,
        code: auth.status === 403 ? 'FORBIDDEN' : (auth.status === 404 ? 'NOT_FOUND' : 'ERROR'),
        message: auth.message
      })
    }
    meeting = auth.meeting

    // 2. Step 1: Atomic Admission Reservation (moves participant to 'enrolling' state under advisory lock)
    const { data: fingerprint, error: txErr } = await supabase
      .rpc('accept_join_request_tx', {
        p_meeting_code: uppercaseCode,
        p_user_id: userId
      })

    if (txErr) {
      console.error('[Security Transaction Error] accept_join_request_tx failed:', txErr)
      if (txErr.message?.includes('device is banned') || txErr.message?.includes('user has been removed')) {
        // Clean up the waiting request under transactional user-lock protocol (bounded retry)
        let rejectSucceeded = false
        for (let attempt = 1; attempt <= 2; attempt++) {
          const { error: rejectErr } = await supabase
            .rpc('reject_join_request_tx', {
              p_meeting_code: uppercaseCode,
              p_user_id: userId
            })

          if (!rejectErr) {
            rejectSucceeded = true
            break
          }

          console.error(
            `[Security] reject_join_request_tx cleanup attempt ${attempt} failed for meeting: ${uppercaseCode}, user: ${userId}:`,
            rejectErr.message
          )
          if (attempt < 2) {
            await new Promise((resolve) => setTimeout(resolve, 50))
          }
        }

        if (!rejectSucceeded) {
          console.error(
            `[Security] reject_join_request_tx cleanup exhausted retries for meeting: ${uppercaseCode}, user: ${userId}`
          )
        }

        return res.status(403).json({
          success: false,
          code: 'FORBIDDEN',
          message: txErr.message?.includes('user has been removed')
            ? 'Cannot admit participant: user has been removed from this meeting.'
            : 'Cannot admit participant: this device is banned from the meeting.'
        })
      }

      if (txErr.message?.includes('fingerprint changed concurrently')) {
        return res.status(409).json({
          success: false,
          code: 'CONCURRENCY_CONFLICT',
          message: 'Device fingerprint changed during admission. Please retry.'
        })
      }

      return res.status(400).json({
        success: false,
        code: 'TRANSACTION_FAILED',
        message: txErr.message || 'Database transaction failed.'
      })
    }

    // 3. Fetch user record for identity and display name
    const { data: userRecord } = await supabase
      .from('users')
      .select('*')
      .eq('id', userId)
      .maybeSingle()

    if (!userRecord) {
      await rollbackParticipantAdmission(meeting.meeting_id, uppercaseCode, userId, fingerprint)
      return res.status(404).json({
        success: false,
        code: 'NOT_FOUND',
        message: 'User record not found.'
      })
    }

    const streamCallId = streamModerationService.deriveCallId(meeting)

    // 4. Step 2: Stream Video Server-Managed Call Membership Enrollment (when configured)
    if (streamModerationService.isConfigured() && streamCallId) {
      try {
        await streamModerationService.addMember({
          callId: streamCallId,
          userId,
          role: 'call_member'
        })
        enrolledStreamMember = true
        console.log(`[Security] Stream call_member enrolled for user ${userId} in call ${streamCallId}`)
      } catch (enrollErr) {
        console.error(`[Security] Stream member enrollment failed for user ${userId}:`, enrollErr?.code || enrollErr?.message)
        await rollbackParticipantAdmission(meeting.meeting_id, uppercaseCode, userId, fingerprint)
        return res.status(502).json({
          success: false,
          code: 'STREAM_ENROLLMENT_FAILED',
          message: 'Failed to enroll participant in Stream Video call.'
        })
      }
    }

    // 4.5. Enforce persisted Mute All lock BEFORE finalizing admission to 'joined' (fail closed).
    // If revocation fails, remove Stream membership, roll back pre-admission DB state, and withhold participant_accepted.
    if (isMuteAllEnabled(meeting)) {
      const muteSync = await reconcileMuteAllForParticipant({ meeting, userId })
      if (!muteSync.synced && !muteSync.skipped) {
        console.warn(`[Security] Fail-closed admission: Mute All revocation failed for user ${userId} (${muteSync.reason}).`)
        if (enrolledStreamMember && streamCallId) {
          await streamModerationService.removeMember({ callId: streamCallId, userId }).catch(() => {})
        }
        await rollbackParticipantAdmission(meeting.meeting_id, uppercaseCode, userId, fingerprint)
        return res.status(503).json({
          success: false,
          code: 'MUTE_ALL_SYNC_FAILED',
          retryable: true,
          message: 'Could not enforce Mute All lock for this participant. Please retry.'
        })
      }
    }

    // 5. Step 3: Atomic Finalization Guard (enrolling -> joined under advisory lock)
    // If a ban occurred while provider was enrolling, status was changed to 'removed',
    // so finalize_participant_admission_tx updates 0 rows and returns FALSE.
    const { data: isFinalized, error: finalizeErr } = await supabase.rpc(
      'finalize_participant_admission_tx',
      {
        p_meeting_id: meeting.meeting_id,
        p_user_id: userId
      }
    )

    if (finalizeErr || !isFinalized) {
      console.warn(`[Security] Admission finalization rejected for user ${userId}: participant was banned or removed during provider enrollment.`)

      if (enrolledStreamMember && streamCallId) {
        await streamModerationService.removeMember({ callId: streamCallId, userId }).catch(() => {})
      }

      // Withhold admission and return 403
      return res.status(403).json({
        success: false,
        code: 'FORBIDDEN',
        message: 'Cannot admit participant: this device is banned from the meeting.'
      })
    }

    // 6. Step 4: Pre-Emission Delivery Verification
    const { data: verifiedPart } = await supabase
      .from('participants')
      .select('participant_status')
      .eq('meeting_id', meeting.meeting_id)
      .eq('user_id', userId)
      .maybeSingle()

    if (verifiedPart?.participant_status !== 'joined') {
      console.warn(`[Security] Pre-emission check detected status ${verifiedPart?.participant_status} for user ${userId}. Withholding admission.`)
      if (enrolledStreamMember && streamCallId) {
        await streamModerationService.removeMember({ callId: streamCallId, userId }).catch(() => {})
      }
      return res.status(403).json({
        success: false,
        code: 'FORBIDDEN',
        message: 'Cannot admit participant: this device is banned from the meeting.'
      })
    }

    cancelCleanup(meeting.meeting_id)

    // 7. Targeted Socket.IO emission to the intended participant's socket(s) only (no tokens broadcast)
    const io = req.app.get('io')
    const roomUserSockets = req.app.get('roomUserSockets')

    if (io) {
      const acceptancePayload = {
        userId,
        roomName: meeting.room_name,
        activeProvider: 'stream'
      }

      const targetUserId = String(userId).trim().toLowerCase()
      const userMap = roomUserSockets?.get(meeting.room_name)
      const userSockets = userMap?.get(targetUserId)

      if (userSockets && userSockets.size > 0) {
        userSockets.forEach((sId) => {
          io.to(sId).emit('participant_accepted', acceptancePayload)
        })
      } else {
        console.warn(`[Security Socket] No active authenticated sockets found in roomUserSockets for user ${userId}.`)
      }

      // Preserve waiting_list_updated broadcast for host
      io.to(meeting.room_name).emit('waiting_list_updated')
    }

    // 7. Structured audit log
    logAudit({
      action: 'Participant Accepted',
      meetingCode: uppercaseCode,
      hostId: req.user.id,
      participantId: userId,
      value: 'stream'
    })

    return res.status(200).json({
      success: true,
      message: 'Participant accepted.',
      activeProvider: 'stream'
    })
  } catch (err) {
    console.error('[Security] acceptJoinRequest error:', err)
    if (enrolledStreamMember && meeting) {
      const callId = streamModerationService.deriveCallId(meeting)
      if (callId) {
        await streamModerationService.removeMember({ callId, userId: req.body?.userId }).catch(() => {})
      }
    }
    return res.status(500).json({
      success: false,
      code: 'SERVER_ERROR',
      message: 'Server error admitting participant.'
    })
  }
}

/**
 * POST /api/meetings/security/reject
 * Host rejects a pending participant using atomic db transaction
 */
export const rejectJoinRequest = async (req, res) => {
  try {
    const { meetingCode, userId } = req.body
    if (!meetingCode || !meetingCode.trim()) {
      return res.status(400).json({
        success: false,
        code: 'BAD_REQUEST',
        message: 'Required parameter meetingCode is missing.'
      })
    }
    if (!userId || !isUuid(userId)) {
      return res.status(400).json({
        success: false,
        code: 'BAD_REQUEST',
        message: 'Required parameter userId is missing or is not a valid UUID.'
      })
    }

    const uppercaseCode = meetingCode.trim().toUpperCase()

    const auth = await authorizeHost(uppercaseCode, req.user.id)
    if (!auth.passed) {
      if (auth.status === 403) {
        logAudit({
          action: 'REJECT_UNAUTHORIZED',
          meetingCode: uppercaseCode,
          hostId: auth.meeting?.host_id,
          participantId: userId
        })
      }
      return res.status(auth.status).json({
        success: false,
        code: auth.status === 403 ? 'FORBIDDEN' : (auth.status === 404 ? 'NOT_FOUND' : 'ERROR'),
        message: auth.message
      })
    }
    const meeting = auth.meeting

    // 2. Execute transaction inside PostgreSQL RPC function
    const { data: success, error: txErr } = await supabase
      .rpc('reject_join_request_tx', {
        p_meeting_code: uppercaseCode,
        p_user_id: userId
      })

    if (txErr) {
      console.error('[Security Transaction Error] reject_join_request_tx failed:', txErr)
      if (txErr.message?.includes('fingerprint changed concurrently')) {
        return res.status(409).json({
          success: false,
          code: 'CONCURRENCY_CONFLICT',
          message: 'Device fingerprint changed concurrently; please retry.'
        })
      }
      return res.status(400).json({
        success: false,
        code: 'TRANSACTION_FAILED',
        message: txErr.message || 'Database transaction failed.'
      })
    }

    if (success === false) {
      return res.status(200).json({
        success: true,
        message: 'Join request already handled or not found.'
      })
    }

    // 3. Emit Socket.IO reject events (Post-Commit)
    const io = req.app.get('io')
    if (io) {
      io.to(meeting.room_name).emit('participant_rejected', { userId })
      io.to(meeting.room_name).emit('waiting_list_updated')
    }

    // 4. Structured audit log
    logAudit({
      action: 'Participant Rejected',
      meetingCode: uppercaseCode,
      hostId: req.user.id,
      participantId: userId
    })

    return res.status(200).json({ success: true, message: 'Participant rejected.' })
  } catch (err) {
    console.error('[Security] rejectJoinRequest error:', err)
    return res.status(500).json({
      success: false,
      code: 'SERVER_ERROR',
      message: 'Server error rejecting participant.'
    })
  }
}

/**
 * POST /api/meetings/security/ban-device
 * Host moderator blocks a participant and bans their device fingerprint using atomic db transaction
 */
export const banDevice = async (req, res) => {
  try {
    const { meetingCode, userId } = req.body
    if (!meetingCode || !meetingCode.trim()) {
      return res.status(400).json({
        success: false,
        code: 'BAD_REQUEST',
        message: 'Required parameter meetingCode is missing.'
      })
    }
    if (!userId || !isUuid(userId)) {
      return res.status(400).json({
        success: false,
        code: 'BAD_REQUEST',
        message: 'Required parameter userId is missing or is not a valid UUID.'
      })
    }

    const uppercaseCode = meetingCode.trim().toUpperCase()

    const auth = await authorizeHost(uppercaseCode, req.user.id)
    if (!auth.passed) {
      if (auth.status === 403) {
        logAudit({
          action: 'BAN_UNAUTHORIZED',
          meetingCode: uppercaseCode,
          hostId: auth.meeting?.host_id,
          participantId: userId
        })
      }
      return res.status(auth.status).json({
        success: false,
        code: auth.status === 403 ? 'FORBIDDEN' : (auth.status === 404 ? 'NOT_FOUND' : 'ERROR'),
        message: auth.message
      })
    }
    const meeting = auth.meeting

    // 2. Execute transaction inside PostgreSQL RPC function
    const { data: fingerprint, error: txErr } = await supabase
      .rpc('ban_device_tx', {
        p_meeting_code: uppercaseCode,
        p_user_id: userId
      })

    if (txErr) {
      console.error('[Security Transaction Error] ban_device_tx failed:', txErr)
      if (txErr.message?.includes('fingerprint changed concurrently')) {
        return res.status(409).json({
          success: false,
          code: 'CONCURRENCY_CONFLICT',
          message: 'Device fingerprint changed during ban operation. Please retry.'
        })
      }
      return res.status(400).json({
        success: false,
        code: 'TRANSACTION_FAILED',
        message: txErr.message || 'Database transaction failed.'
      })
    }

    // 2.5. Update participant record status to 'removed'
    const { data: participant } = await supabase
      .from('participants')
      .select('participant_id, device_fingerprint')
      .eq('meeting_id', meeting.meeting_id)
      .eq('user_id', userId)
      .maybeSingle()

    if (participant) {
      await supabase
        .from('participants')
        .update({ participant_status: 'removed', left_at: new Date().toISOString() })
        .eq('participant_id', participant.participant_id)
    }

    // 2.5. Block participant in Stream Video call if configured (non-blocking)
    if (userId) {
      await syncStreamModeration(meeting, 'block', userId)
    }

    // 3. Emit Socket.IO events (Post-Commit) and invalidate cached socket authorization
    const io = req.app.get('io')
    if (io) {
      io.to(meeting.room_name).emit('participant_banned', { userId })
      io.to(meeting.room_name).emit('participant_removed', { userId })
    }
    invalidateUserRoomSockets(req, meeting.room_name, userId)

    // 4. Structured audit log
    logAudit({
      action: 'Participant Banned',
      meetingCode: uppercaseCode,
      hostId: req.user.id,
      participantId: userId,
      value: fingerprint || 'unknown-fingerprint'
    })

    return res.status(200).json({ success: true, message: 'Participant blocked and device banned successfully.' })
  } catch (err) {
    console.error('[Security] banDevice error:', err)
    return res.status(500).json({
      success: false,
      code: 'SERVER_ERROR',
      message: 'Server error during banning device.'
    })
  }
}

/**
 * POST /api/meetings/security/toggle-auto-admit
 * Host toggles the auto admit settings for a meeting
 */
export const toggleAutoAdmit = async (req, res) => {
  try {
    const { meetingId, autoAdmit } = req.body
    if (!meetingId) {
      return res.status(400).json({
        success: false,
        code: 'BAD_REQUEST',
        message: 'Required parameter meetingId is missing.'
      })
    }
    if (autoAdmit === undefined) {
      return res.status(400).json({
        success: false,
        code: 'BAD_REQUEST',
        message: 'Required parameter autoAdmit is missing.'
      })
    }

    const auth = await authorizeHost(meetingId, req.user.id)
    if (!auth.passed) {
      if (auth.status === 403) {
        logAudit({
          action: 'TOGGLE_AUTO_ADMIT_UNAUTHORIZED',
          meetingCode: auth.meeting?.meeting_code,
          hostId: auth.meeting?.host_id,
          participantId: req.user.id
        })
      }
      return res.status(auth.status).json({
        success: false,
        code: auth.status === 403 ? 'FORBIDDEN' : (auth.status === 404 ? 'NOT_FOUND' : 'ERROR'),
        message: auth.message
      })
    }
    const meeting = auth.meeting

    // 3. Update setting
    const { error: updateErr } = await supabase
      .from('meetings')
      .update({
        auto_admit: autoAdmit,
        updated_at: new Date().toISOString()
      })
      .eq('meeting_id', meetingId)

    if (updateErr) throw updateErr

    // 4. Emit socket event
    const io = req.app.get('io')
    if (io) {
      io.to(meeting.room_name).emit('waiting_list_updated')
    }

    // 5. Structured audit log
    logAudit({
      action: 'Auto Admit Changed',
      meetingCode: meeting.meeting_code,
      hostId: req.user.id,
      value: autoAdmit
    })

    return res.status(200).json({ success: true, message: `Auto Admit toggled to ${autoAdmit}.` })
  } catch (err) {
    console.error('[Security] toggleAutoAdmit error:', err)
    return res.status(500).json({
      success: false,
      code: 'SERVER_ERROR',
      message: 'Server error toggling auto admit status.'
    })
  }
}

/**
 * POST /api/meetings/security/remove
 * Host moderator removes a participant from the meeting
 */
export const removeParticipant = async (req, res) => {
  try {
    const { meetingCode, userId } = req.body
    if (!meetingCode || !meetingCode.trim()) {
      return res.status(400).json({
        success: false,
        code: 'BAD_REQUEST',
        message: 'Required parameter meetingCode is missing.'
      })
    }
    if (!userId || !isUuid(userId)) {
      return res.status(400).json({
        success: false,
        code: 'BAD_REQUEST',
        message: 'Required parameter userId is missing or is not a valid UUID.'
      })
    }

    const uppercaseCode = meetingCode.trim().toUpperCase()

    const auth = await authorizeHost(uppercaseCode, req.user.id)
    if (!auth.passed) {
      if (auth.status === 403) {
        logAudit({
          action: 'REMOVE_UNAUTHORIZED',
          meetingCode: uppercaseCode,
          hostId: auth.meeting?.host_id,
          participantId: userId
        })
      }
      return res.status(auth.status).json({
        success: false,
        code: auth.status === 403 ? 'FORBIDDEN' : (auth.status === 404 ? 'NOT_FOUND' : 'ERROR'),
        message: auth.message
      })
    }
    const meeting = auth.meeting

    // 2. Update participant status to 'removed'
    const { data: participant } = await supabase
      .from('participants')
      .select('participant_id, device_fingerprint')
      .eq('meeting_id', meeting.meeting_id)
      .eq('user_id', userId)
      .maybeSingle()

    if (participant) {
      const { error: updateErr } = await supabase
        .from('participants')
        .update({
          participant_status: 'removed',
          left_at: new Date().toISOString()
        })
        .eq('participant_id', participant.participant_id)

      if (updateErr) throw updateErr
    }

    // 2.5. Kick participant from Stream Video call if configured (non-blocking)
    if (userId) {
      await syncStreamModeration(meeting, 'kick', userId)
    }

    // 3. Emit Socket.IO event (Post-Commit) and invalidate cached socket authorization
    const io = req.app.get('io')
    if (io) {
      io.to(meeting.room_name).emit('participant_removed', { userId })
    }
    invalidateUserRoomSockets(req, meeting.room_name, userId)

    // 4. Structured audit log
    logAudit({
      action: 'Participant Removed',
      meetingCode: uppercaseCode,
      hostId: req.user.id,
      participantId: userId
    })

    return res.status(200).json({ success: true, message: 'Participant removed successfully.' })
  } catch (err) {
    console.error('[Security] removeParticipant error:', err)
    return res.status(500).json({
      success: false,
      code: 'SERVER_ERROR',
      message: 'Server error removing participant.'
    })
  }
}

/**
 * POST /api/meetings/security/mute-participant
 * Host moderator mutes or unmutes a participant's microphone.
 * Emits real-time Socket.IO event and authorizes host action.
 */
export const muteParticipant = async (req, res) => {
  try {
    const { meetingCode, participantIdentity, trackSid, mute } = req.body

    if (!meetingCode || !meetingCode.trim()) {
      return res.status(400).json({
        success: false,
        code: 'BAD_REQUEST',
        message: 'Required parameter meetingCode is missing.'
      })
    }
    if (!participantIdentity || !participantIdentity.trim()) {
      return res.status(400).json({
        success: false,
        code: 'BAD_REQUEST',
        message: 'Required parameter participantIdentity is missing.'
      })
    }
    if (!trackSid || !trackSid.trim()) {
      return res.status(400).json({
        success: false,
        code: 'BAD_REQUEST',
        message: 'Participant microphone track SID is missing or participant has no active microphone track.'
      })
    }
    if (mute === undefined || mute === null) {
      return res.status(400).json({
        success: false,
        code: 'BAD_REQUEST',
        message: 'Required parameter mute (boolean) is missing.'
      })
    }

    const uppercaseCode = meetingCode.trim().toUpperCase()

    // 1. Check host authorization (must be meeting host)
    const auth = await authorizeHost(uppercaseCode, req.user.id)
    if (!auth.passed) {
      if (auth.status === 403) {
        logAudit({
          action: 'MUTE_UNAUTHORIZED',
          meetingCode: uppercaseCode,
          hostId: auth.meeting?.host_id,
          participantId: participantIdentity
        })
      }
      return res.status(auth.status).json({
        success: false,
        code: auth.status === 403 ? 'FORBIDDEN' : (auth.status === 404 ? 'NOT_FOUND' : 'ERROR'),
        message: auth.message
      })
    }
    const meeting = auth.meeting
    const roomName = meeting.room_name

    // 2. Emit Socket.IO event to room so participant client executes local microphone disable
    const io = req.app.get('io')
    if (io) {
      io.to(roomName).emit('host_mute_toggle', {
        participantIdentity,
        trackSid,
        mute: !!mute
      })
      console.log(`[Security Socket] Emitted 'host_mute_toggle' (mute=${!!mute}) to room ${roomName} for ${participantIdentity}`)
    }

    // 2.5. Enforce server-side Stream mute when muting a participant
    if (mute && participantIdentity) {
      await syncStreamModeration(meeting, 'mute', participantIdentity)
    }

    // 3. Structured audit log
    logAudit({
      action: mute ? 'Host Muted Participant' : 'Host Unmuted Participant',
      meetingCode: uppercaseCode,
      hostId: req.user.id,
      participantId: participantIdentity
    })

    return res.status(200).json({
      success: true,
      muted: !!mute,
      message: mute ? 'Participant microphone muted.' : 'Participant microphone unmuted.'
    })
  } catch (err) {
    console.error('[Security Error] muteParticipant unexpected error:', err)
    return res.status(500).json({
      success: false,
      code: 'SERVER_ERROR',
      message: err.message || 'Server error toggling participant microphone.'
    })
  }
}

/**
 * POST /api/meetings/security/toggle-mute-all
 * Meeting-wide Microphone Lock toggle (Host only).
 * When muteAllEnabled=true, locks microphones across all participants.
 * When muteAllEnabled=false, unlocks microphone controls without blindly unmuting everyone.
 */
export const toggleMuteAll = async (req, res) => {
  try {
    const { meetingCode, muteAllEnabled } = req.body
    if (!meetingCode || !meetingCode.trim()) {
      return res.status(400).json({
        success: false,
        code: 'BAD_REQUEST',
        message: 'Required parameter meetingCode is missing.'
      })
    }
    if (muteAllEnabled === undefined || muteAllEnabled === null) {
      return res.status(400).json({
        success: false,
        code: 'BAD_REQUEST',
        message: 'Required parameter muteAllEnabled (boolean) is missing.'
      })
    }

    const uppercaseCode = meetingCode.trim().toUpperCase()

    // 1. Authorize host (active host only for Mute All)
    const auth = await authorizeHost(uppercaseCode, req.user.id)
    if (!auth.passed) {
      if (auth.status === 403) {
        logAudit({
          action: 'TOGGLE_MUTE_ALL_UNAUTHORIZED',
          meetingCode: uppercaseCode,
          hostId: auth.meeting?.host_id,
          participantId: req.user.id
        })
      }
      return res.status(auth.status).json({
        success: false,
        code: auth.status === 403 ? 'FORBIDDEN' : (auth.status === 404 ? 'NOT_FOUND' : 'ERROR'),
        message: auth.message
      })
    }
    const meeting = auth.meeting
    const roomName = meeting.room_name
    const isMuteAll = !!muteAllEnabled
    const now = new Date().toISOString()

    // 2. Persist authoritative Mute All state + monotonic version in PostgreSQL (optimistic CAS)
    let persistedRow = null
    for (let casAttempt = 1; casAttempt <= 3; casAttempt++) {
      const { data: currentRow, error: readErr } = await fetchMeetingMuteAllState(meeting.meeting_id)
      if (readErr) throw readErr
      if (!currentRow || currentRow.meeting_status === 'Ended') {
        return res.status(409).json({
          success: false,
          code: 'MEETING_ENDED',
          message: 'Cannot change Mute All state because the meeting has ended.'
        })
      }

      const currentVersion = Number(currentRow.mute_all_version || 0)
      const nextVersion = currentVersion + 1

      const { data: updatedRows, error: updateErr } = await securityDbClient
        .from('meetings')
        .update({
          mute_all_enabled: isMuteAll,
          mute_all_locked_by: isMuteAll ? req.user.id : null,
          mute_all_updated_at: now,
          mute_all_version: nextVersion,
          updated_at: now
        })
        .eq('meeting_id', meeting.meeting_id)
        .eq('mute_all_version', currentVersion)
        .neq('meeting_status', 'Ended')
        .select('meeting_id, mute_all_enabled, mute_all_locked_by, mute_all_updated_at, mute_all_version')

      if (updateErr) throw updateErr
      if (Array.isArray(updatedRows) && updatedRows.length > 0) {
        persistedRow = updatedRows[0]
        break
      }
    }

    if (!persistedRow) {
      return res.status(409).json({
        success: false,
        code: 'CONCURRENCY_CONFLICT',
        message: 'Concurrent Mute All update detected. Please retry.'
      })
    }

    console.log(
      `[Security Mute All] Meeting ${meeting.meeting_id} (${uppercaseCode}) Mute All persisted to ${isMuteAll} (v${persistedRow.mute_all_version})`
    )

    // 3. Emit Socket.IO event to room so all clients update local muteAllEnabled state
    const io = req.app.get('io')
    if (io) {
      io.to(roomName).emit('meeting_mute_all_changed', {
        muteAllEnabled: isMuteAll,
        lockedByHostId: isMuteAll ? req.user.id : null,
        version: persistedRow.mute_all_version
      })
      console.log(`[Security Socket] Emitted 'meeting_mute_all_changed' (${isMuteAll}) to room ${roomName}`)
    }

    // 3.5. Converge Stream permissions against the latest PostgreSQL version
    const streamSync = await reconcileMeetingMuteAllState(meeting.meeting_id)

    // 4. Audit log
    logAudit({
      action: isMuteAll ? 'Mute All / Lock Microphones Enabled' : 'Mute All / Lock Microphones Disabled',
      meetingCode: uppercaseCode,
      hostId: req.user.id,
      value: isMuteAll
    })

    return res.status(200).json({
      success: true,
      muteAllEnabled: isMuteAll,
      muteAllLockedBy: isMuteAll ? req.user.id : null,
      muteAllVersion: persistedRow.mute_all_version,
      streamSynced: Boolean(streamSync?.synced),
      syncPending: Boolean(streamSync?.syncPending),
      ...(streamSync?.synced || streamSync?.skipped
        ? {}
        : { syncWarning: 'Mute All state was saved, but Stream permission sync is pending reconciliation.' }),
      message: isMuteAll ? 'Mute All / Microphone Lock enabled.' : 'Mute All / Microphone Lock disabled.'
    })
  } catch (err) {
    console.error('[Security Error] toggleMuteAll unexpected error:', err)
    return res.status(500).json({
      success: false,
      code: 'SERVER_ERROR',
      message: err.message || 'Server error toggling Mute All status.'
    })
  }
}
