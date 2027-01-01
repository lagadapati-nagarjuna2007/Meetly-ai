import express from 'express'
import { authenticateToken } from '../middleware/auth.js'
import {
  startRecordingSession,
  getMultipartUploadPartUrl,
  uploadPartDirect,
  completeRecordingSession,
  abortRecordingSession,
  getRecordingStatus,
  getRecordingStreamUrl,
  getRecordingDownloadUrl,
  deleteRecordingSession
} from '../controllers/recordingController.js'

// mergeParams: true allows accessing :meetingId from the parent router
const router = express.Router({ mergeParams: true })

// Guarantee every mount of recordingRoutes requires JWT authentication
// while avoiding duplicate jwt.verify() when already authenticated by a parent router.
router.use((req, res, next) => {
  if (req.user?.id) {
    return next()
  }
  return authenticateToken(req, res, next)
})

router.post('/start', startRecordingSession)
router.post('/part-url', getMultipartUploadPartUrl)
router.post('/upload-part', express.raw({ type: '*/*', limit: '100mb' }), uploadPartDirect)
router.post('/complete', completeRecordingSession)
router.post('/abort', abortRecordingSession)
router.get('/', getRecordingStatus)
router.get('/stream', getRecordingStreamUrl)
router.get('/download', getRecordingDownloadUrl)
router.delete('/', deleteRecordingSession)

export default router
