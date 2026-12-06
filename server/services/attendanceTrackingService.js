import { mergeIntervals } from '../utils/durationHelper.js'

/**
 * Meetly AI — Server-Side Attendance & Connection Tracking Service
 *
 * Attendance Methodology:
 * Attendance is strictly determined by authenticated server-side connection duration during
 * the meeting session (total verified connected time vs. total meeting duration),
 * rather than asserting physical biometric presence or continuous facial detection.
 *
 * This service tracks participant connection sessions, handles disconnects/reconnects
 * with interval merging (preventing double-counting and excluding offline time),
 * prevents duplicate updates, and integrates process-local memory with durable Supabase
 * database records (participants.joined_at, participants.left_at, and meeting_attendance.presence_seconds)
 * to provide complete resilience against Render restarts and multi-instance load balancing.
 */

// In-memory session intervals map: key = `${meetingId}:${userId}`
const sessions = new Map()

// In-memory idempotency cache for attendance submissions
const recentSubmissions = new Map()

/**
 * Key helper for meeting + user sessions.
 */
function getSessionKey(meetingId, userId) {
  return `${String(meetingId).trim().toLowerCase()}:${String(userId).trim().toLowerCase()}`
}

/**
 * Record an authenticated participant join event on the server.
 * @param {string} meetingId
 * @param {string} userId
 * @param {number} [timestamp=Date.now()]
 */
export function recordParticipantJoin(meetingId, userId, timestamp = Date.now()) {
  if (!meetingId || !userId) return
  const key = getSessionKey(meetingId, userId)
  let session = sessions.get(key)

  if (!session) {
    session = {
      meetingId,
      userId,
      intervals: [],
      activeIntervalStart: timestamp,
      lastUpdateSignature: null,
      lastUpdateTime: null,
      lastRecordedPresence: null
    }
    sessions.set(key, session)
    console.log(`[Attendance Tracker] Initial join recorded for meeting=${meetingId}, user=${userId} at ${timestamp}`)
  } else {
    // If not already in an active session interval, start a new one
    if (!session.activeIntervalStart) {
      session.activeIntervalStart = timestamp
      console.log(`[Attendance Tracker] Rejoin recorded for meeting=${meetingId}, user=${userId} at ${timestamp}`)
    }
  }
}

/**
 * Record an authenticated participant leave or disconnect event.
 * Closes the active session interval.
 * @param {string} meetingId
 * @param {string} userId
 * @param {number} [timestamp=Date.now()]
 */
export function recordParticipantLeave(meetingId, userId, timestamp = Date.now()) {
  if (!meetingId || !userId) return
  const key = getSessionKey(meetingId, userId)
  const session = sessions.get(key)
  if (!session) return

  if (session.activeIntervalStart) {
    const start = session.activeIntervalStart
    const end = Math.max(start, timestamp)
    session.intervals.push({
      start,
      end,
      seconds: Math.max(0, Math.floor((end - start) / 1000))
    })
    session.activeIntervalStart = null
    // Merge intervals to keep memory compact and avoid overlapping spans
    session.intervals = mergeIntervals(session.intervals)
    console.log(`[Attendance Tracker] Leave/disconnect closed interval for meeting=${meetingId}, user=${userId}: duration=${Math.floor((end - start) / 1000)}s`)
  }
}

/**
 * Alias for recordParticipantLeave when handling disconnect events.
 */
export const recordParticipantDisconnect = recordParticipantLeave

/**
 * Record an authenticated participant reconnect event.
 * If previous interval was somehow unclosed, closes it and opens a new interval.
 * @param {string} meetingId
 * @param {string} userId
 * @param {number} [timestamp=Date.now()]
 */
export function recordParticipantReconnect(meetingId, userId, timestamp = Date.now()) {
  if (!meetingId || !userId) return
  const key = getSessionKey(meetingId, userId)
  let session = sessions.get(key)

  if (!session) {
    recordParticipantJoin(meetingId, userId, timestamp)
    return
  }

  if (session.activeIntervalStart) {
    // Close prior interval at current timestamp
    session.intervals.push({
      start: session.activeIntervalStart,
      end: timestamp,
      seconds: Math.max(0, Math.floor((timestamp - session.activeIntervalStart) / 1000))
    })
    session.intervals = mergeIntervals(session.intervals)
  }

  session.activeIntervalStart = timestamp
  console.log(`[Attendance Tracker] Reconnect recorded for meeting=${meetingId}, user=${userId} at ${timestamp}`)
}

/**
 * Retrieve all in-memory intervals for a participant.
 * @param {string} meetingId
 * @param {string} userId
 * @param {number} [now=Date.now()]
 * @returns {Array<{ start: number, end: number, seconds: number }>}
 */
export function getParticipantIntervals(meetingId, userId, now = Date.now()) {
  if (!meetingId || !userId) return []
  const key = getSessionKey(meetingId, userId)
  const session = sessions.get(key)
  if (!session) return []

  const allIntervals = [...session.intervals]
  if (session.activeIntervalStart) {
    const end = Math.max(session.activeIntervalStart, now)
    allIntervals.push({
      start: session.activeIntervalStart,
      end,
      seconds: Math.max(0, Math.floor((end - session.activeIntervalStart) / 1000))
    })
  }

  return mergeIntervals(allIntervals)
}

/**
 * Compute the server-verified connection duration in seconds for a participant from in-memory tracking.
 * Uses closed intervals + current active interval (if still connected),
 * merging intervals so temporary disconnects are excluded and no time is double-counted.
 *
 * @param {string} meetingId
 * @param {string} userId
 * @param {number} [now=Date.now()]
 * @returns {number} duration in seconds
 */
export function getServerConnectionDuration(meetingId, userId, now = Date.now()) {
  const intervals = getParticipantIntervals(meetingId, userId, now)
  return intervals.reduce((sum, iv) => sum + iv.seconds, 0)
}

/**
 * Calculate the verified attendance duration strictly using authenticated server-side connection intervals.
 * Never trusts or relies on client-supplied presenceSeconds.
 * Integrates process-local memory with durable Supabase database records (participants.joined_at, participants.left_at,
 * and meeting_attendance.presence_seconds) to protect against Render restarts and multi-instance load balancing.
 *
 * @param {Object} params
 * @param {string} params.meetingId
 * @param {string} params.userId
 * @param {Object} [params.part] - Database record from public.participants
 * @param {Object} [params.existingRecord] - Database record from public.meeting_attendance
 * @param {Object} [params.meetingCheck] - Database record from public.meetings
 * @param {number} [params.now=Date.now()]
 * @returns {{ duration: number, hasTracking: boolean }}
 */
export function calculateVerifiedAttendanceDuration({
  meetingId,
  userId,
  part,
  existingRecord,
  meetingCheck,
  now = Date.now()
}) {
  const inMemoryIntervals = getParticipantIntervals(meetingId, userId, now)
  const dbIntervals = []

  // 1. Inspect DB participant record from Supabase
  if (part && part.joined_at) {
    const joinTime = new Date(part.joined_at).getTime()
    let leaveTime = part.left_at ? new Date(part.left_at).getTime() : now

    if (meetingCheck && meetingCheck.ended_at) {
      const meetingEndTime = new Date(meetingCheck.ended_at).getTime()
      if (leaveTime > meetingEndTime) {
        leaveTime = meetingEndTime
      }
    }

    if (leaveTime >= joinTime) {
      dbIntervals.push({
        start: joinTime,
        end: leaveTime,
        seconds: Math.max(0, Math.floor((leaveTime - joinTime) / 1000))
      })
    }
  }

  // 2. Prefer in-memory granular intervals if present to preserve offline gaps; otherwise fallback to durable DB intervals
  const allIntervals = inMemoryIntervals.length > 0 ? inMemoryIntervals : dbIntervals
  const merged = mergeIntervals(allIntervals)
  const mergedSeconds = merged.reduce((sum, iv) => sum + iv.seconds, 0)

  // 3. Durable prior session presence from Supabase meeting_attendance
  const priorDurablePresence = existingRecord?.presence_seconds != null ? Number(existingRecord.presence_seconds) : 0

  // Check if any trusted tracking exists on the server
  const hasTracking = merged.length > 0 || (part && Boolean(part.joined_at)) || priorDurablePresence > 0

  if (!hasTracking) {
    return { duration: 0, hasTracking: false }
  }

  // Multi-session continuity / reconnection accumulation:
  // If in-memory tracking has the full picture, use mergedSeconds.
  // If durable DB presence exists from prior sessions and current session is subsequent, accumulate.
  let finalDuration = mergedSeconds
  if (priorDurablePresence > 0) {
    const recordTime = existingRecord?.updated_at ? new Date(existingRecord.updated_at).getTime() : 0
    const earliestIntervalStart = allIntervals.length > 0 ? Math.min(...allIntervals.map(iv => iv.start)) : 0

    if (recordTime > 0 && earliestIntervalStart >= recordTime) {
      finalDuration = priorDurablePresence + mergedSeconds
    } else if (mergedSeconds > 0 && mergedSeconds < priorDurablePresence) {
      finalDuration = priorDurablePresence + mergedSeconds
    } else {
      finalDuration = Math.max(mergedSeconds, priorDurablePresence)
    }
  }

  return {
    duration: finalDuration,
    hasTracking: true
  }
}

/**
 * Checks whether an attendance update is an idempotent duplicate.
 * Prevents network retries or identical calls from inflating or double-accumulating attendance.
 *
 * @param {string} meetingId
 * @param {string} userId
 * @param {string} signature - Hash or signature of the update payload
 * @param {number} [ttlMs=60000] - Idempotency TTL in milliseconds
 * @returns {boolean} true if this is a duplicate update
 */
export function isDuplicateAttendanceUpdate(meetingId, userId, signature, ttlMs = 60000) {
  if (!meetingId || !userId || !signature) return false
  const key = `${getSessionKey(meetingId, userId)}:${signature}`
  const now = Date.now()

  const existingTime = recentSubmissions.get(key)
  if (existingTime && (now - existingTime) < ttlMs) {
    console.log(`[Attendance Tracker] Duplicate attendance update detected for key=${key}`)
    return true
  }

  recentSubmissions.set(key, now)

  // Prune old entries occasionally
  if (recentSubmissions.size > 1000) {
    for (const [k, time] of recentSubmissions.entries()) {
      if (now - time > ttlMs) {
        recentSubmissions.delete(k)
      }
    }
  }

  return false
}

/**
 * Clear in-memory session tracking for a specific meeting (e.g. on meeting deletion or cleanup).
 * @param {string} meetingId
 */
export function clearMeetingAttendanceTracking(meetingId) {
  if (!meetingId) return
  const prefix = `${String(meetingId).trim().toLowerCase()}:`
  for (const key of sessions.keys()) {
    if (key.startsWith(prefix)) {
      sessions.delete(key)
    }
  }
  for (const key of recentSubmissions.keys()) {
    if (key.startsWith(prefix)) {
      recentSubmissions.delete(key)
    }
  }
  console.log(`[Attendance Tracker] Cleared session tracking for meeting=${meetingId}`)
}

/**
 * Reset all tracking state (used in automated tests).
 */
export function resetAttendanceTracking() {
  sessions.clear()
  recentSubmissions.clear()
}
