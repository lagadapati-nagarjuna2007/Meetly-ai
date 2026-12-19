import { supabase } from '../config/supabase.js'
import {
  getRemainingRequests,
  reserveQuestionQuota,
  releaseQuestionQuota,
  completeQuestionReservation,
  incrementRequestCounter,
  getAIChatResponse,
  getMeetingAssistantResponse,
  isMeetingRelatedQuestion,
  OFF_TOPIC_REJECTION_MESSAGE
} from '../services/aiChat.service.js'

const isUuid = (str) => {
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  return uuidRegex.test(str)
}

/**
 * Server-side keyword optimization and context extraction algorithm
 * Limits context size while prioritizing keywords relevant to the user question
 */
export const optimizeTranscript = (fullTranscript, question) => {
  if (!fullTranscript || fullTranscript.length < 8000) {
    return fullTranscript
  }

  const lines = fullTranscript.split('\n')
  
  // Extract keywords, stripping punctuation and filtering common stop words
  const stopWords = ['what', 'when', 'where', 'explained', 'about', 'meeting', 'today', 'professor', 'explain', 'showed', 'there', 'their', 'about', 'would', 'could', 'should']
  const keywords = (question || '').toLowerCase()
    .replace(/[.,\/#!$%\^&\*;:{}=\-_`~()?]/g, "")
    .split(/\s+/)
    .filter(w => w.length > 3 && !stopWords.includes(w))

  if (keywords.length === 0) {
    // If no specific keywords match, fallback to the last 100 lines of discussion
    return lines.slice(-100).join('\n')
  }

  const matchedIndices = new Set()
  lines.forEach((line, idx) => {
    const lowerLine = line.toLowerCase()
    const matches = keywords.some(word => lowerLine.includes(word))
    if (matches) {
      // Fetch matching line plus surrounding context (2 lines before and after)
      for (let i = Math.max(0, idx - 2); i <= Math.min(lines.length - 1, idx + 2); i++) {
        matchedIndices.add(i)
      }
    }
  })

  // Always append the last 15 lines of the transcript to preserve current chat state
  const lastLinesStart = Math.max(0, lines.length - 15)
  for (let i = lastLinesStart; i < lines.length; i++) {
    matchedIndices.add(i)
  }

  const optimizedText = Array.from(matchedIndices)
    .sort((a, b) => a - b)
    .map(idx => lines[idx])
    .join('\n')

  return optimizedText
}

/**
 * Handle POST /api/meetings/:meetingId/ai-chat
 * Process an AI Chat Assistant question using the authoritative meeting transcript
 */
export const handleAIChatRequest = async (req, res) => {
  try {
    const { meetingId } = req.params
    const { question } = req.body || {}

    if (!meetingId) {
      return res.status(400).json({ success: false, message: 'Meeting ID is required.' })
    }

    if (!question || typeof question !== 'string' || question.trim() === '') {
      return res.status(400).json({ success: false, message: 'Question is required.' })
    }

    // 1. Verify the meeting exists
    const query = isUuid(meetingId)
      ? supabase.from('meetings').select('meeting_id, host_id, active_host_id, assigned_host_id, meeting_status, is_deleted').eq('meeting_id', meetingId)
      : supabase.from('meetings').select('meeting_id, host_id, active_host_id, assigned_host_id, meeting_status, is_deleted').eq('meeting_code', meetingId.trim().toUpperCase())

    const { data: meeting, error: mtgErr } = await query.maybeSingle()

    if (mtgErr) throw mtgErr
    if (!meeting || meeting.is_deleted === true) {
      return res.status(404).json({ success: false, message: 'Meeting not found.' })
    }

    if (meeting.meeting_status === 'Ended') {
      console.log('[Meeting Validation] Ignoring request because meeting has ended.')
      return res.status(400).json({ success: false, message: 'This meeting has already ended.' })
    }

    const targetMeetingId = meeting.meeting_id
    const userIdStr = String(req.user?.id || '').trim().toLowerCase()

    // 2. Verify participant/host belongs to the meeting
    const isOriginalHost = String(meeting.host_id || '').trim().toLowerCase() === userIdStr
    const isActiveHost = meeting.active_host_id && String(meeting.active_host_id).trim().toLowerCase() === userIdStr
    const isAssignedHost = meeting.assigned_host_id && String(meeting.assigned_host_id).trim().toLowerCase() === userIdStr
    let isAuthorized = isOriginalHost || isActiveHost || isAssignedHost

    if (!isAuthorized) {
      const { data: part, error: partErr } = await supabase
        .from('participants')
        .select('participant_id, participant_status')
        .eq('meeting_id', targetMeetingId)
        .eq('user_id', req.user.id)
        .maybeSingle()

      if (partErr) throw partErr
      if (part && part.participant_status !== 'removed') {
        isAuthorized = true
      }
    }

    if (!isAuthorized) {
      return res.status(403).json({ success: false, message: 'Access denied. You do not belong to this meeting.' })
    }

    // 3. Fetch stored authoritative transcript from Supabase BEFORE reserving quota or calling LLM
    const { data: chunks, error: fetchErr } = await supabase
      .from('meeting_transcripts')
      .select('speaker_name, transcript, english_transcript')
      .eq('meeting_id', targetMeetingId)
      .order('created_at', { ascending: true })

    if (fetchErr) throw fetchErr

    const authoritativeTranscript = (chunks || [])
      .map(c => `${c.speaker_name}: ${c.english_transcript || c.transcript}`)
      .filter(line => line && line.trim() !== '')
      .join('\n')

    // If transcript is missing, return error immediately without consuming quota or calling LLM
    if (!authoritativeTranscript || authoritativeTranscript.trim() === '') {
      return res.status(400).json({ success: false, message: 'Transcript not available yet.' })
    }

    // Server optimizes the authoritative stored transcript (client-supplied transcript is ignored)
    const optimizedTranscript = optimizeTranscript(authoritativeTranscript, question)

    // 4. Atomically check and reserve one question from the participant's quota BEFORE calling AI provider
    const reservation = await reserveQuestionQuota(targetMeetingId, req.user.id, req.user.email)
    if (!reservation.allowed) {
      return res.status(429).json({
        success: false,
        message: reservation.message || 'You have used all 10 AI Assistant questions for this meeting.',
        remainingQuestions: 0,
        questionsUsed: reservation.questionsUsed ?? 10
      })
    }

    // 5. Call LLM Service with authoritative, optimized transcript
    let answer
    try {
      answer = await getAIChatResponse(optimizedTranscript, question)
      // Settle reservation as completed on confirmed success so it cannot be refunded
      if (reservation.reservationId) {
        await completeQuestionReservation(targetMeetingId, req.user.id, reservation.reservationId)
      }
    } catch (providerErr) {
      console.error('[AI Chat Provider Error]:', providerErr.message)
      // Idempotently release reservation on confirmed provider failure
      await releaseQuestionQuota(targetMeetingId, req.user.id, reservation.reservationId)
      return res.status(500).json({
        success: false,
        message: providerErr.message || 'An error occurred with the AI model provider. Please try again.'
      })
    }

    return res.status(200).json({
      success: true,
      answer,
      remainingQuestions: reservation.remainingQuestions,
      questionsUsed: reservation.questionsUsed
    })
  } catch (err) {
    console.error('[AI Chat Controller Error]:', err)
    return res.status(500).json({
      success: false,
      message: err.message || 'An internal server error occurred while processing your AI question.'
    })
  }
}

/**
 * Handle GET /api/meetings/:meetingId/ai-chat/remaining
 * Fetch the current user's remaining questions count
 */
export const handleGetRemainingRequests = async (req, res) => {
  try {
    const { meetingId } = req.params

    if (!meetingId) {
      return res.status(400).json({ success: false, message: 'Meeting ID is required.' })
    }

    const query = isUuid(meetingId)
      ? supabase.from('meetings').select('meeting_id, meeting_status, is_deleted').eq('meeting_id', meetingId)
      : supabase.from('meetings').select('meeting_id, meeting_status, is_deleted').eq('meeting_code', meetingId.trim().toUpperCase())

    const { data: meeting, error: mtgErr } = await query.maybeSingle()
    if (mtgErr) throw mtgErr
    if (!meeting) {
      return res.status(404).json({ success: false, message: 'Meeting not found.', remainingQuestions: 0 })
    }

    if (meeting.meeting_status === 'Ended' || meeting.is_deleted === true) {
      return res.status(200).json({
        success: true,
        remainingQuestions: 0,
        questionsUsed: 10,
        maxQuestions: 10,
        meetingEnded: true
      })
    }

    const remaining = await getRemainingRequests(meeting.meeting_id, req.user.id)
    return res.status(200).json({
      success: true,
      remainingQuestions: remaining,
      questionsUsed: Math.max(0, 10 - remaining),
      maxQuestions: 10
    })
  } catch (err) {
    console.error('[AI Chat Get Remaining Error]:', err)
    return res.status(500).json({ success: false, message: 'Server error retrieving remaining questions count.' })
  }
}

/**
 * Handle GET /api/meetings/:meetingId/transcript
 * Retrieve the accumulated meeting transcript text
 */
export const getMeetingTranscriptText = async (req, res) => {
  try {
    const { meetingId } = req.params

    if (!meetingId) {
      return res.status(400).json({ success: false, message: 'Meeting ID is required.' })
    }

    const query = isUuid(meetingId)
      ? supabase.from('meetings').select('meeting_id, host_id, active_host_id, assigned_host_id, meeting_status').eq('meeting_id', meetingId)
      : supabase.from('meetings').select('meeting_id, host_id, active_host_id, assigned_host_id, meeting_status').eq('meeting_code', meetingId.trim().toUpperCase())

    const { data: meeting, error: mtgErr } = await query.maybeSingle()
    if (mtgErr) throw mtgErr
    if (!meeting) {
      return res.status(404).json({ success: false, message: 'Meeting not found.' })
    }

    const targetMeetingId = meeting.meeting_id
    const userIdStr = String(req.user?.id || '').toLowerCase()
    const isOriginalHost = String(meeting.host_id || '').toLowerCase() === userIdStr
    const isActiveHost = meeting.active_host_id && String(meeting.active_host_id).toLowerCase() === userIdStr
    const isAssignedHost = meeting.assigned_host_id && String(meeting.assigned_host_id).toLowerCase() === userIdStr
    const isLiveHost = isOriginalHost || isActiveHost || isAssignedHost

    if (meeting.meeting_status === 'Ended') {
      // Completed meeting: Host or authorized participants who were in the meeting can access transcript history
      if (!isOriginalHost) {
        const { data: part, error: partErr } = await supabase
          .from('participants')
          .select('participant_id, participant_status')
          .eq('meeting_id', targetMeetingId)
          .eq('user_id', req.user?.id)
          .maybeSingle()

        if (partErr) throw partErr
        if (!part || part.participant_status === 'removed') {
          return res.status(403).json({ success: false, message: 'Access denied. You do not belong to this meeting.' })
        }
      }
    } else {
      // Live meeting: Either an authorized host or an active participant can fetch transcript
      if (!isLiveHost) {
        const { data: part, error: partErr } = await supabase
          .from('participants')
          .select('participant_id, participant_status')
          .eq('meeting_id', targetMeetingId)
          .eq('user_id', req.user?.id)
          .maybeSingle()

        if (partErr) throw partErr
        if (!part || part.participant_status === 'removed') {
          return res.status(403).json({ success: false, message: 'Access denied. You do not belong to this meeting.' })
        }
      }
    }

    const { data: chunks, error: fetchErr } = await supabase
      .from('meeting_transcripts')
      .select('id, speaker_name, transcript, english_transcript, created_at')
      .eq('meeting_id', targetMeetingId)
      .order('created_at', { ascending: true })

    if (fetchErr) throw fetchErr

    // Prefer english_transcript for AI chat context so the LLM sees clean English.
    // Falls back to raw transcript for old rows or chunks where translation was unavailable.
    const transcriptText = (chunks || [])
      .map(c => `${c.speaker_name}: ${c.english_transcript || c.transcript}`)
      .join('\n')

    const structuredChunks = (chunks || []).map((c) => {
      const createdAt = c.created_at ? new Date(c.created_at) : new Date()
      return {
        id: c.id,
        speaker: c.speaker_name || 'Participant',
        text: c.english_transcript || c.transcript || '',
        time: createdAt.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' }),
        createdAt: c.created_at
      }
    })

    return res.status(200).json({
      success: true,
      transcript: transcriptText,
      chunks: structuredChunks
    })
  } catch (err) {
    console.error('[AI Chat Transcript Get Error]:', err)
    return res.status(500).json({ success: false, message: 'Server error retrieving meeting transcript.' })
  }
}

/**
 * Resolves and verifies the authenticated user's current meeting on the server.
 * Never trusts client-supplied meeting IDs without verifying DB membership.
 */
const resolveAuthorizedCurrentMeeting = async (userId, requestedMeetingId = null) => {
  if (!userId) {
    return { ok: false, status: 401, message: 'Authentication required.' }
  }

  const userIdStr = String(userId).trim().toLowerCase()
  const isHostOf = (m) =>
    (m.host_id && String(m.host_id).trim().toLowerCase() === userIdStr) ||
    (m.active_host_id && String(m.active_host_id).trim().toLowerCase() === userIdStr) ||
    (m.assigned_host_id && String(m.assigned_host_id).trim().toLowerCase() === userIdStr)

  let meeting = null

  if (requestedMeetingId && typeof requestedMeetingId === 'string' && requestedMeetingId.trim()) {
    const cleanId = requestedMeetingId.trim()
    const mtgQuery = isUuid(cleanId)
      ? supabase
          .from('meetings')
          .select('meeting_id, meeting_code, meeting_title, meeting_status, host_id, active_host_id, assigned_host_id, duration_minutes, started_at, is_deleted, host:host_id ( full_name )')
          .eq('meeting_id', cleanId)
      : supabase
          .from('meetings')
          .select('meeting_id, meeting_code, meeting_title, meeting_status, host_id, active_host_id, assigned_host_id, duration_minutes, started_at, is_deleted, host:host_id ( full_name )')
          .eq('meeting_code', cleanId.toUpperCase())

    const { data: found, error: mtgErr } = await mtgQuery.maybeSingle()
    if (mtgErr) throw mtgErr
    if (!found || found.is_deleted === true) {
      return { ok: false, status: 404, message: 'Meeting not found.' }
    }

    if (!isHostOf(found)) {
      const { data: part, error: partErr } = await supabase
        .from('participants')
        .select('participant_id, participant_status')
        .eq('meeting_id', found.meeting_id)
        .eq('user_id', userId)
        .maybeSingle()

      if (partErr) throw partErr
      if (!part || part.participant_status === 'removed') {
        return { ok: false, status: 403, message: 'Access denied. You do not belong to this meeting.' }
      }
    }

    meeting = found
  } else {
    // 1. Check if user is hosting an active/waiting meeting
    const { data: hostedList, error: hostErr } = await supabase
      .from('meetings')
      .select('meeting_id, meeting_code, meeting_title, meeting_status, host_id, active_host_id, assigned_host_id, duration_minutes, started_at, is_deleted, host:host_id ( full_name )')
      .eq('host_id', userId)
      .eq('is_deleted', false)
      .in('meeting_status', ['Active', 'Waiting'])
      .order('created_at', { ascending: false })
      .limit(1)

    if (hostErr) throw hostErr
    if (Array.isArray(hostedList) && hostedList.length > 0) {
      meeting = hostedList[0]
    } else {
      // 2. Otherwise check admitted active participant rows
      const { data: partRows, error: partErr } = await supabase
        .from('participants')
        .select('meeting_id, participant_status')
        .eq('user_id', userId)
        .in('participant_status', ['joined', 'active', 'disconnected'])
        .order('joined_at', { ascending: false })
        .limit(5)

      if (partErr) throw partErr

      for (const row of partRows || []) {
        const { data: m } = await supabase
          .from('meetings')
          .select('meeting_id, meeting_code, meeting_title, meeting_status, host_id, active_host_id, assigned_host_id, duration_minutes, started_at, is_deleted, host:host_id ( full_name )')
          .eq('meeting_id', row.meeting_id)
          .maybeSingle()

        if (m && !m.is_deleted && ['Active', 'Waiting'].includes(m.meeting_status)) {
          meeting = m
          break
        }
      }
    }
  }

  if (!meeting) {
    return { ok: false, status: 404, message: 'No active meeting found for your account.' }
  }

  return { ok: true, meeting }
}

/**
 * GET /api/meetings/ai-assistant/current
 * Returns verified current meeting context (without leaking private fields).
 */
export const getAssistantCurrentMeeting = async (req, res) => {
  try {
    const requestedMeetingId = typeof req.query?.meetingId === 'string' ? req.query.meetingId : null
    const resolved = await resolveAuthorizedCurrentMeeting(req.user?.id, requestedMeetingId)

    if (!resolved.ok) {
      if (resolved.status === 404 && !requestedMeetingId) {
        return res.status(200).json({ success: true, hasMeeting: false, meeting: null })
      }
      return res.status(resolved.status).json({ success: false, message: resolved.message })
    }

    const meeting = resolved.meeting
    const { data: participants } = await supabase
      .from('participants')
      .select('participant_id, participant_status, user:user_id ( full_name )')
      .eq('meeting_id', meeting.meeting_id)
      .neq('participant_status', 'removed')

    const { data: chunks } = await supabase
      .from('meeting_transcripts')
      .select('id')
      .eq('meeting_id', meeting.meeting_id)
      .limit(1)

    return res.status(200).json({
      success: true,
      hasMeeting: true,
      meeting: {
        meeting_id: meeting.meeting_id,
        meeting_code: meeting.meeting_code,
        meeting_title: meeting.meeting_title,
        meeting_status: meeting.meeting_status,
        duration_minutes: meeting.duration_minutes,
        started_at: meeting.started_at,
        host_name: meeting.host?.full_name || 'Host',
        participant_count: (participants || []).length,
        has_transcript: Array.isArray(chunks) && chunks.length > 0
      }
    })
  } catch (err) {
    console.error('[AI Assistant Context Error]:', err)
    return res.status(500).json({ success: false, message: 'Server error retrieving current meeting context.' })
  }
}

/**
 * POST /api/meetings/ai-assistant/ask
 * Answers questions strictly grounded in the user's verified current meeting.
 */
export const handleAssistantAsk = async (req, res) => {
  try {
    const { question, meetingId } = req.body || {}

    if (!question || typeof question !== 'string' || !question.trim()) {
      return res.status(400).json({ success: false, message: 'Question is required.' })
    }

    const resolved = await resolveAuthorizedCurrentMeeting(req.user?.id, meetingId)
    if (!resolved.ok) {
      return res.status(resolved.status).json({ success: false, message: resolved.message })
    }

    const meeting = resolved.meeting

    if (!isMeetingRelatedQuestion(question)) {
      return res.status(200).json({
        success: true,
        rejected: true,
        answer: OFF_TOPIC_REJECTION_MESSAGE
      })
    }

    const { data: chunks, error: transcriptErr } = await supabase
      .from('meeting_transcripts')
      .select('speaker_name, transcript, english_transcript')
      .eq('meeting_id', meeting.meeting_id)
      .order('created_at', { ascending: true })

    if (transcriptErr) throw transcriptErr

    const authoritativeTranscript = (chunks || [])
      .map((c) => `${c.speaker_name || 'Participant'}: ${c.english_transcript || c.transcript || ''}`)
      .filter((line) => line.trim() !== '')
      .join('\n')

    if (!authoritativeTranscript) {
      return res.status(200).json({
        success: true,
        transcriptAvailable: false,
        answer:
          'No transcript is available for the current meeting yet. Once audio is transcribed, I can answer questions about what was discussed.'
      })
    }

    const { data: participants } = await supabase
      .from('participants')
      .select('user:user_id ( full_name )')
      .eq('meeting_id', meeting.meeting_id)
      .neq('participant_status', 'removed')

    const participantNames = (participants || [])
      .map((p) => p.user?.full_name)
      .filter(Boolean)

    const optimizedTranscript = optimizeTranscript(authoritativeTranscript, question)
    const answer = await getMeetingAssistantResponse({
      meetingContext: {
        title: meeting.meeting_title,
        code: meeting.meeting_code,
        status: meeting.meeting_status,
        hostName: meeting.host?.full_name || 'Host',
        durationMinutes: meeting.duration_minutes,
        participantNames
      },
      transcript: optimizedTranscript,
      question: question.trim()
    })

    return res.status(200).json({
      success: true,
      transcriptAvailable: true,
      meetingId: meeting.meeting_id,
      answer
    })
  } catch (err) {
    console.error('[AI Assistant Ask Error]:', err)
    return res.status(500).json({
      success: false,
      message: err.message || 'Failed to get AI response. Please try again.'
    })
  }
}
