/**
 * GetStream.io Video SDK Backend Configuration & Service
 *
 * Provides server-side Stream client initialization, environment validation,
 * user upsert, and secure user token generation using `@stream-io/node-sdk`.
 *
 * Official GetStream Video API Documentation:
 * https://getstream.io/video/docs/api/
 */

import dotenv from 'dotenv'
import path from 'path'
import { fileURLToPath } from 'url'
import { StreamClient } from '@stream-io/node-sdk'

// Ensure local .env is loaded if this module is imported independently
const __dirname = path.dirname(fileURLToPath(import.meta.url))
dotenv.config({ path: path.resolve(__dirname, '../../.env') })

const DEFAULT_TOKEN_VALIDITY_SECONDS = 60 * 60 // 1 hour

// Cached default client keyed by apiKey + secret fingerprint (never stores/logs secret)
let cachedClient = null
let cachedApiKey = null
let cachedApiSecret = null

/**
 * Validates and retrieves required GetStream.io Video credentials.
 * Throws a descriptive Error if any required variable is missing.
 * Never includes credential values in error messages.
 *
 * @param {Object} [overrides] - Optional overrides for dependency injection / testing
 * @returns {{ apiKey: string, apiSecret: string }}
 */
export const getStreamConfig = (overrides = {}) => {
  const apiKey =
    overrides.apiKey !== undefined
      ? String(overrides.apiKey || '').trim()
      : String(process.env.STREAM_API_KEY || '').trim()

  const apiSecret =
    overrides.apiSecret !== undefined
      ? String(overrides.apiSecret || '').trim()
      : String(process.env.STREAM_API_SECRET || '').trim()

  const missing = []
  if (!apiKey) missing.push('STREAM_API_KEY')
  if (!apiSecret) missing.push('STREAM_API_SECRET')

  if (missing.length > 0) {
    const err = new Error(
      `Stream Video configuration error: Missing required environment variable(s): ${missing.join(', ')}.`
    )
    err.code = 'STREAM_CONFIG_MISSING'
    err.status = 503
    throw err
  }

  return { apiKey, apiSecret }
}

/**
 * Safe check to verify whether required Stream Video credentials are configured.
 * Does not throw.
 *
 * @param {Object} [overrides]
 * @returns {boolean}
 */
export const isStreamConfigured = (overrides = {}) => {
  try {
    getStreamConfig(overrides)
    return true
  } catch {
    return false
  }
}

/**
 * Clears the cached StreamClient instance (intended for unit tests).
 */
export const resetStreamClientCache = () => {
  cachedClient = null
  cachedApiKey = null
  cachedApiSecret = null
}

/**
 * Returns a configured StreamClient instance.
 * Reuses a cached instance for the default environment configuration and
 * recreates it automatically if credentials change.
 *
 * @param {Object} [options]
 * @param {Object} [options.configOverrides] - Optional credential overrides
 * @param {Function} [options.clientFactory] - Optional factory (apiKey, apiSecret) => client for testing
 * @returns {StreamClient}
 */
export const getStreamClient = (options = {}) => {
  const { configOverrides = {}, clientFactory = null } = options
  const { apiKey, apiSecret } = getStreamConfig(configOverrides)

  if (typeof clientFactory === 'function') {
    return clientFactory(apiKey, apiSecret)
  }

  const hasOverrides =
    configOverrides.apiKey !== undefined || configOverrides.apiSecret !== undefined

  if (hasOverrides) {
    return new StreamClient(apiKey, apiSecret)
  }

  if (!cachedClient || cachedApiKey !== apiKey || cachedApiSecret !== apiSecret) {
    cachedClient = new StreamClient(apiKey, apiSecret)
    cachedApiKey = apiKey
    cachedApiSecret = apiSecret
  }

  return cachedClient
}

/**
 * Validates that a Stream user ID is a non-empty string.
 *
 * @param {unknown} userId
 * @returns {string} trimmed user ID
 */
export const normalizeStreamUserId = (userId) => {
  if (typeof userId !== 'string' || !userId.trim()) {
    const err = new Error('Stream Video error: A valid non-empty user ID is required.')
    err.code = 'INVALID_USER_ID'
    err.status = 400
    throw err
  }
  return userId.trim()
}

/**
 * Registers or updates a user in GetStream.io using `client.upsertUsers`.
 *
 * @param {Object} user
 * @param {string} user.id - Stable Meetly/Supabase user ID
 * @param {string} [user.name] - Display name
 * @param {string} [user.image] - Optional avatar URL
 * @param {string} [user.role] - Optional Stream role
 * @param {Object} [user.custom] - Optional custom metadata
 * @param {Object} [options] - Optional configOverrides / client / clientFactory
 * @returns {Promise<Object>}
 */
export const upsertStreamUser = async (user, options = {}) => {
  const id = normalizeStreamUserId(user?.id)

  const userPayload = { id }
  if (typeof user?.name === 'string' && user.name.trim()) {
    userPayload.name = user.name.trim()
  }
  if (typeof user?.image === 'string' && user.image.trim()) {
    userPayload.image = user.image.trim()
  }
  if (typeof user?.role === 'string' && user.role.trim()) {
    userPayload.role = user.role.trim()
  }
  if (user?.custom && typeof user.custom === 'object' && !Array.isArray(user.custom)) {
    userPayload.custom = user.custom
  }

  const client = options.client || getStreamClient(options)

  try {
    return await client.upsertUsers([userPayload])
  } catch (err) {
    const wrapped = new Error(`Stream Video error: Failed to upsert user (${err?.message || 'Unknown error'}).`)
    wrapped.code = err?.code || 'STREAM_UPSERT_ERROR'
    wrapped.status = err?.status || 502
    throw wrapped
  }
}

/**
 * Generates a short-lived Stream user authentication token.
 * Never logs the token or API secret.
 *
 * @param {string} userId - Verified Meetly/Supabase user ID
 * @param {Object} [options]
 * @param {number} [options.validityInSeconds=3600] - Token lifetime in seconds
 * @param {Object} [options.configOverrides] - Optional credential overrides
 * @param {Object} [options.client] - Optional injected StreamClient instance
 * @param {Function} [options.clientFactory] - Optional injected factory
 * @returns {string} Signed Stream user JWT token
 */
export const generateStreamUserToken = (userId, options = {}) => {
  const normalizedUserId = normalizeStreamUserId(userId)
  const { validityInSeconds = DEFAULT_TOKEN_VALIDITY_SECONDS } = options

  if (
    typeof validityInSeconds !== 'number' ||
    !Number.isFinite(validityInSeconds) ||
    validityInSeconds <= 0
  ) {
    const err = new Error('Stream Video error: validityInSeconds must be a positive number.')
    err.code = 'INVALID_TOKEN_VALIDITY'
    err.status = 400
    throw err
  }

  const client = options.client || getStreamClient(options)

  try {
    return client.generateUserToken({
      user_id: normalizedUserId,
      validity_in_seconds: Math.floor(validityInSeconds)
    })
  } catch (err) {
    const wrapped = new Error('Stream Video error: Failed to generate user token.')
    wrapped.code = err?.code || 'STREAM_TOKEN_ERROR'
    wrapped.status = 500
    throw wrapped
  }
}
