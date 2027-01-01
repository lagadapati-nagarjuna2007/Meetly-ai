import crypto from 'crypto'
import bcrypt from 'bcrypt'
import { supabase } from '../config/supabase.js'
import { clearMeetingCounters, cleanupLingeringQuotas } from '../services/aiChat.service.js'
import { clearMeetingChat } from '../services/meetingChatService.js'
import { scheduleCleanup, cancelCleanup } from '../services/meetingCleanup.js'
import { scheduleMeetingExpiration, cancelMeetingExpiration, expireMeetingNow } from '../services/meetingExpiration.service.js'
import { authorizeHost } from '../utils/authHelper.js'
import {
  isMuteAllEnabled,
  isActiveMeetingHost,
  reconcileMuteAllForParticipant
} from './securityController.js'
import * as b2Service from '../services/b2Service.js'
import { formatDuration, calculateAttendancePercentage } from '../utils/durationHelper.js'
import {
  isStreamConfigured,
  deriveStreamCallId,
  upsertStreamUser,
  addStreamCallMember,
  getStreamClient,
  moderateStreamParticipant,
  transferStreamHostPermissions,
  STREAM_CALL_TYPE
} from '../config/streamVideo.js'

export const defaultCreateHostCall = async ({ callId, hostUserId, hostName = null, options = {} }) => {
  const client = options.client || getStreamClient(options)
  const upsertUser = options.upsertUser || upsertStreamUser

  // Ensure the host user record exists in Stream before creating a call with them as a member
  const userPayload = { id: hostUserId }
  if (typeof hostName === 'string' && hostName.trim()) {
    userPayload.name = hostName.trim()
  }
  await upsertUser(userPayload, { client })

  const call = client.video.call(STREAM_CALL_TYPE, callId)
  if (typeof call.getOrCreate === 'function') {
    await call.getOrCreate({
      data: {
        created_by_id: hostUserId,
        members: [{ user_id: hostUserId, role: 'host' }]
      }
    })
  }
  return { synced: true, callId }
}

// Pluggable Stream meeting service reference for dependency injection / testing
let streamMeetingService = {
  isConfigured: isStreamConfigured,
  deriveCallId: deriveStreamCallId,
  createHostCall: defaultCreateHostCall,
  addMember: addStreamCallMember,
  moderateParticipant: moderateStreamParticipant,
  transferHostPermissions: transferStreamHostPermissions
}

export const setStreamMeetingService = (service) => {
  streamMeetingService = { ...streamMeetingService, ...service }
}

export const resetStreamMeetingService = () => {
  streamMeetingService = {
    isConfigured: isStreamConfigured,
    deriveCallId: deriveStreamCallId,
    createHostCall: defaultCreateHostCall,
    addMember: addStreamCallMember,
    moderateParticipant: moderateStreamParticipant,
    transferHostPermissions: transferStreamHostPermissions
  }
}

// In-flight meeting creation tracking to prevent duplicate creation on concurrent double-clicks / retries
const inFlightMeetingCreations = new Set()

// In-flight transcript chunk deduplication keyed by `${meetingId}:${clientChunkId}`
const inFlightTranscriptChunks = new Map()

// Helper to detect schema cache or column-not-found errors during migrations
const isColumnNotFoundError = (err, columnName) => {
  if (!err) return false
  const msg = (err.message || '').toLowerCase()
  return (
    err.code === 'PGRST204' ||
    err.code === '42703' ||
    (columnName && msg.includes(columnName.toLowerCase()))
  )
}

// UUID validation helper
const isUuid = (val) => {
  if (!val) return false
  return /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(val)
}

// Clean up stale meetings and orphaned participant records for a user.
// This ensures that abandoned meetings never permanently block meeting creation.
const cleanupStaleMeetings = async (userId, isCreateIntent = false, targetMeetingId = null) => {
  const now = new Date()
  const threeMinutesAgo = new Date(now.getTime() - 3 * 60 * 1000).toISOString()

  try {
    // 1. Expire 'Waiting' meetings created > 3 minutes ago
    const { data: expiredWaiting } = await supabase
      .from('meetings')
      .select('meeting_id, room_name')
      .eq('host_id', userId)
      .eq('meeting_status', 'Waiting')
      .eq('is_deleted', false)
      .lt('created_at', threeMinutesAgo)

    if (expiredWaiting && expiredWaiting.length > 0) {
      for (const m of expiredWaiting) {
        console.log(`
[Meeting End Debug]
MeetingId: ${m.meeting_id}
MeetingCode: N/A (Expired Waiting)
AuthenticatedUserId: ${userId}
HostId: ${userId}
Trigger: cleanupStaleMeetings Expire Waiting (>3 mins)
ActiveSocketCount: N/A
HostSocketPresent: N/A
ActiveParticipantCount: 0
HostParticipantStatus: N/A
MeetingStatus: Waiting
Stack/Caller: cleanupStaleMeetings Part 1
`)
        console.log(`[Cleanup] Waiting meeting ${m.meeting_id} expired.`)
        await supabase
          .from('meetings')
          .update({
            meeting_status: 'Ended',
            ended_at: now.toISOString(),
            updated_at: now.toISOString(),
            mute_all_enabled: false,
            mute_all_locked_by: null,
            mute_all_updated_at: now.toISOString()
          })
          .eq('meeting_id', m.meeting_id)

        await supabase
          .from('participants')
          .update({ participant_status: 'left', left_at: now.toISOString() })
          .eq('meeting_id', m.meeting_id)
          .in('participant_status', ['joined', 'active', 'disconnected'])

        if (m.room_name) {
          clearMeetingChat(m.room_name)
        }
      }
    }

    // 2. Fix orphaned participant records: status is 'joined' or 'disconnected' but meeting is already 'Ended' or 'Locked'
    const { data: orphanedParticipants } = await supabase
      .from('participants')
      .select('participant_id, meeting_id, meetings(meeting_status)')
      .eq('user_id', userId)
      .in('participant_status', ['joined', 'disconnected'])

    if (orphanedParticipants && orphanedParticipants.length > 0) {
      for (const p of orphanedParticipants) {
        if (!p.meetings || p.meetings.meeting_status === 'Ended' || p.meetings.meeting_status === 'Locked') {
          console.log(`[Cleanup] Participant ${p.participant_id} marked left.`)
          await supabase
            .from('participants')
            .update({ participant_status: 'left', left_at: now.toISOString() })
            .eq('participant_id', p.participant_id)
        }
      }
    }

    // 3. Clean up any abandoned joined participant records in existing Active/Waiting meetings.
    // If the user has isCreateIntent = true (creating a new meeting) OR they are joining a DIFFERENT meeting (targetMeetingId is set),
    // we release their seat in other active meetings.
    if (isCreateIntent || targetMeetingId) {
      const { data: activeJoined } = await supabase
        .from('participants')
        .select('participant_id, meeting_id, meetings(meeting_id, host_id, meeting_status, meeting_code, room_name)')
        .eq('user_id', userId)
        .in('participant_status', ['joined', 'disconnected'])

      if (activeJoined && activeJoined.length > 0) {
        for (const p of activeJoined) {
          // If we are joining a specific meeting, do not clear the participant record for that meeting
          if (targetMeetingId && p.meeting_id === targetMeetingId) {
            continue
          }

          if (p.meetings && (p.meetings.meeting_status === 'Active' || p.meetings.meeting_status === 'Waiting')) {
            console.log(`[Cleanup] Releasing seat for user ${userId} in meeting ${p.meeting_id} (Code: ${p.meetings.meeting_code}). Marking as left.`)
            await supabase
              .from('participants')
              .update({ participant_status: 'left', left_at: now.toISOString() })
              .eq('participant_id', p.participant_id)

            // Check remaining joined participants in that meeting
            const { data: remaining } = await supabase
              .from('participants')
              .select('participant_id')
              .eq('meeting_id', p.meeting_id)
              .eq('participant_status', 'joined')

            if (!remaining || remaining.length === 0) {
              console.log(`
[Meeting End Debug]
MeetingId: ${p.meeting_id}
MeetingCode: ${p.meetings?.meeting_code || 'N/A'}
AuthenticatedUserId: ${userId}
HostId: ${p.meetings?.host_id}
Trigger: cleanupStaleMeetings release seat (No active participants)
ActiveSocketCount: N/A
HostSocketPresent: N/A
ActiveParticipantCount: 0
HostParticipantStatus: N/A
MeetingStatus: ${p.meetings?.meeting_status}
Stack/Caller: cleanupStaleMeetings Part 3 (release seat)
`)
              console.log(`[Cleanup] Meeting ${p.meeting_id} ended because no active participants.`)
              await supabase
                .from('meetings')
                .update({
                  meeting_status: 'Ended',
                  ended_at: now.toISOString(),
                  updated_at: now.toISOString(),
                  mute_all_enabled: false,
                  mute_all_locked_by: null,
                  mute_all_updated_at: now.toISOString()
                })
                .eq('meeting_id', p.meeting_id)

              if (p.meetings?.room_name) {
                clearMeetingChat(p.meetings.room_name)
              }
            }
          }
        }
      }
    }
  } catch (err) {
    console.error('[Cleanup Error] Error running cleanupStaleMeetings:', err)
  }
}

// Check if a user is currently in an active meeting.
// Returns meeting_id ONLY if participant_status='joined' AND meeting_status='Active'.
const getUserActiveMeetingId = async (userId, excludeMeetingId = null) => {
  try {
    const { data: activeParticipants, error } = await supabase
      .from('participants')
      .select('meeting_id, participant_id, meetings!inner(meeting_status, is_deleted)')
      .eq('user_id', userId)
      .eq('participant_status', 'joined')
      .eq('meetings.meeting_status', 'Active')
      .eq('meetings.is_deleted', false)

    if (error) {
      console.error('[Validation Error] Checking active meeting status failed:', error)
      return null
    }

    if (!activeParticipants || activeParticipants.length === 0) {
      console.log(`[Validation Debug] User ${userId}: no 'joined' participant records found in active meetings. User is free.`)
      return null
    }

    const active = activeParticipants[0]

    // If the active meeting is the one we want to exclude (e.g. re-joining), do not block
    if (excludeMeetingId && active.meeting_id === excludeMeetingId) {
      console.log(`[Validation Debug] User ${userId} is already in the target meeting ${excludeMeetingId}. Re-join allowed.`)
      return null
    }

    console.log(`[Validation Block] User ${userId} IS in active meeting ${active.meeting_id}. Blocking.`)
    return active.meeting_id
  } catch (err) {
    console.error('[Validation Error] Unexpected error in getUserActiveMeetingId:', err)
    return null
  }
}

// Helper to generate a unique 8-character uppercase alphanumeric code
const generateUniqueMeetingCode = async () => {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
  let attempts = 0
  while (attempts < 10) {
    let code = ''
    for (let i = 0; i < 8; i++) {
      code += chars.charAt(crypto.randomInt(0, chars.length))
    }
    const { data: existing } = await supabase
      .from('meetings')
      .select('meeting_id')
      .eq('meeting_code', code)
      .maybeSingle()

    if (!existing) return code
    attempts++
  }
  throw new Error('Could not generate a unique meeting code. Please try again.')
}

// 1. CREATE MEETING
// Atomic operation: Cleanup -> Validate -> Create Meeting (Waiting) -> Insert Host Participant -> Generate Token -> Return
export const createMeeting = async (req, res) => {
  let createdMeetingId = null

  try {
    const { meetingTitle, meetingType, meetingPassword, enableAiAnalyzer, enableAiAttendance, durationMinutes } = req.body

    if (!meetingTitle || !meetingTitle.trim()) {
      return res.status(400).json({ message: 'Meeting title is required.' })
    }

    const duration = Number(durationMinutes)
    if (!durationMinutes || isNaN(duration) || ![5, 15, 30, 40].includes(duration)) {
      return res.status(400).json({ message: 'Meeting duration is required and must be 5, 15, 30, or 40 minutes.' })
    }

    const type = meetingType || 'public'
    if (!['public', 'private'].includes(type)) {
      return res.status(400).json({ message: 'Invalid meeting type.' })
    }

    // Concurrency lock: Prevent duplicate meeting creation on rapid double-clicks / retries
    if (inFlightMeetingCreations.has(req.user.id)) {
      return res.status(409).json({ message: 'Meeting creation is already in progress. Please wait.' })
    }
    inFlightMeetingCreations.add(req.user.id)

    console.log(`[Create Meeting] User ${req.user.id} requested new meeting: "${meetingTitle.trim()}" (Duration: ${duration}m)`)

    // Step 1: Clean up stale meetings for this user with isCreateIntent = true
    await cleanupStaleMeetings(req.user.id, true)

    // Step 2: Validate user is NOT already in an ACTIVE meeting
    const activeMeetingId = await getUserActiveMeetingId(req.user.id)
    if (activeMeetingId) {
      console.log(`[Create Block] User ${req.user.id} is already active in meeting ${activeMeetingId}`)
      return res.status(400).json({ message: 'You are already in an active meeting.' })
    }

    // Step 3: Generate meeting code & room name
    const code = await generateUniqueMeetingCode()
    const roomName = crypto.randomUUID()

    let passwordHash = null
    if (type === 'private' && meetingPassword) {
      passwordHash = await bcrypt.hash(meetingPassword, 10)
    }

    // Fetch latest user profile from DB as authoritative source for host display name
    const { data: currentUserRecord } = await supabase
      .from('users')
      .select('full_name, email')
      .eq('id', req.user.id)
      .maybeSingle()

    const displayName = currentUserRecord?.full_name?.trim() || req.user.full_name || req.user.name || 'Anonymous'

    // Step 4: Insert meeting into DB with status 'Waiting' (Host created, waiting for connect)
    console.log(`[HOST CREATE DEBUG]\nhost_id: ${req.user.id}\nactive_host_id: ${req.user.id}`)

    const meetingPayload = {
      meeting_code: code,
      room_name: roomName,
      meeting_title: meetingTitle.trim(),
      host_id: req.user.id,
      meeting_status: 'Waiting',
      is_deleted: false,
      meeting_password_hash: passwordHash,
      meeting_type: type,
      duration_minutes: duration,
      extension_count: 0,
      extension_used: false,
      enable_ai_analyzer: !!enableAiAnalyzer,
      enable_ai_attendance: !!enableAiAttendance,
      auto_admit: true,
      active_host_id: req.user.id,
      assigned_host_id: null
    }

    let { data: meeting, error: meetingErr } = await supabase
      .from('meetings')
      .insert([meetingPayload])
      .select()
      .single()

    if (meetingErr) {
      console.error('[Create Error] Failed to insert meeting into DB:', meetingErr)
      throw meetingErr
    }

    console.log(`[HOST CREATE RESULT]\nhost_id: ${meeting?.host_id}\nactive_host_id: ${meeting?.active_host_id}`)

    createdMeetingId = meeting.meeting_id
    console.log(`[Create Success] Inserted meeting ${code} (${createdMeetingId}) with status 'Waiting'`)

    // Step 5: Insert Host as first participant with status 'joined'
    const hostPartPayload = {
      meeting_id: createdMeetingId,
      user_id: req.user.id,
      role: 'host',
      participant_status: 'joined',
      joined_at: new Date().toISOString()
    }

    let { error: partErr } = await supabase
      .from('participants')
      .insert([hostPartPayload])

    if (partErr) {
      console.error('[Create Error] Participant insertion failed, triggering rollback:', partErr)
      await supabase.from('meetings').delete().eq('meeting_id', createdMeetingId)
      throw partErr
    }

    // Provision Stream Video call server-side for the host (non-blocking; POST /api/stream/session also ensures idempotently)
    if (streamMeetingService.isConfigured()) {
      const streamCallId = streamMeetingService.deriveCallId(meeting)
      if (streamCallId && typeof streamMeetingService.createHostCall === 'function') {
        try {
          await streamMeetingService.createHostCall({ callId: streamCallId, hostUserId: req.user.id })
          console.log(`[Stream Video] Provisioned call ${streamCallId} for host ${req.user.id}`)
        } catch (streamCreateErr) {
          console.warn(`[Stream Video] Call provisioning warning for ${streamCallId}:`, streamCreateErr?.code || streamCreateErr?.message)
        }
      }
    }

    // Structured Audit Logging
    const timestamp = new Date().toISOString()
    console.log(`[Audit Log] Action: Meeting Created | Timestamp: ${timestamp} | MeetingCode: ${code} | HostId: ${req.user.id}`)

    return res.status(200).json({
      message: 'Meeting created successfully.',
      meetingId: createdMeetingId,
      meetingCode: code,
      roomName,
      meeting
    })
  } catch (err) {
    console.error('Create meeting error:', err)
    if (createdMeetingId) {
      try {
        await supabase.from('participants').delete().eq('meeting_id', createdMeetingId)
        await supabase.from('meetings').delete().eq('meeting_id', createdMeetingId)
      } catch (rbErr) {
        console.error('Rollback error:', rbErr)
      }
    }
    return res.status(500).json({ message: err.message || 'Server error during meeting creation.' })
  } finally {
    inFlightMeetingCreations.delete(req.user.id)
  }
}

// 2. JOIN MEETING
// Idempotent join: Upsert participant -> Issue Cloudflare RealtimeKit Token -> Return
export const joinMeeting = async (req, res) => {
  try {
    const { meetingCode, password, deviceFingerprint, fingerprint: bodyFingerprint } = req.body

    if (!meetingCode || !meetingCode.trim()) {
      return res.status(400).json({ message: 'Meeting code is required.' })
    }

    const uppercaseCode = meetingCode.trim().toUpperCase()
    const fingerprint = (deviceFingerprint || bodyFingerprint || '').trim()

    console.log(`[Join Meeting] User ${req.user.id} joining code: ${uppercaseCode} | fingerprint: ${fingerprint}`)

    // Fetch meeting by code
    const { data: meeting, error: fetchErr } = await supabase
      .from('meetings')
      .select('*')
      .eq('meeting_code', uppercaseCode)
      .eq('is_deleted', false)
      .maybeSingle()

    if (fetchErr) throw fetchErr

    if (!meeting) {
      return res.status(404).json({ message: 'Meeting not found.' })
    }

    if (meeting.meeting_status === 'Ended') {
      console.log('[Meeting Validation] Join rejected. Meeting already ended.')
      return res.status(410).json({ success: false, message: 'This meeting has already ended.' })
    }

    if (meeting.meeting_status === 'Locked') {
      return res.status(400).json({ message: 'Meeting is locked by the host.' })
    }

    // Validate browser fingerprint format
    const isValidFingerprint = typeof fingerprint === 'string' && /^[a-zA-Z0-9_-]{8,64}$/.test(fingerprint)
    if (!isValidFingerprint) {
      return res.status(400).json({
        success: false,
        message: 'A valid browser device fingerprint is required to join this meeting.'
      })
    }

    // Step 1: Clean up stale state before checking
    await cleanupStaleMeetings(req.user.id, false, meeting.meeting_id)

    // Step 2: Block only if user is in a DIFFERENT active meeting
    const activeMeetingId = await getUserActiveMeetingId(req.user.id, meeting.meeting_id)
    if (activeMeetingId) {
      console.log(`[Join Block] User ${req.user.id} blocked: active in meeting ${activeMeetingId}`)
      return res.status(400).json({ message: 'You are already in a meeting.' })
    }

    // Step 3: Password verification for private meetings
    if (meeting.meeting_type === 'private') {
      if (!password) {
        return res.status(401).json({ message: 'Password is required to join this private meeting.' })
      }
      const isMatch = await bcrypt.compare(password, meeting.meeting_password_hash || '')
      if (!isMatch) {
        return res.status(400).json({ message: 'Incorrect password.' })
      }
    }

    const isHost = String(meeting.host_id).trim().toLowerCase() === String(req.user.id).trim().toLowerCase()
    const role = isHost ? 'host' : 'participant'

    console.log(`[AUTH DEBUG]\nemail: ${req.user.email}\nuserId: ${req.user.id}\nmeetingCode: ${uppercaseCode}\nisHost: ${isHost}`)

    // Step 3.5: Handle Waiting Room / Auto Admit Setting
    // Use !== true so that null/undefined (DB default) is also treated as "waiting room required"
    // Only skip the waiting room when auto_admit is explicitly true
    if (meeting.auto_admit !== true && !isHost) {
      // Check if user is already joined (to handle reconnects / refreshes)
      const { data: currentPart } = await supabase
        .from('participants')
        .select('participant_status, joined_at')
        .eq('meeting_id', meeting.meeting_id)
        .eq('user_id', req.user.id)
        .maybeSingle()

      // The rejoin exception satisfies: participant row exists and status is joined or disconnected
      const isApprovedRejoin = currentPart && (currentPart.participant_status === 'joined' || currentPart.participant_status === 'disconnected')

      if (!isApprovedRejoin) {
        // Handle in-flight or stale 'enrolling' state
        if (currentPart && currentPart.participant_status === 'enrolling') {
          const isStale = currentPart.joined_at && (Date.now() - new Date(currentPart.joined_at).getTime() > 30000)
          if (isStale) {
            // Clean up stale enrolling record so user can re-request admission cleanly
            await supabase
              .from('participants')
              .delete()
              .eq('meeting_id', meeting.meeting_id)
              .eq('user_id', req.user.id)
              .eq('participant_status', 'enrolling')
          } else {
            return res.status(200).json({
              success: true,
              status: 'waiting',
              message: 'Admission is currently in progress.'
            })
          }
        }

        // Step 3.5.1: Atomic Waiting-Room Request Creation under Transaction Advisory Lock
        const { data: joinReqData, error: joinReqErr } = await supabase
          .rpc('create_join_request_tx', {
            p_meeting_code: uppercaseCode,
            p_user_id: req.user.id,
            p_device_fingerprint: fingerprint
          })

        if (joinReqErr) {
          console.error('[Security] create_join_request_tx failed:', joinReqErr.message)
          if (joinReqErr.message?.includes('banned')) {
            return res.status(403).json({
              success: false,
              message: 'This device has been blocked by the meeting host.'
            })
          }
          if (joinReqErr.message?.includes('removed')) {
            return res.status(403).json({
              success: false,
              message: 'You have been removed from this meeting by the host.'
            })
          }
          if (joinReqErr.message?.includes('already admitted')) {
            return res.status(409).json({
              success: false,
              code: 'ALREADY_ADMITTED',
              message: 'You have already been admitted to this meeting.'
            })
          }
          if (joinReqErr.message?.includes('fingerprint changed concurrently')) {
            return res.status(409).json({
              success: false,
              code: 'CONCURRENCY_CONFLICT',
              message: 'Device fingerprint changed during request creation. Please retry.'
            })
          }
          if (joinReqErr.message?.includes('ended')) {
            return res.status(400).json({
              success: false,
              message: 'This meeting has already ended.'
            })
          }
          return res.status(400).json({
            success: false,
            message: joinReqErr.message || 'Failed to submit join request.'
          })
        }

        const isDuplicate = Boolean(joinReqData?.is_duplicate)
        if (isDuplicate) {
          console.log(`[Security] Duplicate join request blocked for user ${req.user.id}`)
          return res.status(200).json({
            success: true,
            status: 'waiting',
            message: 'Your join request is already waiting for host approval.'
          })
        }

        // Structured Audit Logging
        const reqTimestamp = new Date().toISOString()
        console.log(`[Audit Log] Action: Waiting Request Created | Timestamp: ${reqTimestamp} | MeetingCode: ${uppercaseCode} | ParticipantId: ${req.user.id}`)

        // Notify Host immediately using Socket.IO
        const io = req.app.get('io')
        if (io) {
          console.log(`[Security] Emitting waiting_list_updated for request from user ${req.user.id}`)
          io.to(meeting.room_name).emit('waiting_list_updated')
        }

        return res.status(200).json({
          success: true,
          status: 'waiting',
          message: 'Waiting for host approval.'
        })
      }
    }

    // Step 4: Atomic Participant Admission under Transaction Advisory Lock
    const { data: admitData, error: admitErr } = await supabase
      .rpc('auto_admit_participant_tx', {
        p_meeting_code: uppercaseCode,
        p_user_id: req.user.id,
        p_device_fingerprint: fingerprint,
        p_role: role
      })

    if (admitErr) {
      console.error('[Security] auto_admit_participant_tx failed:', admitErr.message)
      if (admitErr.message?.includes('banned')) {
        return res.status(403).json({
          success: false,
          message: 'This device has been blocked by the meeting host.'
        })
      }
      if (admitErr.message?.includes('removed')) {
        return res.status(403).json({
          success: false,
          message: 'You have been removed from this meeting by the host.'
        })
      }
      if (admitErr.message?.includes('ended')) {
        return res.status(400).json({
          success: false,
          message: 'This meeting has already ended.'
        })
      }
      if (admitErr.message?.includes('fingerprint changed concurrently')) {
        return res.status(409).json({
          success: false,
          code: 'CONCURRENCY_CONFLICT',
          message: 'Device fingerprint changed concurrently; please retry.'
        })
      }
      return res.status(400).json({
        success: false,
        message: admitErr.message || 'Database admission failed.'
      })
    }

    // Fetch latest user profile from DB as the authoritative source for display name
    const { data: currentUserRecord } = await supabase
      .from('users')
      .select('full_name, email')
      .eq('id', req.user.id)
      .maybeSingle()

    const displayName = currentUserRecord?.full_name?.trim() || req.user.full_name || req.user.name || 'Anonymous'

    cancelCleanup(meeting.meeting_id)

    console.log(`[Join Success] User ${req.user.id} joined meeting ${meeting.meeting_code}`)

    const muteAllEnabled = isMuteAllEnabled(meeting)
    if (muteAllEnabled && !isActiveMeetingHost(meeting, req.user.id)) {
      const muteSync = await reconcileMuteAllForParticipant({ meeting, userId: req.user.id })
      if (!muteSync.synced && !muteSync.skipped) {
        console.warn(`[Security] Fail-closed join: Mute All revocation failed for user ${req.user.id} (${muteSync.reason}).`)
        await supabase
          .from('participants')
          .update({ participant_status: 'left', left_at: new Date().toISOString() })
          .eq('meeting_id', meeting.meeting_id)
          .eq('user_id', req.user.id)
        return res.status(503).json({
          success: false,
          code: 'MUTE_ALL_SYNC_FAILED',
          retryable: true,
          message: 'Meeting Mute All lock could not be enforced right now. Please retry joining.'
        })
      }
    }

    // active_host_id fallback: if the column is NULL (pre-migration), treat Original Host as Active Host
    const activeHostId = meeting.active_host_id || meeting.host_id

    return res.status(200).json({
      message: 'Joined meeting successfully.',
      roomName: meeting.room_name,
      meeting: {
        ...meeting,
        active_host_id: activeHostId,
        assigned_host_id: meeting.assigned_host_id || null,
        mute_all_enabled: muteAllEnabled,
        extension_count: meeting.extension_count || 0,
        extension_used: Boolean(meeting.extension_used)
      }
    })
  } catch (err) {
    console.error('Join meeting error:', err)
    return res.status(500).json({ message: err.message || 'Server error during joining meeting.' })
  }
}

// 3. ACTIVATE MEETING
export const activateMeeting = async (req, res) => {
  try {
    const { meetingId } = req.body

    if (!meetingId) {
      return res.status(400).json({ message: 'Meeting ID is required.' })
    }

    const query = isUuid(meetingId)
      ? supabase.from('meetings').select('meeting_id, meeting_code, room_name, meeting_status, duration_minutes, scheduled_end_time, extension_count, extension_used, started_at').eq('meeting_id', meetingId)
      : supabase.from('meetings').select('meeting_id, meeting_code, room_name, meeting_status, duration_minutes, scheduled_end_time, extension_count, extension_used, started_at').eq('meeting_code', meetingId.trim().toUpperCase())

    const { data: meeting, error: fetchErr } = await query.maybeSingle()

    if (fetchErr) throw fetchErr
    if (!meeting) {
      return res.status(404).json({ message: 'Meeting not found.' })
    }

    if (meeting.meeting_status === 'Ended') {
      console.log('[Meeting Validation] Ignoring request because meeting has ended.')
      return res.status(400).json({ message: 'This meeting has already ended.' })
    }

    const durationMins = meeting.duration_minutes || 30
    let scheduledEndTime = meeting.scheduled_end_time

    if (meeting.meeting_status === 'Waiting') {
      const now = new Date()
      const nowIso = now.toISOString()
      scheduledEndTime = new Date(now.getTime() + durationMins * 60 * 1000).toISOString()

      const { error: updateErr } = await supabase
        .from('meetings')
        .update({
          meeting_status: 'Active',
          started_at: nowIso,
          scheduled_end_time: scheduledEndTime,
          updated_at: nowIso
        })
        .eq('meeting_id', meeting.meeting_id)

      if (updateErr) throw updateErr
      console.log(`[Activate] Meeting ${meeting.meeting_id} transitioned from 'Waiting' -> 'Active' (deadline: ${scheduledEndTime})`)

      const io = req.app.get('io')
      if (io && meeting.room_name) {
        io.to(meeting.room_name).emit('meeting_activated', {
          meetingId: meeting.meeting_id,
          scheduledEndTime,
          durationMinutes: durationMins,
          extensionUsed: Boolean(meeting.extension_used),
          extensionCount: meeting.extension_count || 0
        })
      }
    } else if (meeting.meeting_status === 'Active' && !scheduledEndTime) {
      // Robustness guard: active meeting without scheduled_end_time (e.g. pre-migration legacy row)
      const now = new Date()
      const nowIso = now.toISOString()
      const baseTime = meeting.started_at ? new Date(meeting.started_at) : (meeting.created_at ? new Date(meeting.created_at) : now)
      scheduledEndTime = new Date(baseTime.getTime() + durationMins * 60 * 1000).toISOString()

      const { error: repairErr } = await supabase
        .from('meetings')
        .update({
          scheduled_end_time: scheduledEndTime,
          updated_at: nowIso
        })
        .eq('meeting_id', meeting.meeting_id)

      if (repairErr) {
        console.warn(`[Activate] Error backfilling missing scheduled_end_time for active meeting ${meeting.meeting_id}:`, repairErr)
      } else {
        console.log(`[Activate] Repaired missing scheduled_end_time for active meeting ${meeting.meeting_id} -> ${scheduledEndTime}`)
      }
    }

    // Schedule expiration timer for active meeting
    if (scheduledEndTime) {
      scheduleMeetingExpiration(meeting.meeting_id, scheduledEndTime, req.app.get('io'))
    }

    cancelCleanup(meeting.meeting_id)

    return res.status(200).json({
      message: 'Meeting is now active.',
      scheduledEndTime,
      durationMinutes: durationMins,
      extensionUsed: Boolean(meeting.extension_used),
      extensionCount: meeting.extension_count || 0
    })
  } catch (err) {
    console.error('Activate meeting error:', err)
    return res.status(500).json({ message: 'Server error activating meeting.' })
  }
}

// 4. LEAVE MEETING
export const leaveMeeting = async (req, res) => {
  try {
    const meetingId = req.body?.meetingId || req.query?.meetingId
    console.log(`[Leave Function Call] leaveMeeting called for meetingId: ${meetingId}, user: ${req.user?.id}`)

    if (!meetingId) {
      return res.status(400).json({ message: 'Meeting identifier is required.' })
    }

    const query = isUuid(meetingId)
      ? supabase.from('meetings').select('meeting_id, meeting_code, room_name, host_id, assigned_host_id, active_host_id, meeting_status').eq('meeting_id', meetingId)
      : supabase.from('meetings').select('meeting_id, meeting_code, room_name, host_id, assigned_host_id, active_host_id, meeting_status').eq('meeting_code', meetingId.trim().toUpperCase())

    const { data: meeting, error: fetchErr } = await query.maybeSingle()

    if (fetchErr) throw fetchErr
    if (!meeting) {
      return res.status(404).json({ message: 'Meeting not found.' })
    }

    const now = new Date().toISOString()

    const { error: leaveErr } = await supabase
      .from('participants')
      .update({
        participant_status: 'left',
        left_at: now
      })
      .eq('meeting_id', meeting.meeting_id)
      .eq('user_id', req.user.id)

    if (leaveErr) throw leaveErr

    console.log(`[Leave] User ${req.user.id} left meeting ${meeting.meeting_id}`)

    // Check remaining joined participants
    const { data: remaining } = await supabase
      .from('participants')
      .select('participant_id, user_id, joined_at')
      .eq('meeting_id', meeting.meeting_id)
      .eq('participant_status', 'joined')

    // Intentional departure host transfer:
    // If the leaving user is the current Active Host (distinct from temporary network disconnect
    // which uses Socket.IO 30s grace period), transfer immediately to the designated host
    // (or safely fall back to the earliest eligible remaining participant).
    let transferredToHostId = null
    const leavingLower = String(req.user.id || '').trim().toLowerCase()
    const currentActiveHostId = meeting.active_host_id || meeting.host_id
    const currentActiveLower = String(currentActiveHostId || '').trim().toLowerCase()

    if (
      meeting.meeting_status !== 'Ended' &&
      meeting.meeting_status !== 'Locked' &&
      currentActiveLower &&
      leavingLower === currentActiveLower &&
      Array.isArray(remaining) &&
      remaining.length > 0
    ) {
      const roomUserSockets = req.app?.get?.('roomUserSockets')
      const isSocketConnected = (uid) => {
        if (!roomUserSockets || !meeting.room_name) return true
        const userMap = roomUserSockets.get(meeting.room_name)
        if (!userMap) return true
        const sockets = userMap.get(String(uid || '').trim().toLowerCase())
        return Boolean(sockets && sockets.size > 0)
      }

      const assignedId = meeting.assigned_host_id ? String(meeting.assigned_host_id).trim() : null
      const assignedRemaining = assignedId
        ? remaining.find((p) => String(p.user_id || '').trim().toLowerCase() === assignedId.toLowerCase())
        : null

      if (assignedRemaining && isSocketConnected(assignedRemaining.user_id)) {
        transferredToHostId = assignedRemaining.user_id
        console.log(`[Leave HostTransfer] Intentional leave: transferring active host to designated host ${transferredToHostId}`)
      } else {
        // Designated host unavailable — safely pick earliest eligible remaining connected participant
        const sorted = [...remaining].sort((a, b) =>
          new Date(a.joined_at || 0).getTime() - new Date(b.joined_at || 0).getTime()
        )
        const fallback = sorted.find(
          (p) =>
            p.user_id &&
            String(p.user_id).trim().toLowerCase() !== leavingLower &&
            isSocketConnected(p.user_id)
        )
        if (fallback) {
          transferredToHostId = fallback.user_id
          console.log(`[Leave HostTransfer] Designated host unavailable; safely transferring active host to ${transferredToHostId}`)
        }
      }

      if (transferredToHostId) {
        const { error: transferErr } = await supabase
          .from('meetings')
          .update({ active_host_id: transferredToHostId, updated_at: now })
          .eq('meeting_id', meeting.meeting_id)

        if (!transferErr) {
          if (streamMeetingService.isConfigured() && typeof streamMeetingService.transferHostPermissions === 'function') {
            const callId = streamMeetingService.deriveCallId(meeting)
            if (callId) {
              streamMeetingService.transferHostPermissions({
                callId,
                previousHostId: req.user.id,
                newHostId: transferredToHostId
              }).catch((streamErr) => {
                console.warn('[Leave HostTransfer] Stream permission sync warning:', streamErr?.code || streamErr?.message)
              })
            }
          }

          const io = req.app?.get?.('io')
          if (io && meeting.room_name) {
            const { data: newHostUser } = await supabase
              .from('users')
              .select('full_name')
              .eq('id', transferredToHostId)
              .maybeSingle()

            io.to(meeting.room_name).emit('active_host_changed', {
              originalHostId: meeting.host_id,
              assignedHostId: meeting.assigned_host_id || null,
              activeHostId: transferredToHostId,
              activeHostName: newHostUser?.full_name || transferredToHostId,
              reason: 'intentional_leave'
            })
          }
        } else {
          console.warn('[Leave HostTransfer] Failed to update active_host_id:', transferErr.message)
          transferredToHostId = null
        }
      }
    }

    if (!remaining || remaining.length === 0) {
      scheduleCleanup(meeting.meeting_id, meeting.meeting_code, meeting.room_name)
    }

    return res.status(200).json({
      success: true,
      message: 'Left meeting successfully.',
      active_host_id: transferredToHostId || currentActiveHostId
    })
  } catch (err) {
    console.error('Leave meeting error:', err)
    return res.status(500).json({ message: 'Server error while leaving meeting.' })
  }
}

// 5. END MEETING (Host only)
export const endMeeting = async (req, res) => {
  try {
    const { meetingId } = req.body
    console.log(`[End Function Call] endMeeting called for meetingId: ${meetingId}, user: ${req.user?.id}`)

    const auth = await authorizeHost(meetingId, req.user.id, 'admin')
    if (!auth.passed) {
      return res.status(auth.status).json({ message: auth.message })
    }
    const meeting = auth.meeting

    const now = new Date().toISOString()

    console.log(`
[Meeting End Debug]
MeetingId: ${meeting.meeting_id}
MeetingCode: ${meeting.meeting_code}
AuthenticatedUserId: ${req.user.id}
HostId: ${meeting.host_id}
Trigger: endMeeting API call (Host Initiated)
ActiveSocketCount: N/A
HostSocketPresent: N/A
ActiveParticipantCount: N/A
HostParticipantStatus: N/A
MeetingStatus: ${meeting.meeting_status}
Stack/Caller: endMeeting inside meetingController.js
`)

    const { error: updateMtgErr } = await supabase
      .from('meetings')
      .update({
        meeting_status: 'Ended',
        ended_at: now,
        updated_at: now,
        mute_all_enabled: false,
        mute_all_locked_by: null,
        mute_all_updated_at: now
      })
      .eq('meeting_id', meeting.meeting_id)

    if (updateMtgErr) throw updateMtgErr

    const { error: updatePartsErr } = await supabase
      .from('participants')
      .update({
        participant_status: 'left',
        left_at: now
      })
      .eq('meeting_id', meeting.meeting_id)
      .in('participant_status', ['joined', 'active', 'disconnected'])

    if (updatePartsErr) throw updatePartsErr

    // Clean up security records
    if (meeting.meeting_code) {
      await supabase.from('meeting_device_bans').delete().eq('meeting_code', meeting.meeting_code)
      await supabase.from('meeting_join_requests').delete().eq('meeting_code', meeting.meeting_code)
      console.log(`[Security] Waiting room and device bans cleaned for ended meeting ${meeting.meeting_code}`)

      // Structured Audit Logging
      console.log(`[Audit Log] Action: Meeting Ended | Timestamp: ${now} | MeetingCode: ${meeting.meeting_code} | HostId: ${req.user.id}`)
    }

    await clearMeetingCounters(meeting.meeting_id)
    if (meeting.room_name) {
      clearMeetingChat(meeting.room_name)
    }

    // BUG 2 FIX: Emit meeting_ended to ALL connected participants via Socket.IO.
    // This must happen server-side so participants are notified even before
    // the host's browser socket disconnects on navigation.
    const io = req.app.get('io')
    if (io && meeting.room_name) {
      io.to(meeting.room_name).emit('chat:cleared')
      io.to(meeting.room_name).emit('meeting_ended')
      console.log(`[End] Emitted 'chat:cleared' and 'meeting_ended' to Socket.IO room: ${meeting.room_name}`)
    } else {
      console.warn(`[End] io or room_name not available, participants may not receive meeting_ended event.`)
    }

    cancelMeetingExpiration(meeting.meeting_id)

    // End Stream Video call room if configured (non-blocking)
    if (streamMeetingService.isConfigured()) {
      const streamCallId = streamMeetingService.deriveCallId(meeting)
      if (streamCallId) {
        try {
          await streamMeetingService.moderateParticipant({ callId: streamCallId, action: 'end' })
          console.log(`[Stream Video] Ended call ${streamCallId}`)
        } catch (streamEndErr) {
          console.warn(`[Stream Video] End call warning for ${streamCallId}:`, streamEndErr?.code || streamEndErr?.message)
        }
      }
    }

    console.log(`[End] Meeting ${meeting.meeting_id} ended by host ${req.user.id}. All participants marked as left.`)

    return res.status(200).json({ message: 'Meeting ended successfully.' })
  } catch (err) {
    console.error('End meeting error:', err)
    return res.status(500).json({ message: 'Server error while ending meeting.' })
  }
}

// In-flight extension tracking to prevent concurrent race conditions / double clicks
const inFlightExtensions = new Set()

// 5b. EXTEND MEETING (Host only — Strict Rule: Maximum of ONE extension per meeting lifetime)
export const extendMeeting = async (req, res) => {
  let targetMeetingId = null
  try {
    const { meetingId, extensionMinutes } = req.body
    console.log(`[Extend Meeting] extendMeeting called for meetingId: ${meetingId}, user: ${req.user?.id}, minutes: ${extensionMinutes}`)

    if (!meetingId) {
      return res.status(400).json({ message: 'Meeting identifier is required.' })
    }

    const minutes = Number(extensionMinutes)
    if (!extensionMinutes || isNaN(minutes) || ![5, 10, 15].includes(minutes)) {
      return res.status(400).json({ message: 'Extension minutes must be exactly 5, 10, or 15.' })
    }

    // Verify host authorization (Active Host or Original Host)
    const auth = await authorizeHost(meetingId, req.user.id, 'manage')
    if (!auth.passed) {
      return res.status(auth.status).json({ message: auth.message })
    }

    const meeting = auth.meeting

    if (meeting.is_deleted) {
      return res.status(400).json({ message: 'Meeting has been deleted.' })
    }

    if (meeting.meeting_status !== 'Active') {
      return res.status(400).json({ message: `Cannot extend meeting with status '${meeting.meeting_status}'. Only active meetings can be extended.` })
    }

    // STRICT RULE: Each meeting is allowed a maximum of ONE successful time extension for its entire lifetime.
    if ((meeting.extension_count !== undefined && meeting.extension_count >= 1) || meeting.extension_used === true) {
      console.log(`[Extend Meeting] Meeting ${meeting.meeting_id} has already consumed its one-time extension allowance.`)
      return res.status(400).json({ message: 'This meeting has already used its one-time extension allowance.' })
    }

    const now = new Date()

    // Deadline check: scheduled_end_time must not have already passed
    if (meeting.scheduled_end_time && new Date(meeting.scheduled_end_time) <= now) {
      return res.status(400).json({ message: 'Meeting scheduled end time has already elapsed.' })
    }

    // Concurrency lock: Prevent double-clicks and concurrent in-flight requests from racing
    targetMeetingId = meeting.meeting_id
    if (inFlightExtensions.has(targetMeetingId)) {
      console.log(`[Extend Meeting] Extension request already in flight for meeting ${targetMeetingId}. Rejecting concurrent attempt.`)
      return res.status(400).json({ message: 'An extension request is already in progress for this meeting.' })
    }
    inFlightExtensions.add(targetMeetingId)

    let newEndTime = null

    // Attempt atomic stored procedure (RPC) if available
    try {
      if (typeof supabase.rpc === 'function') {
        const { data: rpcResult, error: rpcErr } = await supabase.rpc('extend_meeting_duration', {
          p_meeting_id: meeting.meeting_id,
          p_extension_minutes: minutes,
          p_requester_id: req.user.id
        })

        if (!rpcErr && rpcResult && rpcResult.length > 0) {
          const row = rpcResult[0]
          if (!row.success) {
            return res.status(400).json({ message: row.error_message || 'Failed to extend meeting.' })
          }
          newEndTime = row.new_scheduled_end_time
        }
      }
    } catch (rpcEx) {
      console.warn('[Extend Meeting] RPC extend_meeting_duration fallback to direct query:', rpcEx.message)
    }

    // Fallback to atomic direct query update if RPC is not present/available
    if (!newEndTime) {
      const baseTime = meeting.scheduled_end_time ? new Date(meeting.scheduled_end_time) : now
      const calculatedEnd = new Date(baseTime.getTime() + minutes * 60 * 1000)
      newEndTime = calculatedEnd.toISOString()

      let updateQuery = supabase
        .from('meetings')
        .update({
          scheduled_end_time: newEndTime,
          extension_count: 1,
          extension_used: true,
          updated_at: now.toISOString()
        })
        .eq('meeting_id', meeting.meeting_id)
        .eq('meeting_status', 'Active')
        .or('and(extension_count.is.null,extension_used.is.null),and(extension_count.eq.0,extension_used.eq.false)')

      if (meeting.scheduled_end_time) {
        updateQuery = updateQuery.gt('scheduled_end_time', now.toISOString())
      } else {
        updateQuery = updateQuery.is('scheduled_end_time', null)
      }

      const { data: updatedMeeting, error: updateErr } = await updateQuery
        .select('meeting_id, scheduled_end_time, extension_count, extension_used')
        .maybeSingle()

      if (updateErr) {
        console.error('[Extend Meeting] Direct DB update failed:', updateErr)
        return res.status(500).json({ message: 'Database error extending meeting.' })
      }

      if (!updatedMeeting) {
        return res.status(400).json({ message: 'This meeting has already used its one-time extension allowance, or has already ended.' })
      }
    }

    // Reschedule server expiration timer
    const io = req.app.get('io')
    scheduleMeetingExpiration(meeting.meeting_id, newEndTime, io)

    // Broadcast meeting_extended event to all connected room participants
    if (io && meeting.room_name) {
      io.to(meeting.room_name).emit('meeting_extended', {
        meetingId: meeting.meeting_id,
        scheduledEndTime: newEndTime,
        extensionMinutes: minutes,
        extensionUsed: true,
        extensionCount: 1
      })
      console.log(`[Extend Meeting] Broadcasted meeting_extended (+${minutes}m, new deadline: ${newEndTime}, one-time allowance consumed) to room: ${meeting.room_name}`)
    }

    return res.status(200).json({
      success: true,
      message: 'Meeting time successfully extended.',
      scheduledEndTime: newEndTime,
      extensionMinutes: minutes,
      extensionUsed: true,
      extensionCount: 1
    })
  } catch (err) {
    console.error('[Extend Meeting] Unexpected error:', err)
    return res.status(500).json({ message: 'Server error extending meeting.' })
  } finally {
    if (targetMeetingId) {
      inFlightExtensions.delete(targetMeetingId)
    }
  }
}

// 5c. TRIGGER MEETING EXPIRATION (Database-authoritative deadline check)
// May be called by any authenticated client or participant when remaining countdown hits 00:00.
// Authoritatively evaluated via PostgreSQL clock_timestamp() inside expire_meeting_if_eligible.
export const triggerMeetingExpiration = async (req, res) => {
  try {
    const { meetingId } = req.body
    if (!meetingId) {
      return res.status(400).json({ message: 'Meeting identifier is required.' })
    }

    let targetMeetingId = meetingId
    if (!isUuid(meetingId)) {
      const { data: mtg } = await supabase
        .from('meetings')
        .select('meeting_id')
        .eq('meeting_code', String(meetingId).trim().toUpperCase())
        .maybeSingle()
      if (mtg?.meeting_id) {
        targetMeetingId = mtg.meeting_id
      }
    }

    const io = req.app.get('io')
    const result = await expireMeetingNow(targetMeetingId, io)

    if (result.success) {
      return res.status(200).json({
        success: true,
        message: 'Meeting expired successfully.',
        meeting: result.meeting
      })
    }

    if (result.retryable) {
      return res.status(503).json({
        success: false,
        message: 'Meeting expiration temporarily unavailable, retry queued.',
        retryable: true
      })
    }

    return res.status(200).json({
      success: false,
      message: 'Meeting is not eligible for expiration or has already ended.',
      reason: result.reason
    })
  } catch (err) {
    console.error('[Expire Meeting] Unexpected error:', err)
    return res.status(500).json({ message: 'Server error expiring meeting.' })
  }
}

// 6. LOCK MEETING (Host only)
export const lockMeeting = async (req, res) => {
  try {
    const { meetingId, isLocked } = req.body

    const auth = await authorizeHost(meetingId, req.user.id, 'manage')
    if (!auth.passed) {
      return res.status(auth.status).json({ message: auth.message })
    }
    const meeting = auth.meeting

    if (meeting.meeting_status === 'Ended') {
      console.log('[Meeting Validation] Ignoring request because meeting has ended.')
      return res.status(400).json({ message: 'This meeting has already ended.' })
    }

    const newStatus = isLocked ? 'Locked' : 'Active'

    const { error: updateMtgErr } = await supabase
      .from('meetings')
      .update({
        meeting_status: newStatus,
        updated_at: new Date().toISOString()
      })
      .eq('meeting_id', meeting.meeting_id)

    if (updateMtgErr) throw updateMtgErr

    return res.status(200).json({ message: `Meeting ${isLocked ? 'locked' : 'unlocked'} successfully.`, status: newStatus })
  } catch (err) {
    console.error('Lock meeting error:', err)
    return res.status(500).json({ message: 'Server error during meeting lock state update.' })
  }
}

const MEETING_DETAILS_SELECT_COLUMNS = [
  'meeting_id',
  'meeting_title',
  'meeting_code',
  'room_name',
  'meeting_type',
  'meeting_status',
  'host_id',
  'assigned_host_id',
  'active_host_id',
  'auto_admit',
  'enable_ai_analyzer',
  'enable_ai_attendance',
  'duration_minutes',
  'started_at',
  'scheduled_end_time',
  'ended_at',
  'extension_count',
  'extension_used',
  'mute_all_enabled',
  'mute_all_locked_by',
  'mute_all_updated_at',
  'mute_all_version',
  'mute_all_synced_version',
  'is_deleted',
  'created_at',
  'updated_at',
  'host:host_id ( full_name )'
].join(', ')

const PARTICIPANT_HOST_SELECT_COLUMNS = `
  participant_id,
  meeting_id,
  user_id,
  participant_status,
  joined_at,
  left_at,
  user:user_id ( full_name, email )
`

const PARTICIPANT_MEMBER_SELECT_COLUMNS = `
  participant_id,
  meeting_id,
  user_id,
  participant_status,
  joined_at,
  left_at,
  user:user_id ( full_name )
`

const ACTIVE_PARTICIPANT_STATUSES = ['joined', 'active', 'disconnected']
const HISTORICAL_PARTICIPANT_STATUSES = ['joined', 'active', 'disconnected', 'left']

const sanitizeMeetingForResponse = (meeting, { activeHostId, muteAllEnabled }) => ({
  meeting_id: meeting.meeting_id,
  meeting_title: meeting.meeting_title,
  meeting_code: meeting.meeting_code,
  room_name: meeting.room_name,
  meeting_type: meeting.meeting_type,
  meeting_status: meeting.meeting_status,
  host_id: meeting.host_id,
  assigned_host_id: meeting.assigned_host_id || null,
  active_host_id: activeHostId,
  auto_admit: meeting.auto_admit,
  enable_ai_analyzer: meeting.enable_ai_analyzer,
  enable_ai_attendance: meeting.enable_ai_attendance,
  duration_minutes: meeting.duration_minutes,
  started_at: meeting.started_at,
  scheduled_end_time: meeting.scheduled_end_time,
  ended_at: meeting.ended_at,
  extension_count: meeting.extension_count || 0,
  extension_used: Boolean(meeting.extension_used),
  is_deleted: meeting.is_deleted,
  created_at: meeting.created_at,
  updated_at: meeting.updated_at,
  mute_all_enabled: muteAllEnabled,
  host: meeting.host ? { full_name: meeting.host.full_name || null } : null
})

const sanitizeParticipantForResponse = (row, { includeEmail = false } = {}) => {
  if (!row) return null
  const userObj = row.user
    ? (includeEmail
        ? { full_name: row.user.full_name || null, email: row.user.email || null }
        : { full_name: row.user.full_name || null })
    : null

  return {
    participant_id: row.participant_id,
    meeting_id: row.meeting_id,
    user_id: row.user_id,
    participant_status: row.participant_status,
    joined_at: row.joined_at,
    left_at: row.left_at,
    user: userObj
  }
}

const authorizeMeetingReader = async (meeting, userId) => {
  if (!userId || typeof userId !== 'string' || !userId.trim()) {
    return { authorized: false, status: 401, message: 'Authentication required.', isHost: false }
  }

  const callerLower = userId.trim().toLowerCase()
  const originalHostLower = String(meeting.host_id || '').trim().toLowerCase()
  const activeHostLower = meeting.active_host_id
    ? String(meeting.active_host_id).trim().toLowerCase()
    : originalHostLower

  const isOriginalHost = Boolean(originalHostLower) && callerLower === originalHostLower
  const isActiveHost = Boolean(activeHostLower) && callerLower === activeHostLower

  if (isOriginalHost || isActiveHost) {
    return { authorized: true, isHost: true, isOriginalHost, isActiveHost }
  }

  const { data: participant, error: partAuthErr } = await supabase
    .from('participants')
    .select('participant_id, participant_status')
    .eq('meeting_id', meeting.meeting_id)
    .eq('user_id', userId.trim())
    .maybeSingle()

  if (partAuthErr) throw partAuthErr

  const allowedStatuses = meeting.meeting_status === 'Ended'
    ? HISTORICAL_PARTICIPANT_STATUSES
    : ACTIVE_PARTICIPANT_STATUSES

  if (!participant || !allowedStatuses.includes(participant.participant_status)) {
    return {
      authorized: false,
      status: 403,
      message: 'Access denied. Only hosts or admitted participants can view this meeting.',
      isHost: false
    }
  }

  return { authorized: true, isHost: false, isOriginalHost: false, isActiveHost: false }
}

// 7. GET MEETING DETAILS
export const getMeetingDetails = async (req, res) => {
  try {
    const meetingId = req.params.meetingId || req.params.id
    if (!meetingId || !String(meetingId).trim()) {
      return res.status(400).json({ message: 'Meeting identifier is required.' })
    }

    const cleanId = String(meetingId).trim()
    const query = isUuid(cleanId)
      ? supabase.from('meetings').select(MEETING_DETAILS_SELECT_COLUMNS).eq('meeting_id', cleanId)
      : supabase.from('meetings').select(MEETING_DETAILS_SELECT_COLUMNS).eq('meeting_code', cleanId.toUpperCase())

    const { data: meeting, error: fetchErr } = await query.maybeSingle()

    if (fetchErr) throw fetchErr

    if (!meeting) {
      return res.status(404).json({ message: 'Meeting not found.' })
    }

    const auth = await authorizeMeetingReader(meeting, req.user?.id)
    if (!auth.authorized) {
      return res.status(auth.status).json({ message: auth.message })
    }

    const participantSelect = auth.isHost
      ? PARTICIPANT_HOST_SELECT_COLUMNS
      : PARTICIPANT_MEMBER_SELECT_COLUMNS

    const { data: participants, error: partErr } = await supabase
      .from('participants')
      .select(participantSelect)
      .eq('meeting_id', meeting.meeting_id)

    if (partErr) throw partErr

    const muteAllEnabled = isMuteAllEnabled(meeting)

    // active_host_id fallback: if the column is NULL (pre-migration rows or column doesn't exist yet),
    // treat the Original Host as the Active Host. This keeps the UI working before the migration runs.
    const activeHostId = meeting.active_host_id || meeting.host_id

    console.log(`[MEETING DETAILS DEBUG]\nmeeting_id: ${meeting.meeting_id}\nhost_id: ${meeting.host_id}\nassigned_host_id: ${meeting.assigned_host_id}\nactive_host_id: ${activeHostId}`)

    return res.status(200).json({
      meeting: sanitizeMeetingForResponse(meeting, { activeHostId, muteAllEnabled }),
      participants: (participants || []).map((row) =>
        sanitizeParticipantForResponse(row, { includeEmail: auth.isHost })
      )
    })
  } catch (err) {
    console.error('Get meeting details error:', err)
    return res.status(500).json({ message: 'Server error retrieving meeting details.' })
  }
}

// 8. GET MEETING PARTICIPANTS
export const getMeetingParticipants = async (req, res) => {
  try {
    const { meetingId } = req.params
    if (!meetingId || !String(meetingId).trim()) {
      return res.status(400).json({ message: 'Meeting identifier is required.' })
    }

    const cleanId = String(meetingId).trim()
    const query = isUuid(cleanId)
      ? supabase.from('meetings').select('meeting_id, host_id, active_host_id, meeting_status').eq('meeting_id', cleanId)
      : supabase.from('meetings').select('meeting_id, host_id, active_host_id, meeting_status').eq('meeting_code', cleanId.toUpperCase())

    const { data: meeting, error: fetchErr } = await query.maybeSingle()

    if (fetchErr) throw fetchErr

    if (!meeting) {
      return res.status(404).json({ message: 'Meeting not found.' })
    }

    const auth = await authorizeMeetingReader(meeting, req.user?.id)
    if (!auth.authorized) {
      return res.status(auth.status).json({ message: auth.message })
    }

    const participantSelect = auth.isHost
      ? PARTICIPANT_HOST_SELECT_COLUMNS
      : PARTICIPANT_MEMBER_SELECT_COLUMNS

    const { data: participants, error: partErr } = await supabase
      .from('participants')
      .select(participantSelect)
      .eq('meeting_id', meeting.meeting_id)

    if (partErr) throw partErr

    return res.status(200).json(
      (participants || []).map((row) =>
        sanitizeParticipantForResponse(row, { includeEmail: auth.isHost })
      )
    )
  } catch (err) {
    console.error('Get participants list error:', err)
    return res.status(500).json({ message: 'Server error retrieving participants list.' })
  }
}

// 9. RENAME MEETING (Host only)
export const renameMeeting = async (req, res) => {
  try {
    const { id } = req.params
    const { meetingTitle } = req.body

    if (!meetingTitle || !meetingTitle.trim()) {
      return res.status(400).json({ message: 'Meeting title is required.' })
    }

    const auth = await authorizeHost(id, req.user.id)
    if (!auth.passed) {
      return res.status(auth.status).json({ message: auth.message })
    }
    const meeting = auth.meeting

    const { error: updateErr } = await supabase
      .from('meetings')
      .update({ meeting_title: meetingTitle.trim(), updated_at: new Date().toISOString() })
      .eq('meeting_id', meeting.meeting_id)

    if (updateErr) throw updateErr

    return res.status(200).json({ message: 'Meeting renamed successfully.' })
  } catch (err) {
    console.error('Rename meeting error:', err)
    return res.status(500).json({ message: 'Server error while renaming meeting.' })
  }
}

// 10. DELETE MEETING (Coordinated Deletion - Original Host only)
export const deleteMeeting = async (req, res) => {
  try {
    const { id } = req.params

    const auth = await authorizeHost(id, req.user.id, 'ownership')
    if (!auth.passed) {
      return res.status(auth.status).json({ message: auth.message })
    }
    const meeting = auth.meeting

    // Check if unpurged recordings exist for this meeting
    const { data: recs } = await supabase
      .from('recordings')
      .select('recording_id, b2_key, b2_upload_id, status')
      .eq('meeting_id', meeting.meeting_id)

    if (recs && recs.length > 0) {
      const activeOrReady = recs.filter(r => r.status !== 'purged')
      if (activeOrReady.length > 0) {
        console.log(`[Delete Meeting] Meeting ${meeting.meeting_id} has ${activeOrReady.length} unpurged recording(s). Transitioning to pending_deletion.`)

        // Mark meeting as deleted to hide from user UI
        await supabase
          .from('meetings')
          .update({ is_deleted: true, deletion_requested_at: new Date().toISOString() })
          .eq('meeting_id', meeting.meeting_id)

        // Queue all active recordings for permanent storage cleanup
        for (const r of activeOrReady) {
          await supabase
            .from('recordings')
            .update({
              status: 'pending_deletion',
              cleanup_status: 'pending_cleanup',
              b2_operation_state: 'in_flight',
              last_b2_operation: 'delete_versions'
            })
            .eq('recording_id', r.recording_id)

          // Asynchronously trigger B2 exact-key version purge
          b2Service.deleteExactKeyVersions(r.b2_key, r.b2_upload_id)
            .then(async () => {
              await supabase
                .from('recordings')
                .update({ status: 'purged', cleanup_status: 'cleaned', b2_operation_state: 'settled' })
                .eq('recording_id', r.recording_id)
              console.log(`[Delete Meeting] Purged B2 recording ${r.recording_id}`)
            })
            .catch(async (purgeErr) => {
              console.error(`[Delete Meeting Error] B2 purge error for ${r.recording_id}:`, purgeErr)
              await supabase
                .from('recordings')
                .update({ cleanup_status: 'unresolved_error', b2_operation_state: 'unresolved' })
                .eq('recording_id', r.recording_id)
            })
        }

        await clearMeetingCounters(meeting.meeting_id)
        if (meeting.room_name) {
          clearMeetingChat(meeting.room_name)
          const io = req.app.get('io')
          if (io) {
            io.to(meeting.room_name).emit('chat:cleared')
            io.to(meeting.room_name).emit('meeting_ended')
          }
        }
        return res.status(200).json({
          message: 'Meeting and associated recordings scheduled for permanent deletion.',
          status: 'deletion_pending'
        })
      }
    }

    // Clean up security records
    if (meeting.meeting_code) {
      await supabase.from('meeting_device_bans').delete().eq('meeting_code', meeting.meeting_code)
      await supabase.from('meeting_join_requests').delete().eq('meeting_code', meeting.meeting_code)
      console.log(`[Security] Waiting room and device bans cleaned for deleted meeting ${meeting.meeting_code}`)
    }

    // Delete related participants first to satisfy foreign key constraints
    const { error: deletePartsErr } = await supabase
      .from('participants')
      .delete()
      .eq('meeting_id', meeting.meeting_id)

    if (deletePartsErr) throw deletePartsErr

    // Delete child purged recordings if any
    await supabase.from('recordings').delete().eq('meeting_id', meeting.meeting_id)

    // Delete the meeting from the database
    const { error: deleteMtgErr } = await supabase
      .from('meetings')
      .delete()
      .eq('meeting_id', meeting.meeting_id)

    if (deleteMtgErr) throw deleteMtgErr

    await clearMeetingCounters(meeting.meeting_id)
    if (meeting.room_name) {
      clearMeetingChat(meeting.room_name)
      const io = req.app.get('io')
      if (io) {
        io.to(meeting.room_name).emit('chat:cleared')
        io.to(meeting.room_name).emit('meeting_ended')
      }
    }

    console.log(`[Cleanup] Meeting ${meeting.meeting_id} deleted successfully.`)

    return res.status(200).json({ message: 'Meeting deleted successfully.' })
  } catch (err) {
    console.error('Delete meeting error:', err)
    return res.status(500).json({ message: err.message || 'Server error during meeting deletion.' })
  }
}

// 11. GET USER RECENT MEETINGS
export const getRecentMeetings = async (req, res) => {
  try {
    const { data: meetings, error: fetchMtgErr } = await supabase
      .from('meetings')
      .select(`
        *,
        host:host_id ( full_name )
      `)
      .eq('is_deleted', false)
      .eq('meeting_status', 'Ended')
      .eq('host_id', req.user.id)
      .order('started_at', { ascending: false })

    if (fetchMtgErr) throw fetchMtgErr

    const formatted = meetings.map((m) => {
      const start = new Date(m.started_at || m.created_at)
      const end = m.ended_at ? new Date(m.ended_at) : new Date()
      const diffMins = Math.max(1, Math.round((end - start) / 60000))
      return {
        id: m.meeting_code,
        dbId: m.meeting_id,
        name: m.meeting_title,
        host: m.host?.full_name || 'Organizer',
        hostId: m.host_id,
        date: start.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
        time: start.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' }),
        duration: m.ended_at ? `${diffMins} min` : 'Completed',
        status: 'Completed',
        type: m.meeting_type,
        enableAiAnalyzer: m.enable_ai_analyzer,
        enableAiAttendance: m.enable_ai_attendance
      }
    })

    return res.status(200).json(formatted)
  } catch (err) {
    console.error('Get recent meetings error:', err)
    return res.status(500).json({ message: 'Server error retrieving recent meetings.' })
  }
}

// 12. GET MEETING HISTORY
export const getMeetingHistory = async (req, res) => {
  try {
    const { data: meetings, error: fetchMtgErr } = await supabase
      .from('meetings')
      .select(`
        *,
        host:host_id ( full_name )
      `)
      .eq('is_deleted', false)
      .eq('meeting_status', 'Ended')
      .eq('host_id', req.user.id)
      .order('started_at', { ascending: false })

    if (fetchMtgErr) throw fetchMtgErr

    const formatted = await Promise.all(
      meetings.map(async (m) => {
        const { count } = await supabase
          .from('participants')
          .select('*', { count: 'exact', head: true })
          .eq('meeting_id', m.meeting_id)

        const start = new Date(m.started_at || m.created_at)
        const end = m.ended_at ? new Date(m.ended_at) : new Date()
        const diffMins = Math.round((end - start) / 60000)

        return {
          id: m.meeting_code,
          dbId: m.meeting_id,
          name: m.meeting_title,
          host: m.host?.full_name || 'Organizer',
          hostId: m.host_id,
          date: start.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
          time: start.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' }),
          duration: `${diffMins} min`,
          status: 'Completed',
          participantsCount: count || 1,
          enableAiAnalyzer: m.enable_ai_analyzer,
          enableAiAttendance: m.enable_ai_attendance
        }
      })
    )

    return res.status(200).json(formatted)
  } catch (err) {
    console.error('Get meeting history error:', err)
    return res.status(500).json({ message: 'Server error retrieving meeting history.' })
  }
}

// 13. SUBMIT TRANSCRIPT CHUNK (Whisper Speech-to-Text)
export const submitTranscriptChunk = async (req, res) => {
  console.log('[Transcript Chunk] Transcript endpoint called')
  try {
    // 1. Require valid authentication
    if (!req.user || !req.user.id) {
      return res.status(401).json({ message: 'Authentication required. Please sign in.' })
    }

    const { meetingId, speakerName, clientChunkId, chunkStartedAt } = req.body || {}
    
    // 2. Validate request payload
    if (!meetingId || typeof meetingId !== 'string' || meetingId.trim() === '') {
      return res.status(400).json({ message: 'Meeting ID is required.' })
    }

    const validChunkId = (typeof clientChunkId === 'string' && isUuid(clientChunkId.trim()))
      ? clientChunkId.trim()
      : null

    // Clamp client chunkStartedAt against server clock to tolerate minor clock skew without allowing wild timestamps
    const serverNowMs = Date.now()
    let resolvedChunkStartedAt = new Date(serverNowMs).toISOString()
    if (typeof chunkStartedAt === 'string' && chunkStartedAt.trim()) {
      const parsedMs = new Date(chunkStartedAt.trim()).getTime()
      if (!Number.isNaN(parsedMs)) {
        const diffMs = parsedMs - serverNowMs
        if (diffMs <= 60000 && diffMs >= -24 * 60 * 60 * 1000) {
          resolvedChunkStartedAt = new Date(parsedMs).toISOString()
        }
      }
    }

    // 3. Verify if the meeting exists and is active/waiting/locked
    const query = isUuid(meetingId)
      ? supabase.from('meetings').select('meeting_id, meeting_code, host_id, active_host_id, assigned_host_id, meeting_status, is_deleted, host:host_id ( full_name )').eq('meeting_id', meetingId)
      : supabase.from('meetings').select('meeting_id, meeting_code, host_id, active_host_id, assigned_host_id, meeting_status, is_deleted, host:host_id ( full_name )').eq('meeting_code', meetingId.trim().toUpperCase())

    const { data: meeting, error: mtgErr } = await query.maybeSingle()

    if (mtgErr) {
      console.error('[Transcript Chunk Error] Error checking meeting status:', mtgErr)
      return res.status(500).json({ message: 'Failed to verify meeting status.' })
    }

    if (!meeting || meeting.is_deleted === true) {
      return res.status(404).json({ message: 'Meeting not found or has been deleted.' })
    }

    if (meeting.meeting_status === 'Ended') {
      console.log('[Meeting Validation] Ignoring request because meeting has ended.')
      return res.status(400).json({ message: 'This meeting has already ended.' })
    }

    // 4. Verify from trusted database records that the authenticated user is authorized to contribute
    const userIdStr = String(req.user.id).trim().toLowerCase()
    const isOriginalHost = String(meeting.host_id || '').trim().toLowerCase() === userIdStr
    const isActiveHost = meeting.active_host_id && String(meeting.active_host_id).trim().toLowerCase() === userIdStr
    const isAssignedHost = meeting.assigned_host_id && String(meeting.assigned_host_id).trim().toLowerCase() === userIdStr

    let isAuthorized = isOriginalHost || isActiveHost || isAssignedHost
    let participantRecord = null

    if (!isAuthorized) {
      const { data: part, error: partErr } = await supabase
        .from('participants')
        .select('participant_id, participant_status, user:user_id ( full_name )')
        .eq('meeting_id', meeting.meeting_id)
        .eq('user_id', req.user.id)
        .maybeSingle()

      if (partErr) {
        console.error('[Transcript Chunk Error] Error checking participant status:', partErr)
        return res.status(500).json({ message: 'Failed to verify participant membership.' })
      }

      if (part && part.participant_status !== 'removed') {
        isAuthorized = true
        participantRecord = part
      }
    }

    if (!isAuthorized) {
      return res.status(403).json({ message: 'Access denied. You are not an authorized participant of this meeting.' })
    }

    // 5. Resolve trusted speaker identity from authenticated participant records or profile
    const resolvedSpeakerName =
      participantRecord?.user?.full_name ||
      req.user?.name ||
      req.user?.full_name ||
      (isOriginalHost ? (meeting.host?.full_name || 'Host') : null) ||
      (typeof speakerName === 'string' && speakerName.trim() ? speakerName.trim() : 'Participant')

    // 6. Validate audio chunk file BEFORE calling speech-to-text provider
    if (!req.file || !req.file.buffer) {
      console.error('[Transcript Chunk Error] Audio file NOT received in req.file')
      return res.status(400).json({ message: 'No audio chunk file uploaded.' })
    }

    console.log('[Transcript Chunk] Audio file received:', {
      fieldname: req.file.fieldname,
      mimetype: req.file.mimetype,
      size: req.file.size,
      meetingId: meeting.meeting_id
    })

    const apiKey = process.env.GROQ_API_KEY
    if (!apiKey) {
      console.warn('[Transcript Chunk Error] GROQ_API_KEY is missing.')
      return res.status(500).json({ message: 'Groq API key not configured on server.' })
    }

    const processTranscriptUpload = async () => {
      let dbClaimed = false
      let claimToken = null
      const isTestEnv = process.env.NODE_ENV !== 'production' && (process.env.NODE_ENV === 'test' || process.execArgv.includes('--test'))

      if (validChunkId) {
        // Check database claim RPC first for cross-process / concurrent duplicate protection
        if (typeof supabase.rpc === 'function') {
          let claimRows = null
          let claimErr = null
          try {
            const claimRes = await supabase.rpc('claim_transcript_chunk_tx', {
              p_meeting_id: meeting.meeting_id,
              p_user_id: req.user.id,
              p_client_chunk_id: validChunkId,
              p_lease_seconds: 90
            })
            claimRows = claimRes?.data
            claimErr = claimRes?.error
          } catch (claimRpcErr) {
            claimErr = claimRpcErr
          }

          if (claimErr) {
            if (!isTestEnv) {
              console.error('[Transcript Chunk Error] claim_transcript_chunk_tx failed in production:', claimErr.message || claimErr)
              return { status: 500, body: { message: 'Failed to claim transcript chunk.' } }
            }
            console.warn('[Transcript Chunk] claim_transcript_chunk_tx test mock fallback:', claimErr.message)
          } else if (Array.isArray(claimRows) && claimRows.length > 0) {
            if (!claimRows[0].claimed) {
              console.log(`[Transcript Chunk] Duplicate/in-flight chunk ${validChunkId} skipped (reason: ${claimRows[0].reason})`)
              return { status: 200, body: { message: 'Chunk already processed.', duplicate: true } }
            }
            dbClaimed = true
            claimToken = claimRows[0].claim_token || null
          }
        } else if (!isTestEnv) {
          console.error('[Transcript Chunk Error] supabase.rpc is unavailable in production.')
          return { status: 500, body: { message: 'Transcript claim RPC unavailable.' } }
        }

        // Test-mock fallback DB check if RPC is not mocked in unit tests
        if (!dbClaimed && isTestEnv) {
          const { data: existingChunk, error: existingErr } = await supabase
            .from('meeting_transcripts')
            .select('id')
            .eq('meeting_id', meeting.meeting_id)
            .eq('client_chunk_id', validChunkId)
            .maybeSingle()

          if (!existingErr && existingChunk) {
            console.log(`[Transcript Chunk] Duplicate chunk ${validChunkId} already stored. Skipping Groq call.`)
            return { status: 200, body: { message: 'Chunk already processed.', duplicate: true } }
          }
        }
      }

      const releaseClaim = async () => {
        if (dbClaimed && validChunkId && claimToken && typeof supabase.rpc === 'function') {
          try {
            await supabase.rpc('release_transcript_chunk_claim_tx', {
              p_meeting_id: meeting.meeting_id,
              p_client_chunk_id: validChunkId,
              p_claim_token: claimToken
            })
          } catch (relErr) {
            console.warn('[Transcript Chunk] release_transcript_chunk_claim_tx warning:', relErr.message)
          }
        }
      }

      const completeClaim = async () => {
        if (dbClaimed && validChunkId && claimToken && typeof supabase.rpc === 'function') {
          try {
            await supabase.rpc('complete_transcript_chunk_claim_tx', {
              p_meeting_id: meeting.meeting_id,
              p_client_chunk_id: validChunkId,
              p_claim_token: claimToken
            })
          } catch (compErr) {
            // Non-fatal: transcript is already persisted and self-healed on any future claim check
            console.warn('[Transcript Chunk] complete_transcript_chunk_claim_tx warning:', compErr.message)
          }
        }
      }

      try {
        const audioBuffer = req.file.buffer
        const audioMimeType = req.file.mimetype || 'audio/webm'

        // ── STEP 1: Transcription — verbose_json gives us raw text + detected language ──
        const transcriptFormData = new FormData()
        const transcriptBlob = new Blob([audioBuffer], { type: audioMimeType })
        transcriptFormData.append('file', transcriptBlob, 'audio.webm')
        transcriptFormData.append('model', 'whisper-large-v3')
        transcriptFormData.append('response_format', 'verbose_json')

        console.log('[Transcript Chunk] Step 1 — Sending audio to Groq Whisper (transcriptions, verbose_json)...')
        let groqTranscriptRes
        try {
          groqTranscriptRes = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${apiKey}` },
            body: transcriptFormData,
            signal: AbortSignal.timeout(8000)
          })
        } catch (fetchErr) {
          await releaseClaim()
          if (fetchErr.name === 'TimeoutError' || fetchErr.name === 'AbortError') {
            console.error('[Transcript Chunk Error] Groq transcriptions API request timed out after 8s.')
            return { status: 504, body: { message: 'Transcription request timed out.' } }
          }
          console.error('[Transcript Chunk Error] Groq transcriptions fetch network error:', fetchErr.message)
          return { status: 502, body: { message: 'Failed to connect to transcription service.' } }
        }

        if (!groqTranscriptRes.ok) {
          await releaseClaim()
          const errorText = await groqTranscriptRes.text()
          console.error('[Transcript Chunk Error] Groq transcriptions API returned error status:', groqTranscriptRes.status, 'Body:', errorText)
          if (groqTranscriptRes.status === 429) {
            const retryAfter = groqTranscriptRes.headers?.get?.('retry-after') || null
            return {
              status: 429,
              retryAfter,
              body: { message: 'Transcription rate limit reached. Please retry shortly.' }
            }
          }
          return { status: 500, body: { message: 'Failed to transcribe audio chunk.' } }
        }

        const transcriptResult = await groqTranscriptRes.json()
        console.log('[Transcript Chunk] Whisper transcription response received')

        const transcribedText = transcriptResult.text ? transcriptResult.text.trim() : ''
        const detectedLanguage = (transcriptResult.language || '').toLowerCase().trim()

        console.log(`[Transcript Chunk] Transcription completed: length=${transcribedText.length} chars, language="${detectedLanguage || 'unknown'}"`)

        // ── Skip empty transcripts or typical silent Whisper hallucinations ──────
        const HALLUCINATIONS = [
          'you', 'thank you', 'subtitles by', 'subtitles', 'thanks for watching',
          'bye', 'hello', 'uh', 'um', 'please subscribe', 'subscribe'
        ]
        const isHallucination = transcribedText.length < 5 && HALLUCINATIONS.includes(transcribedText.toLowerCase())

        if (!transcribedText || isHallucination) {
          await completeClaim()
          console.log(`[Transcript Chunk] Silence or empty response (isHallucination: ${isHallucination}), skipping DB insert.`)
          return { status: 200, body: { message: 'Chunk processed successfully.', text: transcribedText } }
        }

        // ── STEP 2: Determine if translation is needed ───────────────────────────
        const TRANSLATE_LANGUAGES = new Set(['telugu', 'hindi'])
        const needsTranslation = TRANSLATE_LANGUAGES.has(detectedLanguage)

        // ── STEP 2a: Unicode/script-aware corruption guard ───────────────────────
        const TELUGU_REGEX     = /[\u0C00-\u0C7F]/u
        const DEVANAGARI_REGEX = /[\u0900-\u097F]/u
        const LATIN_REGEX      = /[A-Za-z]/

        let scriptCorruptionSuspected = false

        if (needsTranslation) {
          if (detectedLanguage === 'telugu') {
            const hasTeluguChars = TELUGU_REGEX.test(transcribedText)
            const hasLatinChars  = LATIN_REGEX.test(transcribedText)
            if (!hasTeluguChars && !hasLatinChars) {
              scriptCorruptionSuspected = true
              console.warn('[Transcript Chunk] Script corruption suspected: detected="telugu" but text has no Telugu (U+0C00-U+0C7F) or Latin chars. Storing raw only.')
            } else {
              console.log(`[Transcript Chunk] Telugu script validation passed — hasTeluguChars:${hasTeluguChars} hasLatinChars:${hasLatinChars}`)
            }
          } else if (detectedLanguage === 'hindi') {
            const hasDevanagariChars = DEVANAGARI_REGEX.test(transcribedText)
            const hasLatinChars      = LATIN_REGEX.test(transcribedText)
            if (!hasDevanagariChars && !hasLatinChars) {
              scriptCorruptionSuspected = true
              console.warn('[Transcript Chunk] Script corruption suspected: detected="hindi" but text has no Devanagari (U+0900-U+097F) or Latin chars. Storing raw only.')
            } else {
              console.log(`[Transcript Chunk] Hindi script validation passed — hasDevanagariChars:${hasDevanagariChars} hasLatinChars:${hasLatinChars}`)
            }
          }
        }

        // ── STEP 3: Translation — uses ORIGINAL AUDIO BUFFER, not the transcript text ──
        let englishTranscript = null

        if (needsTranslation && !scriptCorruptionSuspected) {
          try {
            console.log(`[Transcript Chunk] Step 3 — Sending ORIGINAL AUDIO to Groq /audio/translations (language: ${detectedLanguage})...`)
            const translationFormData = new FormData()
            const translationBlob = new Blob([audioBuffer], { type: audioMimeType })
            translationFormData.append('file', translationBlob, 'audio.webm')
            translationFormData.append('model', 'whisper-large-v3')
            translationFormData.append('prompt', 'Technical meeting: software, APIs, databases, programming, deployment.')

            const groqTranslationRes = await fetch('https://api.groq.com/openai/v1/audio/translations', {
              method: 'POST',
              headers: { 'Authorization': `Bearer ${apiKey}` },
              body: translationFormData,
              signal: AbortSignal.timeout(8000)
            })

            if (!groqTranslationRes.ok) {
              const errText = await groqTranslationRes.text()
              console.warn(`[Transcript Chunk] Translation API returned ${groqTranslationRes.status} — storing raw only. Body:`, errText)
            } else {
              const translationResult = await groqTranslationRes.json()
              const translatedText = translationResult.text ? translationResult.text.trim() : ''
              if (translatedText) {
                englishTranscript = translatedText
                console.log(`[Transcript Chunk] Translation completed for language="${detectedLanguage}": length=${englishTranscript.length} chars`)
              } else {
                console.warn('[Transcript Chunk] Translation API returned empty text — storing raw only.')
              }
            }
          } catch (translationErr) {
            if (translationErr.name === 'TimeoutError' || translationErr.name === 'AbortError') {
              console.warn('[Transcript Chunk] Translation call timed out after 8s — storing raw only.')
            } else {
              console.warn('[Transcript Chunk] Translation call failed (non-fatal) — storing raw only. Error:', translationErr.message)
            }
          }
        } else if (!needsTranslation) {
          englishTranscript = transcribedText
          console.log(`[Transcript Chunk] Language="${detectedLanguage || 'unknown'}" — no translation needed; english_transcript = transcript`)
        } else {
          console.log('[Transcript Chunk] Skipping translation due to script corruption guard — storing raw only.')
        }

        // ── STEP 4: Persist to Supabase (atomic RPC when claimToken is held) ──
        console.log(`[Transcript Chunk] Persisting chunk: meetingId=${meeting.meeting_id}, speaker="${resolvedSpeakerName}", language="${detectedLanguage || 'unknown'}", length=${transcribedText.length}`)

        if (dbClaimed && validChunkId && claimToken && typeof supabase.rpc === 'function') {
          const { data: persistRows, error: persistErr } = await supabase.rpc('persist_transcript_chunk_tx', {
            p_meeting_id: meeting.meeting_id,
            p_client_chunk_id: validChunkId,
            p_claim_token: claimToken,
            p_speaker_name: resolvedSpeakerName,
            p_transcript: transcribedText,
            p_english_transcript: englishTranscript,
            p_language: detectedLanguage || null,
            p_chunk_started_at: resolvedChunkStartedAt
          })

          if (persistErr) {
            // In production, NEVER bypass atomic persistence with non-atomic .insert()
            if (!isTestEnv) {
              await releaseClaim()
              console.error('[Transcript Chunk Error] Atomic persist_transcript_chunk_tx failed:', persistErr)
              return { status: 500, body: { message: 'Failed to save transcript chunk atomically.' } }
            }
            console.warn('[Transcript Chunk] persist_transcript_chunk_tx test mock fallback:', persistErr.message)
          } else if (Array.isArray(persistRows) && persistRows.length > 0) {
            if (!persistRows[0].persisted) {
              console.warn(`[Transcript Chunk] Stale or invalid claim rejected on persist (${persistRows[0].reason}).`)
              return {
                status: 409,
                body: { message: 'Transcript claim expired or superseded.', reason: persistRows[0].reason }
              }
            }
            console.log('[Transcript Chunk] Atomic persist + claim completion successful')
            return { status: 200, body: { message: 'Chunk processed successfully.', text: transcribedText } }
          } else if (!isTestEnv) {
            await releaseClaim()
            console.error('[Transcript Chunk Error] Atomic persist_transcript_chunk_tx returned empty result in production.')
            return { status: 500, body: { message: 'Failed to save transcript chunk atomically.' } }
          }
        }

        // Non-atomic .insert() path is allowed ONLY for unkeyed legacy requests (!validChunkId) or test mocks (isTestEnv)
        if (validChunkId && !isTestEnv) {
          await releaseClaim()
          console.error('[Transcript Chunk Error] Atomic persistence required for keyed chunks in production.')
          return { status: 500, body: { message: 'Failed to save transcript chunk atomically.' } }
        }

        const insertPayload = {
          meeting_id: meeting.meeting_id,
          speaker_name: resolvedSpeakerName,
          transcript: transcribedText,
          english_transcript: englishTranscript,
          language: detectedLanguage || null,
          chunk_started_at: resolvedChunkStartedAt
        }
        if (validChunkId) {
          insertPayload.client_chunk_id = validChunkId
        }

        let { error: insertErr } = await supabase
          .from('meeting_transcripts')
          .insert([insertPayload])

        // Backward-compatible fallback if new columns aren't migrated yet
        if (insertErr && (isColumnNotFoundError(insertErr, 'chunk_started_at') || isColumnNotFoundError(insertErr, 'client_chunk_id'))) {
          delete insertPayload.chunk_started_at
          delete insertPayload.client_chunk_id
          const retryInsert = await supabase
            .from('meeting_transcripts')
            .insert([insertPayload])
          insertErr = retryInsert.error
        }

        if (insertErr) {
          if (insertErr.code === '23505') {
            await completeClaim()
            return { status: 200, body: { message: 'Chunk already processed.', duplicate: true } }
          }
          await releaseClaim()
          console.error('[Transcript Chunk Error] Supabase insert failed:', insertErr)
          return { status: 500, body: { message: 'Failed to save transcript chunk to database.' } }
        }

        await completeClaim()
        console.log('[Transcript Chunk] Insert successful')
        return { status: 200, body: { message: 'Chunk processed successfully.', text: transcribedText } }
      } catch (unexpectedErr) {
        await releaseClaim()
        throw unexpectedErr
      }
    }

    let result
    if (validChunkId) {
      const claimKey = `${meeting.meeting_id}:${validChunkId}`
      if (inFlightTranscriptChunks.has(claimKey)) {
        result = await inFlightTranscriptChunks.get(claimKey)
      } else {
        const promise = processTranscriptUpload().finally(() => {
          inFlightTranscriptChunks.delete(claimKey)
        })
        inFlightTranscriptChunks.set(claimKey, promise)
        result = await promise
      }
    } else {
      result = await processTranscriptUpload()
    }

    if (result.retryAfter) {
      res.setHeader('Retry-After', result.retryAfter)
    }
    if (result.status === 504) {
      return res.status(504).json({ message: 'Transcription request timed out.' })
    }
    return res.status(result.status).json(result.body)
  } catch (err) {
    console.error('[Transcript Chunk Error] Exception caught:', err)
    return res.status(500).json({ message: err.message || 'Server error transcribing audio chunk.' })
  }
}


/**
 * Call summary LLM with NVIDIA NIM (Nemotron 3 Ultra) as primary provider,
 * and Groq as optional fallback.
 * 
 * Safe rules:
 * - Reads NVIDIA_API_KEY, NVIDIA_MODEL, NVIDIA_BASE_URL from process.env
 * - Model default: nvidia/nemotron-3-ultra-550b-a55b
 * - Base URL default: https://integrate.api.nvidia.com/v1
 * - Conservative output token limits
 * - Never log API keys or authentication secrets
 * - Logs provider=NVIDIA or provider=GROQ_FALLBACK
 * - Safe single fallback without infinite retry loops
 */
const callSummaryLLM = async ({ messages, temperature = 0.2, maxTokens = 6000, transcriptChars = 0, isJson = true }) => {
  const nvidiaApiKey = process.env.NVIDIA_API_KEY
  const nvidiaModel = process.env.NVIDIA_MODEL || 'nvidia/nemotron-3-ultra-550b-a55b'
  const nvidiaBaseUrl = (process.env.NVIDIA_BASE_URL || 'https://integrate.api.nvidia.com/v1').replace(/\/+$/, '')
  const groqApiKey = process.env.GROQ_API_KEY

  let lastError = null

  // ── 1. Try NVIDIA NIM (Primary Provider) ──────────────────────────────────
  if (nvidiaApiKey && nvidiaApiKey.trim()) {
    try {
      console.log(`[Summary Generation] Dispatching request to primary provider=NVIDIA model=${nvidiaModel} transcript_chars=${transcriptChars}`)

      const payload = {
        model: nvidiaModel,
        messages,
        temperature,
        max_tokens: maxTokens
      }
      if (isJson) {
        payload.response_format = { type: 'json_object' }
      }

      const res = await fetch(`${nvidiaBaseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${nvidiaApiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload)
      })

      if (res.ok) {
        const data = await res.json()
        const content = data.choices?.[0]?.message?.content || ''
        if (content) {
          console.log(`[Summary Generation] provider=NVIDIA model=${nvidiaModel} transcript_chars=${transcriptChars} status=success`)
          return { content, provider: 'NVIDIA' }
        }
        throw new Error('NVIDIA API returned empty message content.')
      } else {
        const errText = await res.text().catch(() => '')
        console.warn(`[Summary Generation] provider=NVIDIA model=${nvidiaModel} transcript_chars=${transcriptChars} status=failed http_status=${res.status}`)
        lastError = new Error(`NVIDIA API HTTP ${res.status}: ${errText.slice(0, 200)}`)
      }
    } catch (err) {
      console.warn(`[Summary Generation] provider=NVIDIA model=${nvidiaModel} transcript_chars=${transcriptChars} status=failed error="${err.message}"`)
      lastError = err
    }
  } else {
    console.warn('[Summary Generation] NVIDIA_API_KEY is not configured. Checking for fallback provider...')
    lastError = new Error('NVIDIA_API_KEY not configured')
  }

  // ── 2. Fallback to Groq (Only if available & safe) ─────────────────────────
  if (groqApiKey && groqApiKey.trim()) {
    try {
      const groqModel = 'openai/gpt-oss-120b'
      console.log(`[Summary Generation] Attempting fallback provider=GROQ_FALLBACK model=${groqModel} transcript_chars=${transcriptChars}`)

      const payload = {
        model: groqModel,
        messages,
        temperature: Math.min(temperature, 0.1),
        max_tokens: Math.min(maxTokens, 4000)
      }
      if (isJson) {
        payload.response_format = { type: 'json_object' }
      }

      const groqRes = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${groqApiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload)
      })

      if (groqRes.ok) {
        const groqData = await groqRes.json()
        const content = groqData.choices?.[0]?.message?.content || ''
        if (content) {
          console.log(`[Summary Generation] provider=GROQ_FALLBACK model=${groqModel} transcript_chars=${transcriptChars} status=success`)
          return { content, provider: 'GROQ_FALLBACK' }
        }
        throw new Error('Groq fallback returned empty message content.')
      } else {
        const errText = await groqRes.text().catch(() => '')
        console.error(`[Summary Generation] provider=GROQ_FALLBACK status=failed http_status=${groqRes.status}`)
        throw new Error(`Groq fallback HTTP ${groqRes.status}: ${errText.slice(0, 200)}`)
      }
    } catch (groqErr) {
      console.error(`[Summary Generation] provider=GROQ_FALLBACK status=failed error="${groqErr.message}"`)
      throw lastError || groqErr
    }
  }

  throw lastError || new Error('No LLM provider available on the server.')
}

// 14. GENERATE SUMMARY (meeting-type-aware, detail-preserving, NVIDIA primary)
export const generateSummary = async (req, res) => {
  try {
    const { meetingId } = req.body
    if (!meetingId) {
      return res.status(400).json({ message: 'Meeting ID is required.' })
    }

    // Ownership authorization: Only the Original Host can generate summary for completed meeting
    const auth = await authorizeHost(meetingId, req.user.id, 'ownership')
    if (!auth.passed) {
      return res.status(auth.status).json({ message: auth.message })
    }

    const nvidiaApiKey = process.env.NVIDIA_API_KEY
    const groqApiKey = process.env.GROQ_API_KEY
    if (!nvidiaApiKey && !groqApiKey) {
      console.error('[Summary Configuration Error] Neither NVIDIA_API_KEY nor GROQ_API_KEY is configured on the server.')
      return res.status(500).json({ message: 'AI summary generator is not configured on the server.' })
    }

    // 1. Fetch transcripts ordered by chunk_started_at ASC (fallback created_at ASC)
    // Prefer english_transcript (set for English audio or after Telugu/Hindi translation).
    // Falls back to transcript (raw Whisper output) for old rows or failed translations.
    let { data: chunks, error: fetchErr } = await supabase
      .from('meeting_transcripts')
      .select('speaker_name, transcript, english_transcript, chunk_started_at, created_at')
      .eq('meeting_id', meetingId)
      .order('chunk_started_at', { ascending: true, nullsFirst: false })
      .order('created_at', { ascending: true })

    if (fetchErr && isColumnNotFoundError(fetchErr, 'chunk_started_at')) {
      const fallbackChunks = await supabase
        .from('meeting_transcripts')
        .select('speaker_name, transcript, english_transcript, created_at')
        .eq('meeting_id', meetingId)
        .order('created_at', { ascending: true })
      chunks = fallbackChunks.data
      fetchErr = fallbackChunks.error
    }

    if (fetchErr) throw fetchErr

    if (!chunks || chunks.length === 0) {
      return res.status(400).json({
        message: 'No transcript available. AI Analyzer was disabled or transcript capture failed.'
      })
    }

    const sortedChunks = [...chunks].sort((a, b) => {
      const tA = new Date(a.chunk_started_at || a.created_at || 0).getTime()
      const tB = new Date(b.chunk_started_at || b.created_at || 0).getTime()
      if (tA !== tB) return tA - tB
      return new Date(a.created_at || 0).getTime() - new Date(b.created_at || 0).getTime()
    })

    // 2. Concatenate transcripts preserving chronological speaker order.
    const transcriptText = sortedChunks
      .map(c => `${c.speaker_name}: ${c.english_transcript || c.transcript}`)
      .join('\n')

    console.log('[Summary Generation Request]')
    console.log(`  meeting_id=${meetingId}`)
    console.log(`  transcript_chunks=${chunks.length}`)
    console.log(`  transcript_length=${transcriptText.length} chars`)
    // Log how many chunks had english_transcript vs raw fallback
    const englishChunks = chunks.filter(c => c.english_transcript != null).length
    console.log(`  english_transcript_chunks=${englishChunks}/${chunks.length} (rest use raw transcript fallback)`)

    // ── STEP 1: Classify meeting type ─────────────────────────────────────────
    //
    // Three-layer approach:
    //   Layer 1 – Generic educational signal heuristic (topic-agnostic, fast)
    //   Layer 2 – LLM classification (intent-focused, not subject-focused)
    //   Layer 3 – Heuristic safeguard: override "General Discussion" when
    //             Layer 1 finds strong educational signals
    //
    // IMPORTANT: No hardcoded subjects, technology names, or domain words.
    // Classification is based purely on INTENT (teaching vs. working).
    // ────────────────────────────────────────────────────────────────────────

    // ── Layer 1: Generic educational signal heuristic ────────────────────────
    // Detects topic-agnostic teaching/learning intent from the transcript text.
    // Returns a signal count and a boolean isEducational determination.
    const detectEducationalSignals = (text) => {
      const t = text.toLowerCase()
      let intentCount = 0
      let definitionCount = 0
      let enumerationCount = 0
      let explanatoryCount = 0

      // Teaching intent phrases — topic-agnostic instructional language
      const intentPatterns = [
        /\btoday (we|i|let'?s) (will |are |'re )?(learn|understand|study|discuss|cover|look at|go through|explain|talk about)\b/,
        /\blet'?s (learn|understand|study|look at|go through|talk about|explore)\b/,
        /\bi('?ll| will| am going to) (explain|teach|show|demonstrate|walk you through|go over)\b/,
        /\bthis (session|class|lecture|lesson|tutorial|module|unit)\b/,
        /\bby the end of (this|today|the session|the class)\b/,
        /\bpay attention\b/,
        /\btake (notes?|note of)\b/,
        /\bany (questions?|doubts?|clarifications?)\b/,
        /\bdoes (anyone|somebody|everyone) (understand|know|remember|recall|have questions)\b/,
        /\b(instructor|professor|teacher|trainer|tutor)\b/,
        /\b(students?|learners?|class|audience)\b.*\b(understand|know|see)\b/,
        /\bwe can (now|next|also|then|further)\b.*\b(see|learn|understand|look at|discuss|cover)\b/,
      ]

      // Definition patterns — explicit explanation of concepts
      const definitionPatterns = [
        /\b(is|are) (defined|known) as\b/,
        /\bthe definition of\b/,
        /\bwhat (is|are) (a |an |the )?\w+/,
        /\b(basically|simply|essentially|technically|formally) (it|this|that|they) (is|are|means|refers|works)\b/,
        /\bin other words\b/,
        /\bto put it (simply|differently|another way)\b/,
        /\bthink of it as\b/,
        /\bit means (that|when|if)?\b/,
        /\bthat is[,:]?\s/,
        /\bi\.?e\.?\b/,
      ]

      // Enumeration patterns — teaching structure signals
      const enumerationPatterns = [
        /\bthere are (\d+|one|two|three|four|five|six|seven|eight|nine|ten|multiple|several|many|different) (types?|kinds?|forms?|ways?|steps?|stages?|phases?|methods?|components?|parts?|categories?|pillars?|properties?|features?|aspects?|elements?|principles?|rules?|cases?|conditions?|levels?|modes?)\b/,
        /\bthe (first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|last|next|final|another|one more) (type|kind|form|way|step|stage|phase|method|category|component|pillar|property|feature)\b/,
        /\bnumber (one|two|three|four|five|six|1|2|3|4|5|6)[,: ]/,
        /\bpoint (one|two|three|four|five|1|2|3|4|5)[,: ]/,
        /\b(examples?|for example|for instance|e\.?g\.?)[,: ]/,
        /\bsuch as\b/,
        /\bnamely\b/,
        /\bfirstly[,: ]/,
        /\bsecondly[,: ]/,
      ]

      // Explanatory/analytical language
      const explanatoryPatterns = [
        /\bhow (does|do|it|this|that) (work|function|happen|occur|operate|behave)\b/,
        /\bwhy (is|are|does|do|would|should|can|could|did)\b/,
        /\bthe (reason|purpose|goal|aim|advantage|benefit|disadvantage|use|usage|application) (is|of|for|behind)\b/,
        /\bused (for|to|when|in|by)\b/,
        /\b(helps?|allows?|enables?|prevents?|ensures?|provides?|offers?) (us|you|the .{0,20})\b/,
        /\bunderstand (how|why|what|when|where)\b/,
        /\bthe concept of\b/,
        /\bthe difference between\b/,
        /\badvantage(s)? of\b/,
        /\bdisadvantage(s)? of\b/,
        /\bcompared to\b/,
      ]

      for (const p of intentPatterns)      { if (p.test(t)) intentCount++ }
      for (const p of definitionPatterns)  { if (p.test(t)) definitionCount++ }
      for (const p of enumerationPatterns) { if (p.test(t)) enumerationCount++ }
      for (const p of explanatoryPatterns) { if (p.test(t)) explanatoryCount++ }

      const totalSignals = intentCount + definitionCount + enumerationCount + explanatoryCount
      const signals = []
      if (intentCount > 0)      signals.push(`intent(${intentCount})`)
      if (definitionCount > 0)  signals.push(`definition(${definitionCount})`)
      if (enumerationCount > 0) signals.push(`enumeration(${enumerationCount})`)
      if (explanatoryCount > 0) signals.push(`explanatory(${explanatoryCount})`)

      // Threshold: high confidence = 1 intent + 3+ total, or 2+ defs + 4+ total, or 6+ total
      const isEducational = (intentCount >= 1 && totalSignals >= 3)
        || (definitionCount >= 2 && totalSignals >= 4)
        || (enumerationCount >= 2 && totalSignals >= 3)
        || (totalSignals >= 6)

      return { intentCount, definitionCount, enumerationCount, explanatoryCount, totalSignals, signals, isEducational }
    }

    const heuristic = detectEducationalSignals(transcriptText.slice(0, 8000))
    const heuristicType = heuristic.isEducational ? 'Educational / Lecture' : null

    console.log('[Meeting Classification - Layer 1 Heuristic]')
    console.log(`  educational_signals=[${heuristic.signals.join(', ')}]`)
    console.log(`  total_signals=${heuristic.totalSignals}`)
    console.log(`  heuristic_verdict=${heuristicType || 'non-educational'}`)

    // ── Layer 2: LLM classification (intent-focused) ──────────────────────────
    let meetingType = 'General Discussion'
    try {
      const classifyMessages = [
        {
          role: 'system',
          content: `You are a meeting intent classifier. Read the transcript and output ONLY {"meetingType": "<value>"}.

Your job is to determine the PRIMARY INTENT of the meeting — not the subject matter.

Choose exactly one value:

- "Educational / Lecture" — The meeting's primary intent is TEACHING or LEARNING. One or more people are explaining concepts, giving definitions, describing how things work, listing types/stages/steps, demonstrating processes, or answering questions from learners. The subject can be ANYTHING: science, technology, history, law, medicine, cooking, music, finance — it does not matter. If someone is teaching and others are learning, choose this.

- "Technical / Development" — A team of professionals working together on a software project (sprint planning, code review, bug triage, system design, architecture discussion). The intent is to make decisions or coordinate work among team members — NOT to teach concepts to learners.

- "Business / Professional" — Business strategy, HR, sales, finance, project management, client meetings, or organizational planning among colleagues or clients.

- "General Discussion" — LAST RESORT ONLY. Use only when the meeting clearly does not involve teaching/learning, technical team work, or business matters. Ordinary personal conversations, casual chat, or unclassifiable content.

DECISION RULE:
Ask yourself: "Is someone primarily explaining or teaching something to someone else?"
- YES → "Educational / Lecture"
- NO, but it's a team technical work meeting → "Technical / Development"
- NO, but it's a business meeting → "Business / Professional"
- None of the above → "General Discussion"

IMPORTANT: The same subject (e.g. programming, networking) can appear in different types:
- A lecture about programming → "Educational / Lecture"
- A sprint planning meeting about a programming project → "Technical / Development"
The difference is INTENT, not SUBJECT.

Output ONLY valid JSON with no explanation: {"meetingType": "<one of the four values above>"}`
        },
        {
          role: 'user',
          content: `Classify this transcript:\n\n${transcriptText.slice(0, 5000)}`
        }
      ]

      const classifyResult = await callSummaryLLM({
        messages: classifyMessages,
        temperature: 0.0,
        maxTokens: 60,
        transcriptChars: transcriptText.length,
        isJson: true
      })

      const rawClassify = classifyResult.content || '{}'
      const parsedClassify = JSON.parse(rawClassify.replace(/```json/gi, '').replace(/```/g, '').trim())
      if (parsedClassify.meetingType && typeof parsedClassify.meetingType === 'string') {
        meetingType = parsedClassify.meetingType
      }
    } catch (classifyErr) {
      console.warn('[Summary Classification Warning] LLM classification failed, using heuristic or default:', classifyErr.message)
    }

    console.log('[Meeting Classification - Layer 2 LLM]')
    console.log(`  llm_type=${meetingType}`)

    // ── Layer 3: Heuristic safeguard ──────────────────────────────────────────
    // If the LLM returns "General Discussion" but the heuristic strongly
    // detected educational signals, override to "Educational / Lecture".
    // This prevents LLM misclassification for transcripts with clear teaching
    // intent, without hardcoding any subject or domain knowledge.
    const llmType = meetingType
    if (meetingType === 'General Discussion' && heuristic.isEducational) {
      meetingType = 'Educational / Lecture'
      console.log('[Meeting Classification - Layer 3 Safeguard]')
      console.log(`  override: "General Discussion" → "Educational / Lecture"`)
      console.log(`  reason: heuristic detected ${heuristic.totalSignals} educational signals`)
      console.log(`  signals=[${heuristic.signals.join(', ')}]`)
    }

    console.log('[Meeting Classification - Final]')
    console.log(`  llm_type=${llmType}`)
    console.log(`  educational_signals=[${heuristic.signals.join(', ')}]`)
    console.log(`  final_type=${meetingType}`)

    // ── STEP 2: Type-specific prompt ──────────────────────────────────────────
    let systemPrompt
    let expectedSchema

    if (meetingType === 'Educational / Lecture') {
      systemPrompt = `You are an expert educational content analyst and note-taker.

Your task: analyze this educational or explanatory transcript and produce DETAILED, HIGHLY STRUCTURED study notes in JSON format.

=== CORE PRINCIPLE: GENERIC RECURSIVE HIERARCHY ===

The transcript may be about ANY subject: programming, math, science, history, law, business, medicine, engineering, or anything else.
Do NOT assume or expect any specific domain. Extract the structure from what the speaker actually says.

Every concept, category, type, stage, component, method, algorithm, rule, or classification encountered in the transcript is a NODE.
All nodes share the same structure. A node may contain child nodes. Children may contain their own children. There is no fixed meaning for any depth level — the depth reflects the natural hierarchy in the transcript.

=== ENUMERATION DETECTION ===

When the speaker explicitly introduces multiple items under a topic (using phrases such as "there are N X's", "the types are", "the stages are", "the methods include", "categories are", "the forms are", "the pillars are", "the components are", "the phases are", "the cases are", "the properties are", or any similar phrasing), you MUST:
1. Create a separate child node for EACH item. Never collapse them into a single description.
2. If any of those items itself has sub-items, nest those under that child node.
3. The number of children must match exactly what the speaker says. If speaker says 4, create 4. If speaker says 2, create 2.

=== ANTI-HALLUCINATION RULES (STRICT) ===
- ONLY include content actually stated in the transcript.
- If a definition was not given: write "Not explicitly explained in the meeting."
- If no example was given: write "No specific example was provided in the meeting."
- Do NOT add textbook knowledge not mentioned by the speaker.
- Do NOT invent definitions, examples, code, or explanations.

=== FIELD RULES ===
- definition: The definition as stated by the speaker. Not a paragraph summary.
- explanation: How the speaker elaborated or explained it. Keep separate from definition.
- purpose: Why it is used, what problem it solves — only if the speaker mentioned it.
- characteristics: Bullet list of properties mentioned. Empty array if none.
- example: A specific example the speaker gave. Quote or paraphrase from transcript.
- analogy: Any comparison or analogy the speaker used. Empty string if none.
- codeExample: Verbatim short code/pseudocode if the speaker wrote or said it inline for a concept. Empty string if none.
- importantPoints: Bullet list of notable facts or warnings mentioned. Empty array if none.
- children: Array of child nodes for any sub-items, sub-types, sub-stages, sub-categories, sub-methods, etc.

=== COMPLETE SOURCE CODE & CODE EXPLANATION (CRITICAL FOR LECTURES WITH CODE) ===
When the lecture contains or explains programming code:
1. Generate all the lecture notes, concepts, and hierarchy first. Do not remove or truncate lecture content.
2. At the end, populate the "programs" array.
   Each item in "programs" must contain:
   - "title": Clear title for the program (e.g. "Binary Search Tree Implementation in Python").
   - "language": Programming language (e.g. "python", "javascript", "cpp", "c", "java", etc.).
   - "sourceCode": The full, complete, runnable program with proper indentation, line breaks, imports/headers, functions, and main execution entry point as demonstrated or explained in the lecture.
     - If code was demonstrated in multiple fragments during the lecture, reconstruct them into the complete program only when supported by the transcript.
     - If the lecture contains multiple independent programs, create a separate entry in the "programs" array for each independent program.
     - Do NOT invent or fabricate missing code. If parts were omitted in the lecture, state what was omitted inside comments rather than hallucinating fake code.
   - "explanation": Comprehensive step-by-step student-friendly code explanation immediately matching that program:
     - Header files, imports, and libraries.
     - Variables, constants, and data types.
     - Functions, classes, and their purposes.
     - Conditions, loops, and control flow.
     - Step-by-step execution logic and data flow.
     - Expected inputs, outputs, and sample execution.
3. If the lecture contains NO programming code or software implementation:
   Set "programs": []. NEVER create empty or dummy code blocks for non-programming lectures.

=== OUTPUT FORMAT ===

{
  "meetingType": "Educational / Lecture",
  "overview": "2-4 sentence summary of what the session covered.",
  "nodes": [
    {
      "name": "Name of this concept, topic, category, or item as stated in the transcript",
      "definition": "Definition as stated. If not given: 'Not explicitly explained in the meeting.'",
      "explanation": "Elaboration by the speaker. Empty string if covered by children.",
      "purpose": "Why it exists or is used, if mentioned. Empty string otherwise.",
      "characteristics": ["characteristic 1", "characteristic 2"],
      "example": "Example from transcript. If none: 'No specific example was provided in the meeting.'",
      "analogy": "Any analogy used. Empty string if none.",
      "codeExample": "Short snippet if mentioned verbatim. Empty string if none.",
      "importantPoints": ["important point 1"],
      "children": [
        {
          "name": "Child name — a sub-type, sub-stage, sub-method, category item, or nested concept",
          "definition": "...",
          "explanation": "...",
          "purpose": "",
          "characteristics": [],
          "example": "...",
          "analogy": "",
          "codeExample": "",
          "importantPoints": [],
          "children": []
        }
      ]
    }
  ],
  "keyPoints": ["Overall key takeaway 1", "Key takeaway 2"],
  "programs": [
    {
      "title": "Title of Program",
      "language": "python",
      "sourceCode": "# Complete, runnable, indented source code",
      "explanation": "Step-by-step explanation covering imports, functions, execution flow, inputs/outputs, and expected output."
    }
  ],
  "decisionsMade": [],
  "actionItems": []
}`
      expectedSchema = 'educational'

    } else if (meetingType === 'Technical / Development') {
      systemPrompt = `You are an expert technical meeting analyst.

Analyze this technical meeting transcript and produce a structured JSON summary.

CRITICAL RULES:
- Only include content actually discussed. Never invent technical details.
- Preserve code snippets, commands, or technical specifications mentioned.
- Be specific about technical decisions and their rationale.

REQUIRED JSON SCHEMA:
{
  "meetingType": "Technical / Development",
  "overview": "2-4 sentence overview of the technical meeting.",
  "topicsDiscussed": [
    {
      "title": "Topic/Problem Title",
      "description": "Detailed technical description of what was discussed, including architecture, implementation details, and technical reasoning."
    }
  ],
  "technicalDetails": [
    {
      "area": "Area name (e.g. Architecture, API Design, Database)",
      "detail": "Specific technical detail or decision discussed.",
      "codeOrExample": "Any code, command, query, or technical example mentioned. Empty string if none."
    }
  ],
  "issuesDiscussed": ["Issue 1 discussed", "Issue 2 discussed"],
  "keyPoints": ["Key technical takeaway 1", "Key technical takeaway 2"],
  "decisionsMade": ["Technical decision 1", "Technical decision 2"],
  "actionItems": [
    {
      "assignee": "Person name or empty string",
      "task": "Specific task"
    }
  ],
  "nextSteps": ["Next step 1", "Next step 2"]
}`
      expectedSchema = 'technical'

    } else if (meetingType === 'Business / Professional') {
      systemPrompt = `You are an expert business meeting analyst.

Analyze this business meeting transcript and produce a structured JSON summary.

CRITICAL RULES:
- Only include content actually discussed. Never invent decisions, owners, or deadlines.
- If assignees or deadlines are explicitly mentioned, include them. Otherwise leave empty.

REQUIRED JSON SCHEMA:
{
  "meetingType": "Business / Professional",
  "overview": "2-4 sentence overview of the meeting purpose and outcome.",
  "topicsDiscussed": [
    {
      "title": "Topic Title",
      "description": "Detailed description of what was discussed, including context and important points raised."
    }
  ],
  "keyPoints": ["Important point 1", "Important point 2"],
  "decisionsMade": ["Decision 1 with context", "Decision 2 with context"],
  "actionItems": [
    {
      "assignee": "Person name or empty string if not explicitly assigned",
      "task": "Specific task with context",
      "deadline": "Deadline if mentioned, otherwise empty string"
    }
  ],
  "openQuestions": ["Unresolved question or issue 1", "Unresolved question 2"]
}`
      expectedSchema = 'business'

    } else {
      // General Discussion
      systemPrompt = `You are an expert meeting analyst.

Analyze this meeting transcript and produce a structured JSON summary.

CRITICAL RULES:
- Only include content actually discussed. Never invent information.
- Be proportionally detailed — longer discussions get more detail.

REQUIRED JSON SCHEMA:
{
  "meetingType": "General Discussion",
  "overview": "2-4 sentence overview of the meeting.",
  "topicsDiscussed": [
    {
      "title": "Topic Title",
      "description": "Detailed description of what was discussed about this topic."
    }
  ],
  "keyPoints": ["Key point 1", "Key point 2"],
  "decisionsMade": ["Decision 1", "Decision 2"],
  "actionItems": [
    {
      "assignee": "Person name or empty string",
      "task": "Task description"
    }
  ]
}`
      expectedSchema = 'general'
    }

    // ── STEP 3: Generate the summary ──────────────────────────────────────────
    const summaryLLMResponse = await callSummaryLLM({
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: `Meeting Transcript:\n${transcriptText}` }
      ],
      temperature: 0.2,
      maxTokens: 6000,
      transcriptChars: transcriptText.length,
      isJson: true
    })

    const rawContent = summaryLLMResponse.content || ''
    let parsedSummary = null
    try {
      const cleanJson = rawContent.replace(/```json/gi, '').replace(/```/g, '').trim()
      parsedSummary = JSON.parse(cleanJson)
    } catch (parseErr) {
      console.warn('[Summary Parsing Error] Failed to parse JSON response:', parseErr.message)
    }

    if (!parsedSummary || typeof parsedSummary !== 'object') {
      return res.status(500).json({ message: 'Unable to format meeting summary as structured JSON. Please try again.' })
    }

    // ── STEP 4: Sanitize & Structure with Safe Fallbacks ─────────────────────
    let finalSummary

    if (expectedSchema === 'educational') {
      // Recursively normalize any node at arbitrary depth.
      // Accepts both the new `children[]` key and the legacy `subtypes[]` key.
      // All nodes share the same fields regardless of depth.
      const sanitizeNode = (n, depth = 0) => {
        if (!n || typeof n !== 'object' || !n.name) return null
        const children = Array.isArray(n.children)
          ? n.children
          : Array.isArray(n.subtypes)
            ? n.subtypes  // legacy compat
            : []
        return {
          name: String(n.name || '').trim(),
          definition: String(n.definition || '').trim(),
          explanation: String(n.explanation || '').trim(),
          purpose: String(n.purpose || n.howAchieved || '').trim(),
          characteristics: Array.isArray(n.characteristics)
            ? n.characteristics.map(x => String(x).trim()).filter(Boolean)
            : [],
          example: String(n.example || '').trim(),
          analogy: String(n.analogy || '').trim(),
          codeExample: String(n.codeExample || '').trim(),
          importantPoints: Array.isArray(n.importantPoints)
            ? n.importantPoints.map(x => String(x).trim()).filter(Boolean)
            : [],
          children: children
            .map(child => sanitizeNode(child, depth + 1))
            .filter(Boolean)
        }
      }

      // Accept new `nodes[]` key or legacy `concepts[]` key
      const rawNodes = Array.isArray(parsedSummary.nodes)
        ? parsedSummary.nodes
        : Array.isArray(parsedSummary.concepts)
          ? parsedSummary.concepts
          : []

      const sanitizedNodes = rawNodes.map(n => sanitizeNode(n)).filter(Boolean)

      // Count total nested items for diagnostics
      const countItems = (nodes) => nodes.reduce((sum, n) => sum + 1 + countItems(n.children || []), 0)

      // Build backward-compatible topicsDiscussed from top-level nodes
      const topicsFromNodes = sanitizedNodes.map(n => ({
        title: n.name,
        description: n.definition?.slice(0, 150) || n.explanation?.slice(0, 150) || ''
      }))

      // Sanitize programs array (Complete Source Code at end)
      const rawPrograms = Array.isArray(parsedSummary.programs)
        ? parsedSummary.programs
        : (parsedSummary.completeSourceCode && typeof parsedSummary.completeSourceCode === 'string')
          ? [{
              title: parsedSummary.programTitle || 'Complete Program',
              language: parsedSummary.programLanguage || '',
              sourceCode: parsedSummary.completeSourceCode,
              explanation: parsedSummary.codeExplanation || ''
            }]
          : []

      const sanitizedPrograms = rawPrograms
        .filter(p => p && typeof p === 'object' && p.sourceCode && String(p.sourceCode).trim().length > 0)
        .map(p => ({
          title: String(p.title || 'Complete Source Code').trim(),
          language: String(p.language || '').trim(),
          sourceCode: String(p.sourceCode || '').trim(),
          explanation: String(p.explanation || '').trim()
        }))

      finalSummary = {
        meetingType: 'Educational / Lecture',
        overview: typeof parsedSummary.overview === 'string' ? parsedSummary.overview.trim() : '',
        nodes: sanitizedNodes,
        // Kept for backward compatibility in Report.jsx flat sections
        topicsDiscussed: topicsFromNodes,
        keyPoints: Array.isArray(parsedSummary.keyPoints)
          ? parsedSummary.keyPoints.map(k => String(k).trim()).filter(Boolean)
          : [],
        programs: sanitizedPrograms,
        decisionsMade: [],
        actionItems: []
      }

      console.log('[Summary Generation Complete]')
      console.log(`  provider=${summaryLLMResponse.provider}`)
      console.log(`  top_level_nodes=${sanitizedNodes.length}`)
      console.log(`  total_nested_items=${countItems(sanitizedNodes)}`)

    } else if (expectedSchema === 'technical') {
      const technicalDetails = Array.isArray(parsedSummary.technicalDetails)
        ? parsedSummary.technicalDetails
            .filter(d => d && typeof d === 'object')
            .map(d => ({
              area: String(d.area || '').trim(),
              detail: String(d.detail || '').trim(),
              codeOrExample: String(d.codeOrExample || '').trim()
            }))
            .filter(d => d.detail)
        : []

      finalSummary = {
        meetingType: 'Technical / Development',
        overview: typeof parsedSummary.overview === 'string' ? parsedSummary.overview.trim() : '',
        topicsDiscussed: Array.isArray(parsedSummary.topicsDiscussed)
          ? parsedSummary.topicsDiscussed.map(t => ({ title: String(t.title || '').trim(), description: String(t.description || '').trim() })).filter(t => t.title)
          : [],
        technicalDetails,
        issuesDiscussed: Array.isArray(parsedSummary.issuesDiscussed)
          ? parsedSummary.issuesDiscussed.map(x => String(x).trim()).filter(Boolean)
          : [],
        keyPoints: Array.isArray(parsedSummary.keyPoints)
          ? parsedSummary.keyPoints.map(k => String(k).trim()).filter(Boolean)
          : [],
        decisionsMade: Array.isArray(parsedSummary.decisionsMade)
          ? parsedSummary.decisionsMade.map(d => String(d).trim()).filter(Boolean)
          : [],
        actionItems: Array.isArray(parsedSummary.actionItems)
          ? parsedSummary.actionItems.map(a => typeof a === 'string' ? { assignee: '', task: a.trim() } : { assignee: String(a.assignee || '').trim(), task: String(a.task || '').trim() }).filter(a => a.task)
          : [],
        nextSteps: Array.isArray(parsedSummary.nextSteps)
          ? parsedSummary.nextSteps.map(x => String(x).trim()).filter(Boolean)
          : []
      }

      console.log('[Summary Generation Complete]')
      console.log(`  provider=${summaryLLMResponse.provider}`)
      console.log(`  major_topics=${finalSummary.topicsDiscussed.length}`)
      console.log(`  summary_sections=${finalSummary.topicsDiscussed.length + finalSummary.technicalDetails.length}`)

    } else if (expectedSchema === 'business') {
      finalSummary = {
        meetingType: 'Business / Professional',
        overview: typeof parsedSummary.overview === 'string' ? parsedSummary.overview.trim() : '',
        topicsDiscussed: Array.isArray(parsedSummary.topicsDiscussed)
          ? parsedSummary.topicsDiscussed.map(t => ({ title: String(t.title || '').trim(), description: String(t.description || '').trim() })).filter(t => t.title)
          : [],
        keyPoints: Array.isArray(parsedSummary.keyPoints)
          ? parsedSummary.keyPoints.map(k => String(k).trim()).filter(Boolean)
          : [],
        decisionsMade: Array.isArray(parsedSummary.decisionsMade)
          ? parsedSummary.decisionsMade.map(d => String(d).trim()).filter(Boolean)
          : [],
        actionItems: Array.isArray(parsedSummary.actionItems)
          ? parsedSummary.actionItems.map(a => {
              if (typeof a === 'string') return { assignee: '', task: a.trim(), deadline: '' }
              return { assignee: String(a.assignee || '').trim(), task: String(a.task || '').trim(), deadline: String(a.deadline || '').trim() }
            }).filter(a => a.task)
          : [],
        openQuestions: Array.isArray(parsedSummary.openQuestions)
          ? parsedSummary.openQuestions.map(q => String(q).trim()).filter(Boolean)
          : []
      }

      console.log('[Summary Generation Complete]')
      console.log(`  provider=${summaryLLMResponse.provider}`)
      console.log(`  major_topics=${finalSummary.topicsDiscussed.length}`)
      console.log(`  summary_sections=${finalSummary.topicsDiscussed.length + 1}`)

    } else {
      // General Discussion
      finalSummary = {
        meetingType: 'General Discussion',
        overview: typeof parsedSummary.overview === 'string' ? parsedSummary.overview.trim() : '',
        topicsDiscussed: Array.isArray(parsedSummary.topicsDiscussed)
          ? parsedSummary.topicsDiscussed.map(t => typeof t === 'string' ? { title: t.trim(), description: '' } : { title: String(t.title || '').trim(), description: String(t.description || '').trim() }).filter(t => t.title)
          : [],
        keyPoints: Array.isArray(parsedSummary.keyPoints)
          ? parsedSummary.keyPoints.map(k => String(k).trim()).filter(Boolean)
          : [],
        decisionsMade: Array.isArray(parsedSummary.decisionsMade)
          ? parsedSummary.decisionsMade.map(d => String(d).trim()).filter(Boolean)
          : [],
        actionItems: Array.isArray(parsedSummary.actionItems)
          ? parsedSummary.actionItems.map(a => typeof a === 'string' ? { assignee: '', task: a.trim() } : { assignee: String(a.assignee || '').trim(), task: String(a.task || '').trim() }).filter(a => a.task)
          : []
      }

      console.log('[Summary Generation Complete]')
      console.log(`  provider=${summaryLLMResponse.provider}`)
      console.log(`  major_topics=${finalSummary.topicsDiscussed.length}`)
      console.log(`  summary_sections=${finalSummary.topicsDiscussed.length + 1}`)
    }

    const summaryJsonStr = JSON.stringify(finalSummary)

    // 5. Save to meeting_ai_summaries table (replace any existing record)
    await supabase
      .from('meeting_ai_summaries')
      .delete()
      .eq('meeting_id', meetingId)

    const { error: insertErr } = await supabase
      .from('meeting_ai_summaries')
      .insert([{ meeting_id: meetingId, summary: summaryJsonStr }])

    if (insertErr) {
      console.error('[Summary Error] Failed to save summary to DB:', insertErr)
      return res.status(500).json({ message: 'Failed to save summary to database.' })
    }

    console.log(`[Summary Success] Saved ${meetingType} summary for meeting ${meetingId}`)
    return res.status(200).json({ summary: finalSummary })
  } catch (err) {
    console.error('[Summary Error] Generate summary caught exception:', err.message)
    return res.status(500).json({ message: 'Unable to generate meeting summary. Please try again.' })
  }
}

// GET /api/meetings/summary/:meetingId
export const getSummary = async (req, res) => {
  try {
    const { meetingId } = req.params
    if (!meetingId) {
      return res.status(400).json({ message: 'Meeting ID is required.' })
    }

    // Verify meeting exists and is not deleted
    const mtgQuery = isUuid(meetingId)
      ? supabase.from('meetings').select('meeting_id, host_id, active_host_id, assigned_host_id, is_deleted').eq('meeting_id', meetingId)
      : supabase.from('meetings').select('meeting_id, host_id, active_host_id, assigned_host_id, is_deleted').eq('meeting_code', meetingId.trim().toUpperCase())

    const { data: meeting, error: mtgErr } = await mtgQuery.maybeSingle()
    if (mtgErr) throw mtgErr
    if (!meeting || meeting.is_deleted === true) {
      return res.status(404).json({ message: 'Meeting not found.' })
    }

    // Allow host roles OR admitted (non-removed) participants of this specific meeting
    const userIdStr = String(req.user?.id || '').trim().toLowerCase()
    const isHostRole =
      (meeting.host_id && String(meeting.host_id).trim().toLowerCase() === userIdStr) ||
      (meeting.active_host_id && String(meeting.active_host_id).trim().toLowerCase() === userIdStr) ||
      (meeting.assigned_host_id && String(meeting.assigned_host_id).trim().toLowerCase() === userIdStr)

    if (!isHostRole) {
      const { data: part, error: partErr } = await supabase
        .from('participants')
        .select('participant_id, participant_status')
        .eq('meeting_id', meeting.meeting_id)
        .eq('user_id', req.user.id)
        .maybeSingle()

      if (partErr) throw partErr
      if (!part || part.participant_status === 'removed') {
        return res.status(403).json({ message: 'Access denied. You do not belong to this meeting.' })
      }
    }

    const { data: record, error: fetchErr } = await supabase
      .from('meeting_ai_summaries')
      .select('summary')
      .eq('meeting_id', meeting.meeting_id)
      .maybeSingle()

    if (fetchErr) throw fetchErr

    if (!record || !record.summary) {
      return res.status(404).json({ message: 'No summary found for this meeting.' })
    }

    let summaryObj = record.summary
    if (typeof summaryObj === 'string') {
      try {
        summaryObj = JSON.parse(summaryObj)
      } catch (e) {
        summaryObj = { overview: record.summary, topicsDiscussed: [], keyPoints: [], decisionsMade: [], actionItems: [] }
      }
    }

    return res.status(200).json({ summary: summaryObj })
  } catch (err) {
    console.error('Get summary error:', err)
    return res.status(500).json({ message: 'Server error retrieving summary.' })
  }
}

// 15. RETENTION CLEANUP SCHEDULE
export const startRetentionCleanup = () => {
  console.log('[Cleanup Job] Initializing 2-hour data retention cleanup schedule (every 10 minutes)...')
  setInterval(async () => {
    const now = new Date()
    const twoHoursAgo = new Date(now.getTime() - 2 * 60 * 60 * 1000).toISOString()
    try {
      console.log('[Cleanup Job] Running periodic cleanup check for ended meetings older than 2 hours...')
      const { data: expiredMeetings, error: queryErr } = await supabase
        .from('meetings')
        .select('meeting_id, meeting_code')
        .eq('meeting_status', 'Ended')
        .lt('ended_at', twoHoursAgo)

      if (queryErr) {
        console.error('[Cleanup Job Error] Failed to query expired meetings:', queryErr)
        return
      }

      if (expiredMeetings && expiredMeetings.length > 0) {
        const candidateIds = expiredMeetings.map(m => m.meeting_id)

        // Exclude meetings that have an active, ready, or pending-cleanup recording
        const { data: recCheck } = await supabase
          .from('recordings')
          .select('meeting_id')
          .in('meeting_id', candidateIds)
          .neq('status', 'purged')

        const protectedIds = new Set((recCheck || []).map(r => r.meeting_id))
        const expiredIds = candidateIds.filter(id => !protectedIds.has(id))

        if (expiredIds.length > 0) {
          console.log(`[Cleanup Job] Found ${expiredIds.length} expired meeting(s) older than 2 hours without retained recordings. Permanently deleting:`, expiredIds)

          // Delete any purged recording rows and child records first to satisfy FK constraints
          await supabase.from('recordings').delete().in('meeting_id', expiredIds)
          await supabase.from('participants').delete().in('meeting_id', expiredIds)
          await supabase.from('meeting_attendance').delete().in('meeting_id', expiredIds)

          const { error: deleteErr } = await supabase
            .from('meetings')
            .delete()
            .in('meeting_id', expiredIds)

          if (deleteErr) {
            console.error('[Cleanup Job Error] Failed to hard delete expired meetings:', deleteErr)
          } else {
            console.log('[Cleanup Job] Hard deleted expired meetings and their cascading records successfully.')
            await Promise.all(expiredIds.map(id => clearMeetingCounters(id)))
            await cleanupLingeringQuotas()
          }
        } else {
          console.log('[Cleanup Job] All expired meetings are protected by active or retained recordings.')
        }
      }
    } catch (err) {
      console.error('[Cleanup Job Error] Unexpected error during cleanup check:', err)
    }
  }, 10 * 60 * 1000)
}

// 16. SUBMIT ATTENDANCE (AI Face Detection record)
const parseUtcDate = (val) => {
  if (!val) return null
  if (val instanceof Date) return val
  const str = String(val).trim()
  return new Date(str.endsWith('Z') || /[+-]\d{2}(:\d{2})?$/.test(str) ? str : str + 'Z')
}

export const submitAttendance = async (req, res) => {
  try {
    const {
      meetingId,
      presenceSeconds,
      meetingDurationSeconds,
      cameraPermission,
      isFinalSubmit   // true = fresh final submission → overwrite DB; false/absent = reconnect → accumulate
    } = req.body

    console.log('[Attendance Backend]')
    console.log(`  meetingId=${meetingId}`)
    console.log(`  userId=${req.user?.id}`)
    console.log(`  presenceSeconds=${presenceSeconds}`)
    console.log(`  meetingDurationSeconds=${meetingDurationSeconds}`)
    console.log(`  isFinalSubmit=${isFinalSubmit}`)

    if (!meetingId) {
      console.error('[Attendance Error] Missing meetingId')
      return res.status(400).json({ message: 'Meeting ID is required.' })
    }

    if (!req.user?.id) {
      console.error('[Attendance Error] Missing req.user.id')
      return res.status(401).json({ message: 'Authentication required.' })
    }

    // Fetch the meeting to check host roles and meeting timestamps
    const meetingQuery = isUuid(meetingId)
      ? supabase.from('meetings').select('meeting_id, host_id, active_host_id, assigned_host_id, started_at, ended_at, created_at').eq('meeting_id', meetingId)
      : supabase.from('meetings').select('meeting_id, host_id, active_host_id, assigned_host_id, started_at, ended_at, created_at').eq('meeting_code', meetingId.trim().toUpperCase())

    const { data: meetingCheck, error: mErrCheck } = await meetingQuery.maybeSingle()

    if (mErrCheck) {
      console.error('[Attendance Error] Failed to fetch meeting details:', mErrCheck)
    }

    const targetMeetingId = meetingCheck?.meeting_id || meetingId

    // Server-side host eligibility check: exclude all host roles (Original host, Active host, Assigned host)
    if (meetingCheck && req.user?.id) {
      const userIdStr = String(req.user.id).trim().toLowerCase()
      const isOriginalHost = meetingCheck.host_id && String(meetingCheck.host_id).trim().toLowerCase() === userIdStr
      const isActiveHost = meetingCheck.active_host_id && String(meetingCheck.active_host_id).trim().toLowerCase() === userIdStr
      const isAssignedHost = meetingCheck.assigned_host_id && String(meetingCheck.assigned_host_id).trim().toLowerCase() === userIdStr

      if (isOriginalHost || isActiveHost || isAssignedHost) {
        const hostRole = isOriginalHost ? 'original host' : (isActiveHost ? 'active host' : 'assigned host')
        console.log(`[Attendance Skipped] User ${req.user.id} is the ${hostRole} for meeting ${targetMeetingId}. Attendance tracking is excluded for host roles.`)
        return res.status(200).json({
          success: true,
          message: `Attendance skipped: ${hostRole} is excluded from attendance tracking.`,
          skipped: true
        })
      }
    }

    // Participant eligibility check: Only admitted participants can record attendance
    const { data: part, error: partErr } = await supabase
      .from('participants')
      .select('participant_id, participant_status')
      .eq('meeting_id', targetMeetingId)
      .eq('user_id', req.user.id)
      .maybeSingle()

    if (partErr) {
      console.error('[Attendance Error] Error checking participant status:', partErr)
      return res.status(500).json({ message: 'Failed to verify participant membership.' })
    }

    const admittedStatuses = ['joined', 'left', 'disconnected', 'enrolling']
    const isAdmitted = part && admittedStatuses.includes(part.participant_status)

    if (!isAdmitted || part?.participant_status === 'removed') {
      const reason = !part
        ? 'User has not joined this meeting.'
        : part.participant_status === 'removed'
          ? 'User has been removed from this meeting.'
          : `User status '${part.participant_status}' is not eligible for attendance.`
      console.log(`[Attendance Rejected] User ${req.user.id} rejected from attendance for meeting ${targetMeetingId}: ${reason}`)
      return res.status(403).json({
        message: 'Access denied. Only admitted participants can record attendance.',
        reason
      })
    }

    const incomingPresence = presenceSeconds !== undefined ? Number(presenceSeconds) : 0
    const incomingDuration = meetingDurationSeconds !== undefined ? Number(meetingDurationSeconds) : 0
    const incomingCamPermission = !!cameraPermission
    const isOverwrite = isFinalSubmit === true

    console.log('[Attendance Backend Received]', {
      meetingId: targetMeetingId,
      userId: req.user.id,
      incomingPresence,
      incomingDuration,
      isFinalSubmit: isOverwrite
    })

    // Fetch existing attendance record for this user and meeting if it exists
    const { data: existingRecord, error: fetchErr } = await supabase
      .from('meeting_attendance')
      .select('presence_seconds, meeting_duration_seconds, camera_permission')
      .eq('meeting_id', targetMeetingId)
      .eq('user_id', req.user.id)
      .maybeSingle()

    if (fetchErr) {
      console.error('[Attendance Error] Attendance SELECT failed:', fetchErr)
    } else {
      console.log('[Attendance] Existing record found:', !!existingRecord, existingRecord ? `(presence_seconds=${existingRecord.presence_seconds})` : '')
    }

    let finalPresence
    let finalCameraPermission

    if (existingRecord && !req.body.forceOverwrite) {
      // Rejoin / reconnect path: preserve previous attendance and accumulate session presence
      console.log('[Attendance Continuity] Accumulating attendance: old presence =', existingRecord.presence_seconds, '+ incoming =', incomingPresence)
      finalPresence = (existingRecord.presence_seconds || 0) + incomingPresence
      finalCameraPermission = existingRecord.camera_permission || incomingCamPermission
    } else {
      // Initial submission or administrative forceOverwrite
      console.log('[Attendance Continuity] Initial attendance record. Presence =', incomingPresence)
      finalPresence = incomingPresence
      finalCameraPermission = incomingCamPermission
    }

    // Clamp to sane values
    finalPresence = Math.max(0, finalPresence)

    // Total meeting duration from DB timestamps (started_at to ended_at/now)
    let totalMeetingSec = 0
    if (meetingCheck) {
      const start = parseUtcDate(meetingCheck.started_at || meetingCheck.created_at)
      const end = parseUtcDate(meetingCheck.ended_at || new Date().toISOString())
      if (start && end) {
        totalMeetingSec = Math.max(1, Math.round((end.getTime() - start.getTime()) / 1000))
      }
    }
    // Fallback if meeting timestamps were missing: use maximum of recorded duration or incoming duration (do not accumulate denominator)
    if (totalMeetingSec <= 0) {
      totalMeetingSec = Math.max(existingRecord?.meeting_duration_seconds || 0, incomingDuration || 0, finalPresence, 1)
    }

    // Calculate attendance using official formula: (Participant Duration / Total Meeting Duration) * 100
    const {
      participantDurationSeconds,
      percentage: finalPercentage,
      status: finalStatus
    } = calculateAttendancePercentage(finalPresence, totalMeetingSec)

    console.log('[Attendance Backend Write]')
    console.log(`  presence_seconds=${participantDurationSeconds}`)
    console.log(`  meeting_duration_seconds=${totalMeetingSec}`)
    console.log(`  totalMeetingSec_used_as_denominator=${totalMeetingSec}`)
    console.log(`  attendance_percentage=${finalPercentage.toFixed(2)}`)
    console.log(`  status=${finalStatus}`)

    // Upsert to handle disconnects/reconnects without duplicate rows
    const { error: upsertErr } = await supabase
      .from('meeting_attendance')
      .upsert(
        {
          meeting_id: targetMeetingId,
          user_id: req.user.id,
          meeting_duration_seconds: totalMeetingSec,
          presence_seconds: finalPresence,
          attendance_percentage: finalPercentage,
          status: finalStatus,
          camera_permission: finalCameraPermission
        },
        {
          onConflict: 'meeting_id,user_id'
        }
      )

    if (upsertErr) {
      console.error('[Attendance Error] Supabase upsert failed:', upsertErr)
      return res.status(500).json({ message: 'Failed to save attendance record.' })
    }

    // Verify the row actually exists in DB after upsert
    const { data: verifyRow } = await supabase
      .from('meeting_attendance')
      .select('presence_seconds, attendance_percentage, status')
      .eq('meeting_id', targetMeetingId)
      .eq('user_id', req.user.id)
      .maybeSingle()

    console.log('[Attendance DB]')
    console.log(`  record exists after upsert=${!!verifyRow}`)
    console.log(`  presence_seconds=${verifyRow?.presence_seconds ?? 'n/a'}`)
    console.log(`  attendance_percentage=${verifyRow?.attendance_percentage ?? 'n/a'}`)
    console.log(`  status=${verifyRow?.status ?? 'n/a'}`)

    console.log('[Attendance] Saved successfully — presence:', finalPresence, 's,', finalPercentage.toFixed(2), '%, status:', finalStatus)
    return res.status(200).json({ message: 'Attendance recorded successfully.' })
  } catch (err) {
    console.error('[Attendance Error] Unexpected exception:', err)
    return res.status(500).json({ message: err.message || 'Server error recording attendance.' })
  }
}

// 17. GET ATTENDANCE REPORT
export const getAttendanceReport = async (req, res) => {
  console.log('[Attendance] Attendance report request received for meetingId:', req.params.meetingId)
  try {
    const { meetingId } = req.params
    if (!meetingId) {
      return res.status(400).json({ message: 'Meeting ID is required.' })
    }

    // Ownership authorization: Only the Original Host can access the attendance report
    const auth = await authorizeHost(meetingId, req.user.id, 'ownership')
    if (!auth.passed) {
      return res.status(auth.status).json({ message: auth.message })
    }
    const meeting = auth.meeting

    const hostId = meeting?.host_id
    const activeHostId = meeting?.active_host_id
    const assignedHostId = meeting?.assigned_host_id

    // Collect all host role IDs (lowercase for reliable string comparison)
    const hostRoleIds = new Set(
      [hostId, activeHostId, assignedHostId]
        .filter(Boolean)
        .map((id) => String(id).trim().toLowerCase())
    )

    // Compute total meeting duration in seconds
    const start = parseUtcDate(meeting?.started_at || meeting?.created_at)
    const end = parseUtcDate(meeting?.ended_at || new Date().toISOString())
    const totalMtgSec = (start && end) ? Math.max(1, Math.round((end.getTime() - start.getTime()) / 1000)) : 0

    console.log('[Attendance Report]')
    console.log(`  meetingId=${meetingId}`)
    console.log(`  meetingFound=${!!meeting}`)
    console.log(`  hostId=${hostId}`)
    console.log(`  activeHostId=${activeHostId}`)
    console.log(`  assignedHostId=${assignedHostId}`)
    console.log(`  totalMtgSec=${totalMtgSec}`)

    // Fetch participants for this meeting to verify admission status
    const targetMeetingId = meeting?.meeting_id || meetingId
    const { data: participantsList, error: partListErr } = await supabase
      .from('participants')
      .select('user_id, participant_status')
      .eq('meeting_id', targetMeetingId)

    if (partListErr) {
      console.warn('[Attendance Report Warning] Failed to fetch participants list:', partListErr)
    }

    const admittedStatuses = new Set(['joined', 'left', 'disconnected', 'enrolling'])
    const participantStatusMap = new Map()
    if (participantsList && participantsList.length > 0) {
      participantsList.forEach((p) => {
        if (p.user_id) {
          participantStatusMap.set(String(p.user_id).trim().toLowerCase(), p.participant_status)
        }
      })
    }

    // Join users table to get the user's full_name dynamically
    let query = supabase
      .from('meeting_attendance')
      .select('*, user:user_id ( full_name )')
      .eq('meeting_id', targetMeetingId)

    const { data: records, error } = await query

    if (error) {
      console.error('[Attendance Error] Attendance SELECT failed for report:', error)
      return res.status(500).json({ message: 'Failed to retrieve attendance logs.' })
    }

    // Filter out all host roles and ineligible participants from attendance report so only admitted participants appear
    const participantRecords = (records || []).filter((rec) => {
      if (!rec.user_id) return false
      const recUserId = String(rec.user_id).trim().toLowerCase()

      // Exclude host roles
      const isHostRecord = hostRoleIds.has(recUserId)
      if (isHostRecord) {
        console.log(`[Attendance Report] Excluded host record for user_id=${rec.user_id} from attendance report.`)
        return false
      }

      // Exclude ineligible participants if participant table records are available
      if (participantStatusMap.size > 0) {
        const pStatus = participantStatusMap.get(recUserId)
        if (!pStatus || !admittedStatuses.has(pStatus) || pStatus === 'removed') {
          console.log(`[Attendance Report] Excluded ineligible participant record for user_id=${rec.user_id} (status='${pStatus || 'not_found'}') from attendance report.`)
          return false
        }
      }

      return true
    })

    console.log(`  records found=${participantRecords.length}`)
    if (participantRecords && participantRecords.length > 0) {
      participantRecords.forEach((r, i) => {
        console.log(`  record[${i}] user_id=${r.user_id} presence_seconds=${r.presence_seconds} status=${r.status}`)
      })
    }

    const rowCount = participantRecords.length
    console.log(`[Attendance] Attendance SELECT returned ${rowCount} participant rows`)

    // Map records — calculate percentage using total meeting duration as denominator:
    // Attendance Percentage = (Participant Attendance Duration / Total Meeting Duration) * 100
    const mapped = participantRecords.map((rec) => {
      const pAttendanceSec = Math.max(0, rec.presence_seconds != null ? Number(rec.presence_seconds) : 0)
      const storedDuration = rec.meeting_duration_seconds != null ? Number(rec.meeting_duration_seconds) : 0

      // Denominator: Total Meeting Duration (totalMtgSec) is primary per formula
      const denominator = totalMtgSec > 0 ? totalMtgSec
                        : storedDuration > 0 ? storedDuration
                        : Math.max(1, pAttendanceSec)

      const {
        participantDurationSeconds,
        percentage: calcPercentage,
        status: calcStatus,
        participantDurationFormatted,
        meetingDurationFormatted
      } = calculateAttendancePercentage(pAttendanceSec, denominator)

      console.log('[Attendance Report Calculation]')
      console.log(`  user_id=${rec.user_id}`)
      console.log(`  participant_duration_seconds=${participantDurationSeconds}`)
      console.log(`  total_meeting_duration_seconds=${denominator}`)
      console.log(`  calculated_percentage=${calcPercentage}`)
      console.log(`  calculated_status=${calcStatus}`)

      return {
        id: rec.id,
        meeting_id: rec.meeting_id,
        user_id: rec.user_id,
        participant_name: rec.user?.full_name || 'Anonymous User',
        total_meeting_duration_seconds: denominator,
        meeting_duration_seconds: denominator,
        participant_duration_seconds: participantDurationSeconds,
        presence_seconds: participantDurationSeconds,
        attendance_percentage: calcPercentage,
        status: calcStatus,
        camera_permission: rec.camera_permission,
        participant_duration_formatted: participantDurationFormatted,
        meeting_duration_formatted: meetingDurationFormatted
      }
    })

    // Sort by name in memory
    mapped.sort((a, b) => a.participant_name.localeCompare(b.participant_name))

    console.log(`[Attendance] Attendance report generated successfully with ${mapped.length} records`)
    return res.status(200).json(mapped)
  } catch (err) {
    console.error('[Attendance Error] Unexpected exception fetching report:', err)
    return res.status(500).json({ message: 'Server error retrieving attendance report.' })
  }
}

// 18. DELETE ATTENDANCE RECORDS (After successful PDF download verification)
export const deleteAttendanceRecords = async (req, res) => {
  console.log('[Attendance] Attendance delete request received')
  try {
    const { meetingId } = req.params
    if (!meetingId) {
      return res.status(400).json({ message: 'Meeting ID is required.' })
    }

    // Ownership authorization: Only the Original Host can delete attendance records
    const auth = await authorizeHost(meetingId, req.user?.id, 'ownership')
    if (!auth.passed) {
      return res.status(auth.status).json({ message: auth.message })
    }

    const targetMeetingId = auth.meeting.meeting_id

    const { error } = await supabase
      .from('meeting_attendance')
      .delete()
      .eq('meeting_id', targetMeetingId)

    if (error) {
      console.error('[Attendance Error] Failed to delete records from DB:', error)
      return res.status(500).json({ message: 'Failed to delete attendance logs.' })
    }

    console.log('[Attendance] Attendance deleted successfully for meeting:', targetMeetingId)
    return res.status(200).json({ message: 'Attendance records cleared.' })
  } catch (err) {
    console.error('[Attendance Error] Unexpected exception deleting attendance:', err)
    return res.status(500).json({ message: 'Server error deleting attendance records.' })
  }
}
