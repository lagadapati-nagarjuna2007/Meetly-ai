import { supabase } from '../config/supabase.js'
import { authorizeHost } from '../utils/authHelper.js'
import {
  isStreamConfigured,
  deriveStreamCallId,
  transferStreamHostPermissions
} from '../config/streamVideo.js'

// Pluggable Stream host permission sync for testing
let hostStreamSync = {
  isConfigured: isStreamConfigured,
  deriveCallId: deriveStreamCallId,
  transferPermissions: transferStreamHostPermissions
}

export const setHostStreamSync = (overrides = {}) => {
  hostStreamSync = { ...hostStreamSync, ...overrides }
}

export const resetHostStreamSync = () => {
  hostStreamSync = {
    isConfigured: isStreamConfigured,
    deriveCallId: deriveStreamCallId,
    transferPermissions: transferStreamHostPermissions
  }
}

const syncStreamHostTransfer = async (meeting, previousHostId, newHostId) => {
  if (!meeting || !newHostId || !hostStreamSync.isConfigured()) return
  const callId = hostStreamSync.deriveCallId(meeting)
  if (!callId) return
  try {
    await hostStreamSync.transferPermissions({
      callId,
      previousHostId,
      newHostId
    })
  } catch (err) {
    console.warn('[HostController] Stream permission sync warning:', err?.code || err?.message)
  }
}

// UUID validation helper
const isUuid = (val) => {
  if (!val) return false
  return /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(val)
}

/**
 * Helper: look up a user's full_name by their UUID.
 * Returns null if not found.
 */
const getUserName = async (userId) => {
  if (!userId) return null
  const { data } = await supabase
    .from('users')
    .select('full_name')
    .eq('id', userId)
    .maybeSingle()
  return data?.full_name || null
}

/**
 * GET /api/meetings/:meetingId/host-status
 * Returns the current host state for a meeting.
 * Any authenticated participant may call this.
 */
export const getHostStatus = async (req, res) => {
  try {
    const { meetingId } = req.params

    if (!meetingId) {
      return res.status(400).json({ success: false, message: 'meetingId is required.' })
    }

    const cleanInput = String(meetingId).trim()
    const query = isUuid(cleanInput)
      ? supabase.from('meetings').select('meeting_id, host_id, assigned_host_id, active_host_id, meeting_status, is_deleted').eq('meeting_id', cleanInput)
      : supabase.from('meetings').select('meeting_id, host_id, assigned_host_id, active_host_id, meeting_status, is_deleted').eq('meeting_code', cleanInput.toUpperCase())

    const { data: meeting, error } = await query.maybeSingle()

    if (error) throw error
    if (!meeting) {
      return res.status(404).json({ success: false, message: 'Meeting not found.' })
    }

    // Fetch display names in parallel
    const [hostName, assignedHostName, activeHostName] = await Promise.all([
      getUserName(meeting.host_id),
      getUserName(meeting.assigned_host_id),
      getUserName(meeting.active_host_id)
    ])

    return res.status(200).json({
      success: true,
      host_id: meeting.host_id,
      host_name: hostName,
      assigned_host_id: meeting.assigned_host_id || null,
      assigned_host_name: assignedHostName || null,
      active_host_id: meeting.active_host_id || null,
      active_host_name: activeHostName || null
    })
  } catch (err) {
    console.error('[HostController] getHostStatus error:', err)
    return res.status(500).json({ success: false, message: 'Server error retrieving host status.' })
  }
}

/**
 * POST /api/meetings/:meetingId/assign-host
 * Assigns a participant as the designated host with two modes:
 * - mode = 'immediate' (default): Transfers active_host_id immediately AND saves assigned_host_id.
 * - mode = 'later': Saves assigned_host_id ONLY; active_host_id transfers when the current host
 *   intentionally leaves (or after the reconnect grace period on unexpected disconnect).
 *
 * Original Host always retains meeting.host_id ownership/administrative authority.
 * Authorization: admin — Original Host or Active Host; ordinary participants rejected with 403.
 *
 * Body: { userId, mode?: 'immediate' | 'later' }
 */
export const assignHost = async (req, res) => {
  try {
    const { meetingId } = req.params
    const { userId, mode: rawMode = 'immediate' } = req.body
    const assignmentMode = rawMode === 'later' ? 'later' : (rawMode === 'immediate' ? 'immediate' : null)

    if (!meetingId) {
      return res.status(400).json({ success: false, message: 'meetingId is required.' })
    }
    if (!userId || !isUuid(userId)) {
      return res.status(400).json({ success: false, message: 'A valid userId (UUID) is required.' })
    }
    if (!assignmentMode) {
      return res.status(400).json({ success: false, message: "Invalid assignment mode. Use 'immediate' or 'later'." })
    }

    // Authorization: Original Host or Active Host (ordinary participants rejected)
    const auth = await authorizeHost(meetingId, req.user.id, 'admin')
    if (!auth.passed) {
      return res.status(auth.status).json({
        success: false,
        code: auth.status === 403 ? 'FORBIDDEN' : auth.status === 404 ? 'NOT_FOUND' : 'ERROR',
        message: auth.message
      })
    }
    const meeting = auth.meeting

    // Cannot assign the Original Host as Assigned Host
    if (String(userId).toLowerCase() === String(meeting.host_id).toLowerCase()) {
      return res.status(400).json({
        success: false,
        message: 'The Original Host cannot be assigned as the Assigned Host.'
      })
    }

    // Validate: participant must exist with status 'joined' in this meeting
    const { data: participant, error: partErr } = await supabase
      .from('participants')
      .select('participant_id, participant_status, user_id')
      .eq('meeting_id', meeting.meeting_id)
      .eq('user_id', userId)
      .maybeSingle()

    if (partErr) throw partErr
    if (!participant) {
      return res.status(404).json({
        success: false,
        message: 'The selected user is not a participant in this meeting.'
      })
    }
    if (participant.participant_status !== 'joined') {
      return res.status(400).json({
        success: false,
        message: `Participant must be actively joined (status='joined'). Current status: '${participant.participant_status}'.`
      })
    }

    // Validate: participant must be currently connected (socket presence)
    const roomUserSockets = req.app.get('roomUserSockets')
    const userKey = String(userId).trim().toLowerCase()
    const userSockets = roomUserSockets?.get(meeting.room_name)?.get(userKey)
    const isConnected = userSockets && userSockets.size > 0
    if (!isConnected) {
      return res.status(400).json({
        success: false,
        message: 'The selected participant is not currently connected to the meeting.'
      })
    }

    const previousActiveHostId = meeting.active_host_id || meeting.host_id
    const nextActiveHostId = assignmentMode === 'immediate' ? userId : previousActiveHostId
    const updatePayload = {
      assigned_host_id: userId,
      updated_at: new Date().toISOString()
    }
    if (assignmentMode === 'immediate') {
      updatePayload.active_host_id = userId
    }

    const { error: updateErr } = await supabase
      .from('meetings')
      .update(updatePayload)
      .eq('meeting_id', meeting.meeting_id)

    if (updateErr) throw updateErr

    // Sync Stream Video host permissions immediately when mode='immediate' (non-blocking)
    if (assignmentMode === 'immediate') {
      await syncStreamHostTransfer(meeting, previousActiveHostId, userId)
    }

    // Fetch names for socket payload
    const [assignedHostName, originalHostName, activeHostName] = await Promise.all([
      getUserName(userId),
      getUserName(meeting.host_id),
      assignmentMode === 'immediate' ? getUserName(userId) : getUserName(nextActiveHostId)
    ])

    const io = req.app.get('io')
    if (io) {
      io.to(meeting.room_name).emit('host_assigned', {
        originalHostId: meeting.host_id,
        originalHostName: originalHostName || null,
        assignedHostId: userId,
        assignedHostName: assignedHostName || userId,
        activeHostId: nextActiveHostId,
        activeHostName: activeHostName || nextActiveHostId,
        assignmentMode
      })

      if (assignmentMode === 'immediate') {
        io.to(meeting.room_name).emit('active_host_changed', {
          originalHostId: meeting.host_id,
          assignedHostId: userId,
          activeHostId: userId,
          activeHostName: assignedHostName || userId,
          reason: 'immediate_transfer'
        })
      }
    }

    console.log(`[HostController] assignHost: meeting=${meeting.meeting_id} mode=${assignmentMode} assignedHost=${userId} activeHost=${nextActiveHostId} (by user=${req.user.id}).`)

    return res.status(200).json({
      success: true,
      assignment_mode: assignmentMode,
      message: assignmentMode === 'immediate'
        ? `${assignedHostName || userId} is now the Active Host.`
        : `${assignedHostName || userId} has been designated as the next host when you leave.`,
      assigned_host_id: userId,
      assigned_host_name: assignedHostName,
      active_host_id: nextActiveHostId
    })
  } catch (err) {
    console.error('[HostController] assignHost error:', err)
    return res.status(500).json({ success: false, message: 'Server error assigning host.' })
  }
}

/**
 * DELETE /api/meetings/:meetingId/assigned-host
 * Clears the Assigned Host designation.
 * If the Assigned Host was also the Active Host, restores active_host_id to the Original Host.
 * Authorization: ownership — only meeting.host_id may call this.
 */
export const removeAssignedHost = async (req, res) => {
  try {
    const { meetingId } = req.params

    if (!meetingId) {
      return res.status(400).json({ success: false, message: 'meetingId is required.' })
    }

    // Authorization: only the Original Host (host_id) can remove the assignment
    const auth = await authorizeHost(meetingId, req.user.id, 'admin')
    if (!auth.passed) {
      return res.status(auth.status).json({
        success: false,
        code: auth.status === 403 ? 'FORBIDDEN' : auth.status === 404 ? 'NOT_FOUND' : 'ERROR',
        message: auth.message
      })
    }
    const meeting = auth.meeting

    if (!meeting.assigned_host_id) {
      return res.status(400).json({
        success: false,
        message: 'There is no Assigned Host to remove.'
      })
    }

    // Determine whether the Assigned Host was also the Active Host
    const assignedWasActive = meeting.assigned_host_id &&
      String(meeting.assigned_host_id).toLowerCase() === String(meeting.active_host_id || '').toLowerCase()

    // Build the DB update: always clear assigned_host_id.
    // If they were the Active Host, restore active_host_id to the Original Host.
    const updatePayload = {
      assigned_host_id: null,
      updated_at: new Date().toISOString()
    }
    if (assignedWasActive) {
      updatePayload.active_host_id = meeting.host_id
    }

    const { error: updateErr } = await supabase
      .from('meetings')
      .update(updatePayload)
      .eq('meeting_id', meeting.meeting_id)

    if (updateErr) throw updateErr

    const newActiveHostId = assignedWasActive ? meeting.host_id : meeting.active_host_id

    if (assignedWasActive) {
      await syncStreamHostTransfer(meeting, meeting.assigned_host_id, meeting.host_id)
    }

    const io = req.app.get('io')
    if (io) {
      const [newActiveHostName, originalHostName] = await Promise.all([
        getUserName(newActiveHostId),
        getUserName(meeting.host_id)
      ])

      // Emit host_removed so all clients clear assignedHostId
      io.to(meeting.room_name).emit('host_removed', {
        originalHostId: meeting.host_id,
        originalHostName: originalHostName || null,
        activeHostId: newActiveHostId,
        activeHostName: newActiveHostName || null
      })

      // If active host changed, emit active_host_changed so all clients sync permissions immediately
      if (assignedWasActive) {
        io.to(meeting.room_name).emit('active_host_changed', {
          originalHostId: meeting.host_id,
          assignedHostId: null,
          activeHostId: meeting.host_id,
          activeHostName: originalHostName || meeting.host_id
        })
      }
    }

    console.log(`[HostController] removeAssignedHost: meeting=${meeting.meeting_id} clearedAssignedHost=${meeting.assigned_host_id} assignedWasActive=${assignedWasActive} newActiveHostId=${newActiveHostId} (by originalHost=${req.user.id}).`)

    return res.status(200).json({
      success: true,
      message: 'Assigned Host designation has been removed.',
      active_host_id: newActiveHostId
    })
  } catch (err) {
    console.error('[HostController] removeAssignedHost error:', err)
    return res.status(500).json({ success: false, message: 'Server error removing assigned host.' })
  }
}
