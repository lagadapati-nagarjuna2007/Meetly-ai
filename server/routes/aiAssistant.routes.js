import express from 'express'
import { handleStandaloneAIChatRequest } from '../controllers/aiChat.controller.js'
import { authenticateToken } from '../middleware/auth.js'

const router = express.Router()

router.use(authenticateToken)

// Standalone AI Assistant chat endpoints
router.post('/chat', handleStandaloneAIChatRequest)
router.post('/', handleStandaloneAIChatRequest)

export default router
