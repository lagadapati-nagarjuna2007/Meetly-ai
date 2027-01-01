import express from 'express'
import multer from 'multer'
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
import {
  requestScreenShare,
  cancelScreenShareRequest,
  approveScreenShareRequest,
  rejectScreenShareRequest,
  revokeScreenSharePermission,
  verifyScreenShareAuthorization,
  getScreenShareStatus
} from '../controllers/screenShareController.js'
import { authenticateToken } from '../middleware/auth.js'
import { requireInternalSecret } from '../middleware/internalAuth.js'
import recordingRoutes from './recording.js'
import { getAttendedMeetingsWithRecordings } from '../controllers/recordingController.js'
import { runRecordingRetentionCycle } from '../services/recordingRetention.js'

export const MAX_TRANSCRIPT_FILE_SIZE_BYTES = 10 * 1024 * 1024 // 10 MB (15s audio chunks are typically < 1 MB)
export const TRANSCRIPT_ALLOWED_MIME_TYPES = new Set([
  'audio/webm',
  'video/webm',
  'audio/mp4',
  'video/mp4',
  'audio/ogg',
  'audio/mpeg',
  'audio/mp3',
  'audio/wav',
  'audio/x-wav',
  'audio/flac',
  'audio/m4a',
  'audio/x-m4a'
])
export const TRANSCRIPT_ALLOWED_EXTENSIONS = new Set([
  '.webm',
  '.mp4',
  '.ogg',
  '.oga',
  '.mp3',
  '.mpeg',
  '.wav',
  '.flac',
  '.m4a',
  '.opus'
])

const getFileExtension = (filename = '') => {
  const clean = String(filename || '').trim().toLowerCase()
  const idx = clean.lastIndexOf('.')
  return idx >= 0 ? clean.slice(idx) : ''
}

const transcriptUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_TRANSCRIPT_FILE_SIZE_BYTES,
    files: 1,
    fields: 10,
    parts: 11,
    fieldSize: 16 * 1024
  },
  fileFilter: (req, file, cb) => {
    const baseMime = String(file?.mimetype || '').split(';')[0].trim().toLowerCase()
    const ext = getFileExtension(file?.originalname)

    const mimeAllowed = TRANSCRIPT_ALLOWED_MIME_TYPES.has(baseMime)
    const extAllowed = !ext || TRANSCRIPT_ALLOWED_EXTENSIONS.has(ext)

    if (!mimeAllowed || !extAllowed) {
      const err = new Error('Unsupported transcript audio format. Allowed formats: webm, mp4, ogg, mp3, wav, flac, m4a.')
      err.code = 'UNSUPPORTED_AUDIO_TYPE'
      err.status = 415
      return cb(err, false)
    }

    return cb(null, true)
  }
})

export const handleTranscriptUpload = (req, res, next) => {
  transcriptUpload.single('file')(req, res, (err) => {
    if (!err) return next()

    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({
          code: 'FILE_TOO_LARGE',
          message: `Audio chunk exceeds the maximum allowed size of ${Math.round(MAX_TRANSCRIPT_FILE_SIZE_BYTES / (1024 * 1024))} MB.`
        })
      }
      return res.status(400).json({
        code: err.code || 'UPLOAD_ERROR',
        message: `Invalid multipart upload: ${err.message}`
      })
    }

    if (err.code === 'UNSUPPORTED_AUDIO_TYPE') {
      return res.status(415).json({
        code: 'UNSUPPORTED_AUDIO_TYPE',
        message: err.message
      })
    }

    return res.status(400).json({
      code: 'UPLOAD_ERROR',
      message: 'Failed to process uploaded audio file.'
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
router.post('/transcript', handleTranscriptUpload, submitTranscriptChunk)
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

// Screen-share host approval routes (server-enforced)
router.post('/security/screen-share/request', requestScreenShare)
router.post('/security/screen-share/cancel', cancelScreenShareRequest)
router.post('/security/screen-share/approve', approveScreenShareRequest)
router.post('/security/screen-share/reject', rejectScreenShareRequest)
router.post('/security/screen-share/revoke', revokeScreenSharePermission)
router.post('/security/screen-share/verify', verifyScreenShareAuthorization)
router.get('/security/screen-share/status/:meetingCode', getScreenShareStatus)

// Details and metadata endpoints
router.get('/details/:meetingId', getMeetingDetails)
router.get('/participants/:meetingId', getMeetingParticipants)

// Parameter-based endpoints (backward compatibility and dashboard controls)
router.get('/', getRecentMeetings)
router.get('/history', getMeetingHistory)
router.get('/attended', getAttendedMeetingsWithRecordings)

// Internal maintenance trigger for retention cleanup (requires server-only INTERNAL_API_SECRET)
router.post('/internal/recording-cleanup', requireInternalSecret, async (req, res) => {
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
