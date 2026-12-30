/**
 * Stream Video Controller
 *
 * Issues short-lived GetStream.io user tokens strictly for authenticated
 * Meetly AI users using their verified JWT identity (Supabase user ID).
 */

import {
  getStreamConfig,
  generateStreamUserToken,
  normalizeStreamUserId
} from '../config/streamVideo.js'

/**
 * Factory for creating the Stream token handler with optional dependency injection
 * for unit testing.
 *
 * @param {Object} [deps]
 * @param {Function} [deps.getConfig]
 * @param {Function} [deps.generateToken]
 * @returns {Function} Express request handler
 */
export const createStreamTokenHandler = ({
  getConfig = getStreamConfig,
  generateToken = generateStreamUserToken
} = {}) => {
  return async (req, res) => {
    try {
      // Strictly derive user identity from the verified JWT attached by authenticateToken.
      // Any client-supplied userId in body/query/params is ignored.
      const rawUserId = req.user?.id
      let userId
      try {
        userId = normalizeStreamUserId(rawUserId)
      } catch {
        return res.status(401).json({
          message: 'Invalid authenticated user identity.'
        })
      }

      let apiKey
      try {
        const config = getConfig()
        apiKey = config.apiKey
      } catch (configErr) {
        if (configErr?.code === 'STREAM_CONFIG_MISSING') {
          return res.status(503).json({
            message: 'Stream Video service is not configured.'
          })
        }
        throw configErr
      }

      const token = generateToken(userId)

      return res.status(200).json({
        apiKey,
        userId,
        token
      })
    } catch (err) {
      console.error('[StreamController] Failed to issue Stream user token:', err?.code || 'STREAM_TOKEN_ERROR')
      return res.status(500).json({
        message: 'Failed to generate Stream video token.'
      })
    }
  }
}

/**
 * POST /api/stream/token
 * Returns { apiKey, userId, token } for the authenticated user.
 */
export const issueStreamToken = createStreamTokenHandler()
