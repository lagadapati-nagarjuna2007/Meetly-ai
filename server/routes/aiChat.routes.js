import express from 'express'
import {
  handleAIChatRequest,
  handleGetRemainingRequests,
  getMeetingTranscriptText
} from '../controllers/aiChat.controller.js'
import { authenticateToken } from '../middleware/auth.js'

const router = express.Router()

router.use(authenticateToken)

// Meeting-scoped AI chat endpoints (authoritative transcript and meeting quota enforced)
router.post('/:meetingId/ai-chat', handleAIChatRequest)
router.get('/:meetingId/ai-chat/remaining', handleGetRemainingRequests)
router.get('/:meetingId/transcript', getMeetingTranscriptText)

export default router
