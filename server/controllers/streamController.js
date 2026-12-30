/**
 * Stream Video Controller
 *
 * - POST /api/stream/token   : Authenticated Meetly user token (Phase 1)
 * - POST /api/stream/session : Meeting-scoped authorized Stream call session (Phase 4)
 */

import { supabase } from '../config/supabase.js'
import {
  getStreamConfig,
  getStreamClient,
  generateStreamUserToken,
  normalizeStreamUserId,
  authorizeStreamCallSession,
  upsertStreamUser,
  addStreamCallMember,
  STREAM_CALL_TYPE
} from '../config/streamVideo.js'

/**
 * Factory for creating the Stream token handler with optional dependency injection.
 */
export const createStreamTokenHandler = ({
  getConfig = getStreamConfig,
  generateToken = generateStreamUserToken
} = {}) => {
  return async (req, res) => {
    try {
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
 * Factory for creating the meeting-scoped Stream session authorization handler.
 * Never trusts client-supplied `userId`, `isHost`, or `role` values.
 */
export const createStreamSessionHandler = ({
  supabaseClient = supabase,
  getConfig = getStreamConfig,
  getClient = getStreamClient,
  authorizeSession = authorizeStreamCallSession,
  upsertUser = upsertStreamUser,
  addCallMember = addStreamCallMember,
  generateUserToken = generateStreamUserToken
} = {}) => {
  return async (req, res) => {
    try {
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

      const meetingIdOrCode = req.body?.meetingId || req.body?.meetingCode || req.body?.roomName
      const deviceFingerprint =
        typeof req.body?.deviceFingerprint === 'string' && req.body.deviceFingerprint.trim()
          ? req.body.deviceFingerprint.trim()
          : null

      const authResult = await authorizeSession({
        userId,
        meetingIdOrCode,
        supabaseClient,
        deviceFingerprint
      })

      if (!authResult.authorized) {
        return res.status(authResult.status || 403).json({
          code: authResult.code,
          message: authResult.message || 'Not authorized to access this meeting.'
        })
      }

      const callType = authResult.callType || STREAM_CALL_TYPE
      const client = getClient()

      // Only the backend-verified active host may create/initialize the Stream call.
      if (authResult.canCreateCall) {
        try {
          await upsertUser({ id: userId }, { client })
          const call = client.video.call(callType, authResult.callId)
          if (typeof call.getOrCreate === 'function') {
            await call.getOrCreate({
              data: {
                created_by_id: userId,
                members: [{ user_id: userId, role: 'host' }]
              }
            })
          }
        } catch (createErr) {
          console.error('[StreamController] Stream call getOrCreate warning:', createErr?.code || 'STREAM_CALL_INIT_ERROR')
          return res.status(502).json({
            message: 'Failed to initialize Stream meeting call.'
          })
        }
      } else {
        // Server-managed call membership: add verified admitted attendee to the call.
        // Removing membership later immediately revokes access because we issue a
        // standard user token (NOT a call_cids call token).
        try {
          await addCallMember({
            callId: authResult.callId,
            userId,
            role: authResult.role,
            callType,
            options: { client }
          })
        } catch (memberErr) {
          console.error('[StreamController] Stream call member enrollment failed:', memberErr?.code || 'STREAM_MEMBER_ERROR')
          return res.status(502).json({
            message: 'Failed to authorize meeting membership.'
          })
        }
      }

      const token = generateUserToken(userId)

      return res.status(200).json({
        apiKey,
        userId,
        callType,
        callId: authResult.callId,
        token,
        tokenType: 'user',
        role: authResult.role,
        canCreateCall: authResult.canCreateCall,
        isHost: authResult.isHost,
        capabilities: authResult.capabilities
      })
    } catch (err) {
      console.error('[StreamController] Failed to authorize Stream session:', err?.code || 'STREAM_SESSION_ERROR')
      return res.status(500).json({
        message: 'Failed to authorize Stream video session.'
      })
    }
  }
}

export const issueStreamToken = createStreamTokenHandler()
export const authorizeStreamSession = createStreamSessionHandler()
