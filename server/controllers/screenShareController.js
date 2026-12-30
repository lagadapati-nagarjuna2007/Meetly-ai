/**
 * Server-Authoritative Screen Share Approval Controller
 *
 * Participants may independently control their camera and microphone.
 * ONLY screen sharing requires explicit host approval enforced on the server:
 * - Participants submit a request -> backend verifies meeting membership -> notifies host via Socket.IO.
 * - Host approves/rejects/revokes -> backend verifies host authority via authorizeHost().
 * - On approval, backend grants Stream `screenshare` permission via server SDK.
 * - On rejection/expiry/revocation, backend ensures Stream `screenshare` permission is NOT granted.
 * - Participants cannot approve their own or another participant's request.
 */

import crypto from 'crypto'
import { supabase } from '../config/supabase.js'
import { authorizeHost } from '../utils/authHelper.js'
import {
  isStreamConfigured,
  deriveStreamCallId,
  moderateStreamParticipant
} from '../config/streamVideo.js'

export const SCREEN_SHARE_REQUEST_TTL_MS = 2 * 60 * 1000 // 2 minutes

// Map<meetingId, Map<userId, ScreenShareRequestRecord>>
const screenShareStore = new Map()

let screenShareDeps = {
  supabaseClient: supabase,
  authorizeHostFn: authorizeHost,
  isStreamConfiguredFn: isStreamConfigured,
  deriveCallIdFn: deriveStreamCallId,
  moderateParticipantFn: moderateStreamParticipant,
  nowFn: () => Date.now()
}

export const setScreenShareDeps = (overrides = {}) => {
  screenShareDeps = { ...screenShareDeps, ...overrides }
}

export const resetScreenShareDeps = () => {
  screenShareDeps = {
    supabaseClient: supabase,
    authorizeHostFn: authorizeHost,
    isStreamConfiguredFn: isStreamConfigured,
    deriveCallIdFn: deriveStreamCallId,
    moderateParticipantFn: moderateStreamParticipant,
    nowFn: () => Date.now()
  }
}

export const clearScreenShareStore = (meetingId = null) => {
  if (meetingId) {
    screenShareStore.delete(String(meetingId))
  } else {
    screenShareStore.clear()
  }
}

const getMeetingMap = (meetingId) => {
  const key = String(meetingId)
  if (!screenShareStore.has(key)) {
    screenShareStore.set(key, new Map())
  }
  return screenShareStore.get(key)
}

const isExpired = (record, now) =>
  record && record.status === 'pending' && typeof record.expiresAt === 'number' && now >= record.expiresAt

const pruneExpiredForMeeting = (meetingId, now, io = null, roomName = null) => {
  const map = screenShareStore.get(String(meetingId))
  if (!map) return
  for (const [uid, rec] of map.entries()) {
    if (isExpired(rec, now)) {
      const updated = { ...rec, status: 'expired', updatedAt: now }
      map.set(uid, updated)
      if (io && roomName) {
        io.to(roomName).emit('screen_share_request_updated', updated)
      }
    }
  }
}

const isUserHost = (meeting, userId) => {
  if (!meeting || !userId) return false
  const uid = String(userId).trim().toLowerCase()
  const activeHost = meeting.active_host_id || meeting.host_id
  return (
    (activeHost && String(activeHost).trim().toLowerCase() === uid) ||
    (meeting.host_id && String(meeting.host_id).trim().toLowerCase() === uid)
  )
}

const lookupMeetingByCode = async (meetingCode) => {
  const uppercaseCode = String(meetingCode || '').trim().toUpperCase()
  if (!uppercaseCode) return null
  const { data, error } = await screenShareDeps.supabaseClient
    .from('meetings')
    .select('*')
    .eq('meeting_code', uppercaseCode)
    .maybeSingle()
  if (error || !data || data.is_deleted) return null
  return data
}

const verifyAdmittedParticipant = async (meetingId, userId) => {
  const { data, error } = await screenShareDeps.supabaseClient
    .from('participants')
    .select('participant_id, user_id, participant_status')
    .eq('meeting_id', meetingId)
    .eq('user_id', userId)
    .maybeSingle()
  if (error || !data) return false
  return ['joined', 'active', 'disconnected'].includes(data.participant_status)
}

const syncStreamScreenSharePermission = async (meeting, action, targetUserId) => {
  if (!meeting || !screenShareDeps.isStreamConfiguredFn()) return { synced: false }
  const callId = screenShareDeps.deriveCallIdFn(meeting)
  if (!callId) return { synced: false }
  return screenShareDeps.moderateParticipantFn({
    callId,
    action,
    targetUserId
  })
}

/**
 * POST /api/meetings/security/screen-share/request
 * Authenticated admitted participant requests permission to share their screen.
 * Never trusts client-supplied userId, role, isHost, or approved flags.
 */
export const requestScreenShare = async (req, res) => {
  try {
    const meetingCode = req.body?.meetingCode
    if (!meetingCode || !String(meetingCode).trim()) {
      return res.status(400).json({ success: false, code: 'BAD_REQUEST', message: 'meetingCode is required.' })
    }

    const userId = req.user?.id
    if (!userId) {
      return res.status(401).json({ success: false, code: 'UNAUTHORIZED', message: 'Authentication required.' })
    }

    const meeting = await lookupMeetingByCode(meetingCode)
    if (!meeting) {
      return res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Meeting not found.' })
    }
    if (meeting.meeting_status === 'Ended') {
      return res.status(410).json({ success: false, code: 'MEETING_ENDED', message: 'This meeting has ended.' })
    }

    // Host never needs approval to share their screen
    if (isUserHost(meeting, userId)) {
      return res.status(200).json({
        success: true,
        status: 'approved',
        isHost: true,
        message: 'Host is authorized to share screen directly.'
      })
    }

    const isAdmitted = await verifyAdmittedParticipant(meeting.meeting_id, userId)
    if (!isAdmitted) {
      return res.status(403).json({
        success: false,
        code: 'FORBIDDEN',
        message: 'Only admitted participants of this meeting may request screen sharing.'
      })
    }

    const now = screenShareDeps.nowFn()
    const io = req.app?.get?.('io')
    pruneExpiredForMeeting(meeting.meeting_id, now, io, meeting.room_name)

    const map = getMeetingMap(meeting.meeting_id)
    const existing = map.get(String(userId))

    if (existing && existing.status === 'pending') {
      return res.status(409).json({
        success: false,
        code: 'DUPLICATE_REQUEST',
        message: 'You already have a pending screen-sharing request.',
        request: existing
      })
    }

    if (existing && existing.status === 'approved') {
      return res.status(200).json({
        success: true,
        status: 'approved',
        request: existing,
        message: 'Screen sharing is already approved.'
      })
    }

    const record = {
      requestId: crypto.randomUUID(),
      meetingId: meeting.meeting_id,
      meetingCode: meeting.meeting_code,
      userId: String(userId),
      userName: req.user?.name || req.user?.full_name || req.user?.email || 'Participant',
      status: 'pending',
      createdAt: now,
      updatedAt: now,
      expiresAt: now + SCREEN_SHARE_REQUEST_TTL_MS
    }

    map.set(String(userId), record)

    if (io && meeting.room_name) {
      io.to(meeting.room_name).emit('screen_share_request_created', record)
    }

    return res.status(201).json({
      success: true,
      status: 'pending',
      request: record,
      message: 'Screen-sharing request sent to host.'
    })
  } catch (err) {
    console.error('[ScreenShare] request error:', err?.message)
    return res.status(500).json({ success: false, code: 'SERVER_ERROR', message: 'Failed to submit screen-sharing request.' })
  }
}

/**
 * POST /api/meetings/security/screen-share/cancel
 * Requesting participant cancels their own pending request.
 */
export const cancelScreenShareRequest = async (req, res) => {
  try {
    const meetingCode = req.body?.meetingCode
    if (!meetingCode || !String(meetingCode).trim()) {
      return res.status(400).json({ success: false, code: 'BAD_REQUEST', message: 'meetingCode is required.' })
    }
    const userId = req.user?.id
    const meeting = await lookupMeetingByCode(meetingCode)
    if (!meeting) {
      return res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Meeting not found.' })
    }

    const map = screenShareStore.get(String(meeting.meeting_id))
    const existing = map?.get(String(userId))
    if (!existing || existing.status !== 'pending') {
      return res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'No pending screen-sharing request found.' })
    }

    const updated = { ...existing, status: 'cancelled', updatedAt: screenShareDeps.nowFn() }
    map.set(String(userId), updated)

    const io = req.app?.get?.('io')
    if (io && meeting.room_name) {
      io.to(meeting.room_name).emit('screen_share_request_updated', updated)
    }

    return res.status(200).json({ success: true, status: 'cancelled', request: updated })
  } catch (err) {
    console.error('[ScreenShare] cancel error:', err?.message)
    return res.status(500).json({ success: false, code: 'SERVER_ERROR', message: 'Failed to cancel screen-sharing request.' })
  }
}

/**
 * POST /api/meetings/security/screen-share/approve
 * Host-only: approves a pending screen-share request and grants Stream `screenshare` permission.
 */
export const approveScreenShareRequest = async (req, res) => {
  try {
    const { meetingCode, targetUserId } = req.body || {}
    if (!meetingCode || !targetUserId) {
      return res.status(400).json({
        success: false,
        code: 'BAD_REQUEST',
        message: 'meetingCode and targetUserId are required.'
      })
    }

    const uppercaseCode = String(meetingCode).trim().toUpperCase()
    const auth = await screenShareDeps.authorizeHostFn(uppercaseCode, req.user.id)
    if (!auth.passed) {
      return res.status(auth.status || 403).json({
        success: false,
        code: 'FORBIDDEN',
        message: auth.message || 'Only the meeting host can approve screen-sharing requests.'
      })
    }

    const meeting = auth.meeting
    const now = screenShareDeps.nowFn()
    const io = req.app?.get?.('io')
    pruneExpiredForMeeting(meeting.meeting_id, now, io, meeting.room_name)

    const map = screenShareStore.get(String(meeting.meeting_id))
    const existing = map?.get(String(targetUserId))
    if (!existing || existing.meetingId !== meeting.meeting_id) {
      return res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Screen-sharing request not found.' })
    }
    if (existing.status === 'expired') {
      return res.status(410).json({ success: false, code: 'EXPIRED', message: 'Screen-sharing request has expired.' })
    }
    if (existing.status !== 'pending') {
      return res.status(409).json({
        success: false,
        code: 'INVALID_STATE',
        message: `Cannot approve request in status "${existing.status}".`
      })
    }

    await syncStreamScreenSharePermission(meeting, 'grant-screenshare', String(targetUserId))

    const updated = {
      ...existing,
      status: 'approved',
      decidedBy: String(req.user.id),
      updatedAt: now
    }
    map.set(String(targetUserId), updated)

    if (io && meeting.room_name) {
      io.to(meeting.room_name).emit('screen_share_request_updated', updated)
    }

    return res.status(200).json({ success: true, status: 'approved', request: updated })
  } catch (err) {
    console.error('[ScreenShare] approve error:', err?.message)
    return res.status(500).json({ success: false, code: 'SERVER_ERROR', message: 'Failed to approve screen-sharing request.' })
  }
}

/**
 * POST /api/meetings/security/screen-share/reject
 * Host-only: rejects a pending screen-share request.
 */
export const rejectScreenShareRequest = async (req, res) => {
  try {
    const { meetingCode, targetUserId } = req.body || {}
    if (!meetingCode || !targetUserId) {
      return res.status(400).json({
        success: false,
        code: 'BAD_REQUEST',
        message: 'meetingCode and targetUserId are required.'
      })
    }

    const uppercaseCode = String(meetingCode).trim().toUpperCase()
    const auth = await screenShareDeps.authorizeHostFn(uppercaseCode, req.user.id)
    if (!auth.passed) {
      return res.status(auth.status || 403).json({
        success: false,
        code: 'FORBIDDEN',
        message: auth.message || 'Only the meeting host can reject screen-sharing requests.'
      })
    }

    const meeting = auth.meeting
    const map = screenShareStore.get(String(meeting.meeting_id))
    const existing = map?.get(String(targetUserId))
    if (!existing || existing.meetingId !== meeting.meeting_id) {
      return res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Screen-sharing request not found.' })
    }

    const updated = {
      ...existing,
      status: 'rejected',
      decidedBy: String(req.user.id),
      updatedAt: screenShareDeps.nowFn()
    }
    map.set(String(targetUserId), updated)

    const io = req.app?.get?.('io')
    if (io && meeting.room_name) {
      io.to(meeting.room_name).emit('screen_share_request_updated', updated)
    }

    return res.status(200).json({ success: true, status: 'rejected', request: updated })
  } catch (err) {
    console.error('[ScreenShare] reject error:', err?.message)
    return res.status(500).json({ success: false, code: 'SERVER_ERROR', message: 'Failed to reject screen-sharing request.' })
  }
}

/**
 * POST /api/meetings/security/screen-share/revoke
 * Host revokes any participant's screen-sharing approval, OR a participant releases their own.
 */
export const revokeScreenSharePermission = async (req, res) => {
  try {
    const { meetingCode, targetUserId } = req.body || {}
    if (!meetingCode) {
      return res.status(400).json({ success: false, code: 'BAD_REQUEST', message: 'meetingCode is required.' })
    }

    const effectiveTarget = targetUserId ? String(targetUserId) : String(req.user.id)
    const isSelfRelease = effectiveTarget === String(req.user.id)
    const uppercaseCode = String(meetingCode).trim().toUpperCase()

    let meeting = null
    if (!isSelfRelease) {
      const auth = await screenShareDeps.authorizeHostFn(uppercaseCode, req.user.id)
      if (!auth.passed) {
        return res.status(auth.status || 403).json({
          success: false,
          code: 'FORBIDDEN',
          message: auth.message || 'Only the meeting host can revoke another participant’s screen sharing.'
        })
      }
      meeting = auth.meeting
    } else {
      meeting = await lookupMeetingByCode(uppercaseCode)
      if (!meeting) {
        return res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Meeting not found.' })
      }
    }

    await syncStreamScreenSharePermission(meeting, 'revoke-screenshare', effectiveTarget)

    const map = screenShareStore.get(String(meeting.meeting_id))
    const existing = map?.get(effectiveTarget)
    const updated = {
      ...(existing || {
        requestId: null,
        meetingId: meeting.meeting_id,
        meetingCode: meeting.meeting_code,
        userId: effectiveTarget
      }),
      status: 'revoked',
      decidedBy: String(req.user.id),
      updatedAt: screenShareDeps.nowFn()
    }
    if (map) {
      map.set(effectiveTarget, updated)
    }

    const io = req.app?.get?.('io')
    if (io && meeting.room_name) {
      io.to(meeting.room_name).emit('screen_share_request_updated', updated)
    }

    return res.status(200).json({ success: true, status: 'revoked', request: updated })
  } catch (err) {
    console.error('[ScreenShare] revoke error:', err?.message)
    return res.status(500).json({ success: false, code: 'SERVER_ERROR', message: 'Failed to revoke screen-sharing permission.' })
  }
}

/**
 * POST /api/meetings/security/screen-share/verify
 * Verifies server-side that the authenticated user is allowed to start screen sharing.
 */
export const verifyScreenShareAuthorization = async (req, res) => {
  try {
    const meetingCode = req.body?.meetingCode
    if (!meetingCode) {
      return res.status(400).json({ success: false, code: 'BAD_REQUEST', message: 'meetingCode is required.' })
    }

    const meeting = await lookupMeetingByCode(meetingCode)
    if (!meeting) {
      return res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Meeting not found.' })
    }

    if (isUserHost(meeting, req.user.id)) {
      return res.status(200).json({ success: true, authorized: true, isHost: true })
    }

    const map = screenShareStore.get(String(meeting.meeting_id))
    const existing = map?.get(String(req.user.id))
    if (existing && existing.meetingId === meeting.meeting_id && existing.status === 'approved') {
      return res.status(200).json({ success: true, authorized: true, isHost: false })
    }

    return res.status(403).json({
      success: false,
      authorized: false,
      code: 'SCREEN_SHARE_APPROVAL_REQUIRED',
      message: 'Host approval is required before starting screen sharing.'
    })
  } catch (err) {
    console.error('[ScreenShare] verify error:', err?.message)
    return res.status(500).json({ success: false, code: 'SERVER_ERROR', message: 'Failed to verify screen-share authorization.' })
  }
}

/**
 * GET /api/meetings/security/screen-share/status/:meetingCode
 * Returns caller's status; hosts also receive all pending and approved requests.
 */
export const getScreenShareStatus = async (req, res) => {
  try {
    const meetingCode = req.params?.meetingCode
    const meeting = await lookupMeetingByCode(meetingCode)
    if (!meeting) {
      return res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Meeting not found.' })
    }

    const now = screenShareDeps.nowFn()
    const io = req.app?.get?.('io')
    pruneExpiredForMeeting(meeting.meeting_id, now, io, meeting.room_name)

    const map = screenShareStore.get(String(meeting.meeting_id))
    const myRequest = map?.get(String(req.user.id)) || null
    const host = isUserHost(meeting, req.user.id)

    if (!host) {
      return res.status(200).json({
        success: true,
        isHost: false,
        myStatus: myRequest?.status || 'none',
        myRequest
      })
    }

    const all = map ? Array.from(map.values()) : []
    return res.status(200).json({
      success: true,
      isHost: true,
      pendingRequests: all.filter((r) => r.status === 'pending'),
      approvedParticipants: all.filter((r) => r.status === 'approved')
    })
  } catch (err) {
    console.error('[ScreenShare] status error:', err?.message)
    return res.status(500).json({ success: false, code: 'SERVER_ERROR', message: 'Failed to load screen-sharing status.' })
  }
}
