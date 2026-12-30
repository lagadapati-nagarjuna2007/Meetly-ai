import crypto from 'crypto'

/**
 * Verifies an internal server-only secret using constant-time comparison.
 * Fails closed: returns 503 if INTERNAL_API_SECRET is not configured.
 * Rejects any ordinary user request (even with a valid JWT) lacking a matching secret.
 */
export const requireInternalSecret = (req, res, next) => {
  const configured = typeof process.env.INTERNAL_API_SECRET === 'string'
    ? process.env.INTERNAL_API_SECRET.trim()
    : ''

  if (!configured) {
    return res.status(503).json({
      success: false,
      message: 'Internal maintenance endpoint is not configured.'
    })
  }

  const supplied = typeof req.headers?.['x-internal-secret'] === 'string'
    ? req.headers['x-internal-secret'].trim()
    : ''

  if (!supplied) {
    return res.status(403).json({
      success: false,
      message: 'Forbidden: internal authorization required.'
    })
  }

  const configuredBuf = Buffer.from(configured, 'utf8')
  const suppliedBuf = Buffer.from(supplied, 'utf8')

  if (
    configuredBuf.length !== suppliedBuf.length ||
    !crypto.timingSafeEqual(configuredBuf, suppliedBuf)
  ) {
    return res.status(403).json({
      success: false,
      message: 'Forbidden: invalid internal secret.'
    })
  }

  next()
}
