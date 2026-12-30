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

const upload = multer({ storage: multer.memoryStorage() })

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
router.post('/transcript', upload.single('file'), submitTranscriptChunk)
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
