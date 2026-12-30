/**
 * Stream Video Request-to-Speak & Host Permission Approval Utilities
 *
 * Strictly enforces granular permissions using Stream's official APIs:
 * - call.requestPermissions({ permissions })
 * - call.on('call.permission_request', handler)
 * - call.grantPermissions(userId, permissions)
 * - call.revokePermissions(userId, permissions)
 *
 * A request for microphone access ('send-audio') NEVER automatically grants
 * camera ('send-video') or screen sharing ('screenshare').
 */

export const STREAM_PERMISSIONS = {
  SEND_AUDIO: 'send-audio',
  SEND_VIDEO: 'send-video',
  SCREENSHARE: 'screenshare'
}

const ALLOWED_REQUESTABLE = new Set(Object.values(STREAM_PERMISSIONS))

/**
 * Filters a list of capabilities to only valid requestable publish permissions.
 *
 * @param {string[]} permissions
 * @returns {string[]}
 */
export function sanitizeRequestedPermissions(permissions = []) {
  if (!Array.isArray(permissions)) return []
  return Array.from(
    new Set(
      permissions
        .map((p) => (typeof p === 'string' ? p.trim() : ''))
        .filter((p) => ALLOWED_REQUESTABLE.has(p))
    )
  )
}

/**
 * Requests one or more specific Stream publish permissions (e.g. ['send-audio']).
 *
 * @param {Object} params
 * @param {Object} params.call
 * @param {string[]} params.permissions
 * @returns {Promise<{ requested: boolean, permissions: string[] }>}
 */
export async function requestStreamPermissions({ call, permissions = [] } = {}) {
  const clean = sanitizeRequestedPermissions(permissions)
  if (!call || typeof call.requestPermissions !== 'function') {
    throw new Error('Stream call does not support requestPermissions.')
  }
  if (clean.length === 0) {
    throw new Error('At least one valid permission is required.')
  }

  await call.requestPermissions({ permissions: clean })
  return { requested: true, permissions: clean }
}

/**
 * Grants ONLY the specific requested permissions to a user.
 *
 * @param {Object} params
 * @param {Object} params.call
 * @param {string} params.userId
 * @param {string[]} params.permissions
 * @returns {Promise<{ granted: boolean, userId: string, permissions: string[] }>}
 */
export async function approveStreamPermissionRequest({ call, userId, permissions = [] } = {}) {
  const clean = sanitizeRequestedPermissions(permissions)
  if (!call || typeof call.grantPermissions !== 'function') {
    throw new Error('Stream call does not support grantPermissions.')
  }
  if (!userId || typeof userId !== 'string' || !userId.trim()) {
    throw new Error('Valid userId is required to grant permissions.')
  }
  if (clean.length === 0) {
    throw new Error('At least one valid permission is required to grant.')
  }

  await call.grantPermissions(userId.trim(), clean)
  return { granted: true, userId: userId.trim(), permissions: clean }
}

/**
 * Revokes previously granted permissions from a user.
 * Stream also mutes the corresponding active track server-side.
 *
 * @param {Object} params
 * @param {Object} params.call
 * @param {string} params.userId
 * @param {string[]} params.permissions
 * @returns {Promise<{ revoked: boolean, userId: string, permissions: string[] }>}
 */
export async function revokeStreamPermissions({ call, userId, permissions = [] } = {}) {
  const clean = sanitizeRequestedPermissions(permissions)
  if (!call || typeof call.revokePermissions !== 'function') {
    throw new Error('Stream call does not support revokePermissions.')
  }
  if (!userId || typeof userId !== 'string' || !userId.trim()) {
    throw new Error('Valid userId is required to revoke permissions.')
  }
  if (clean.length === 0) {
    throw new Error('At least one valid permission is required to revoke.')
  }

  await call.revokePermissions(userId.trim(), clean)
  return { revoked: true, userId: userId.trim(), permissions: clean }
}

/**
 * Creates a lightweight store for tracking pending `call.permission_request` events.
 */
export function createPermissionRequestStore() {
  // Map<userId, { userId, user, permissions: string[], requestedAt: number }>
  const requests = new Map()

  const add = (event) => {
    const userId = event?.user?.id || event?.userId
    if (!userId) return null

    const incoming = sanitizeRequestedPermissions(event?.permissions || [])
    if (incoming.length === 0) return null

    const existing = requests.get(userId)
    const mergedPermissions = existing
      ? Array.from(new Set([...existing.permissions, ...incoming]))
      : incoming

    const entry = {
      userId,
      user: event?.user || existing?.user || { id: userId },
      permissions: mergedPermissions,
      requestedAt: existing?.requestedAt || Date.now()
    }
    requests.set(userId, entry)
    return entry
  }

  const remove = (userId) => {
    if (!userId) return false
    return requests.delete(userId)
  }

  const clear = () => {
    requests.clear()
  }

  return {
    add,
    remove,
    clear,
    list: () => Array.from(requests.values()),
    get: (userId) => requests.get(userId) || null,
    size: () => requests.size
  }
}
