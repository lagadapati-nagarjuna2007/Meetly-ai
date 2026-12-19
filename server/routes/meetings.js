import crypto from 'crypto'
import express from 'express'
import multer from 'multer'
import rateLimit from 'express-rate-limit'
import {
  createMeeting,
  joinMeeting,
  activateMeeting,
  leaveMeeting,
  endMeeting,
  extendMeeting,
  triggerMeetingExpiration,
  lockMeeting,
  getMeetingDetails,
  getMeetingParticipants,
  renameMeeting,
  deleteMeeting,
  getRecentMeetings,
  getMeetingHistory,
  submitTranscriptChunk,
  generateSummary,
  getSummary,
  submitAttendance,
  getAttendanceReport,
  deleteAttendanceRecords
} from '../controllers/meetingController.js'
import {
  getHostStatus,
  assignHost,
  removeAssignedHost
} from '../controllers/hostController.js'
import {
  getPendingRequests,
  acceptJoinRequest,
  rejectJoinRequest,
  banDevice,
  toggleAutoAdmit,
  removeParticipant,
  muteParticipant,
  toggleMuteAll
} from '../controllers/securityController.js'
import { authenticateToken } from '../middleware/auth.js'
import recordingRoutes from './recording.js'
import { getAttendedMeetingsWithRecordings } from '../controllers/recordingController.js'
import { runRecordingRetentionCycle } from '../services/recordingRetention.js'

const MAX_TRANSCRIPT_FILE_SIZE_BYTES = 5 * 1024 * 1024 // 5 MB max per 15s audio chunk
const MAX_CONCURRENT_TRANSCRIPT_UPLOADS = 20
const ALLOWED_AUDIO_MIME_TYPES = new Set([
  'audio/webm',
  'audio/ogg',
  'audio/mp4',
  'audio/mpeg',
  'audio/mp3',
  'audio/wav',
  'audio/x-wav',
  'audio/aac',
  'audio/flac',
  'audio/x-m4a',
  'video/webm'
])

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_TRANSCRIPT_FILE_SIZE_BYTES,
    files: 1
  },
  fileFilter: (req, file, cb) => {
    const baseMime = String(file?.mimetype || '').split(';')[0].trim().toLowerCase()
    if (!ALLOWED_AUDIO_MIME_TYPES.has(baseMime)) {
      const err = new Error(`Unsupported audio file type: ${baseMime || 'unknown'}`)
      err.code = 'INVALID_FILE_TYPE'
      err.status = 415
      return cb(err)
    }
    cb(null, true)
  }
})

let activeTranscriptUploads = 0
const limitTranscriptConcurrency = (req, res, next) => {
  if (activeTranscriptUploads >= MAX_CONCURRENT_TRANSCRIPT_UPLOADS) {
    res.setHeader('Retry-After', '5')
    return res.status(503).json({
      success: false,
      message: 'Transcription service is busy. Please retry shortly.'
    })
  }

  activeTranscriptUploads += 1
  let released = false
  const release = () => {
    if (!released) {
      released = true
      activeTranscriptUploads = Math.max(0, activeTranscriptUploads - 1)
    }
  }
  res.on('finish', release)
  res.on('close', release)
  next()
}

const transcriptRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 12, // 15s chunks = ~4/min; 12/min allows retries and stop-flush without abuse
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req.user?.id ? `user:${req.user.id}` : 'anon'),
  validate: { keyGeneratorIpFallback: false },
  handler: (req, res) => {
    res.setHeader('Retry-After', '60')
    res.status(429).json({
      success: false,
      message: 'Too many transcription requests. Please try again shortly.'
    })
  }
})

const handleTranscriptUpload = (req, res, next) => {
  upload.single('file')(req, res, (err) => {
    if (!err) return next()
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({
          success: false,
          message: 'Audio chunk exceeds the maximum allowed size of 5 MB.'
        })
      }
      return res.status(400).json({
        success: false,
        message: err.message || 'Invalid file upload.'
      })
    }
    if (err.code === 'INVALID_FILE_TYPE') {
      return res.status(415).json({
        success: false,
        message: err.message || 'Unsupported audio file type.'
      })
    }
    return res.status(400).json({
      success: false,
      message: 'File upload failed.'
    })
  })
}

const router = express.Router()

// Secure all endpoints with authentication middleware
router.use(authenticateToken)

// Meeting lifecycle and management routes
router.post('/create', createMeeting)
router.post('/join', joinMeeting)
router.post('/activate', activateMeeting)
router.post('/leave', leaveMeeting)
router.get('/leave', leaveMeeting) // Support for navigator.sendBeacon
router.post('/end', endMeeting)
router.post('/extend', extendMeeting)
router.post('/expire', triggerMeetingExpiration)
router.post('/lock', lockMeeting)
router.post('/transcript', transcriptRateLimiter, limitTranscriptConcurrency, handleTranscriptUpload, submitTranscriptChunk)
router.post('/summary/generate', generateSummary)
router.get('/summary/:meetingId', getSummary)
router.post('/attendance', submitAttendance)
router.get('/attendance/report/:meetingId', getAttendanceReport)
router.delete('/attendance/report/:meetingId', deleteAttendanceRecords)

// Meeting Security management routes
router.get('/security/pending/:meetingCode', getPendingRequests)
router.post('/security/accept', acceptJoinRequest)
router.post('/security/reject', rejectJoinRequest)
router.post('/security/ban-device', banDevice)
router.post('/security/toggle-auto-admit', toggleAutoAdmit)
router.post('/security/remove', removeParticipant)
router.post('/security/mute-participant', muteParticipant)
router.post('/security/toggle-mute-all', toggleMuteAll)

// Details and metadata endpoints
router.get('/details/:meetingId', getMeetingDetails)
router.get('/participants/:meetingId', getMeetingParticipants)

// Parameter-based endpoints (backward compatibility and dashboard controls)
router.get('/', getRecentMeetings)
router.get('/history', getMeetingHistory)
router.get('/attended', getAttendedMeetingsWithRecordings)

// Internal maintenance trigger for retention cleanup (requires matching X-Internal-Secret)
const authorizeInternalCleanup = (req, res, next) => {
  const configuredSecret = process.env.INTERNAL_API_SECRET
  const providedSecret = req.headers['x-internal-secret']

  if (!configuredSecret || typeof providedSecret !== 'string') {
    return res.status(403).json({ success: false, message: 'Forbidden: Internal authorization required.' })
  }

  const expectedBuf = Buffer.from(configuredSecret, 'utf8')
  const providedBuf = Buffer.from(providedSecret, 'utf8')
  if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
    return res.status(403).json({ success: false, message: 'Forbidden: Invalid internal authorization.' })
  }

  next()
}

router.post('/internal/recording-cleanup', authorizeInternalCleanup, async (req, res) => {
  try {
    const result = await runRecordingRetentionCycle()
    return res.status(200).json({ success: true, ...result })
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message })
  }
})

// Host Management routes — must be before /:id catch-all
router.get('/:meetingId/host-status', getHostStatus)
router.post('/:meetingId/assign-host', assignHost)
router.delete('/:meetingId/assigned-host', removeAssignedHost)

// Recording sub-routes (canonical path: /api/meetings/:meetingId/recording/...)
router.use('/:meetingId/recording', recordingRoutes)

router.get('/:id', getMeetingDetails)
router.put('/:id', renameMeeting)
router.delete('/:id', deleteMeeting)

export default router
