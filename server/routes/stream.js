import express from 'express'
import rateLimit from 'express-rate-limit'
import { authenticateToken } from '../middleware/auth.js'
import { issueStreamToken, authorizeStreamSession } from '../controllers/streamController.js'

const router = express.Router()

const streamTokenLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => {
    res.status(429).json({
      message: 'Too many token requests. Please try again later.'
    })
  }
})

// Secure all Stream routes with existing JWT authentication middleware
router.use(authenticateToken)

router.post('/token', streamTokenLimiter, issueStreamToken)
router.post('/session', streamTokenLimiter, authorizeStreamSession)

export default router
