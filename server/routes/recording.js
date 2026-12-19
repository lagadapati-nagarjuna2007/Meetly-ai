import express from 'express'
import { authenticateToken } from '../middleware/auth.js'
import { authorizeRecordingHost } from '../utils/recordingAuth.js'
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

// Enforce authentication before any route handler or body-buffering middleware (e.g. express.raw)
router.use(authenticateToken)

// Verify meeting host authorization BEFORE buffering raw upload payloads into memory
const requireRecordingHostBeforeBuffer = async (req, res, next) => {
  try {
    const auth = await authorizeRecordingHost(req.params.meetingId, req.user?.id)
    if (!auth.passed) {
      return res.status(auth.status).json({ message: auth.message })
    }
    req.recordingAuth = auth
    return next()
  } catch (err) {
    console.error('[Recording Auth Middleware Error]:', err)
    return res.status(500).json({ message: 'Failed to verify recording host authorization.' })
  }
}

router.post('/start', startRecordingSession)
router.post('/part-url', getMultipartUploadPartUrl)
router.post(
  '/upload-part',
  requireRecordingHostBeforeBuffer,
  express.raw({ type: '*/*', limit: '100mb' }),
  uploadPartDirect
)
router.post('/complete', completeRecordingSession)
router.post('/abort', abortRecordingSession)
router.get('/', getRecordingStatus)
router.get('/stream', getRecordingStreamUrl)
router.get('/download', getRecordingDownloadUrl)
router.delete('/', deleteRecordingSession)

export default router
