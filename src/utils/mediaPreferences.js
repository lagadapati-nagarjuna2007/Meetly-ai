/**
 * Media Preferences Persistence Utilities
 *
 * Persists only boolean device preferences ({ micEnabled, camEnabled }) per authenticated
 * user in browser localStorage. Never stores audio or video data.
 */

export const MEDIA_PREFS_KEY_PREFIX = 'meetly_media_prefs:'
export const MEDIA_PREFS_LAST_USER_KEY = 'meetly_media_prefs:__last_user__'

export const DEFAULT_MEDIA_PREFERENCES = Object.freeze({
  micEnabled: true,
  camEnabled: true
})

function getDefaultStorage() {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage
    }
  } catch (_) {}
  return null
}

export function normalizeMediaUserId(userId) {
  if (!userId || typeof userId !== 'string') return ''
  return userId.trim().toLowerCase()
}

/**
 * Resolves the current authenticated user's ID from AuthContext user, local participant
 * properties, metadata, or fallback participant resolver.
 */
export function resolveMediaUserId(user, localParticipant, resolveParticipantUserIdFn = null, dbParticipants = []) {
  if (user?.id && typeof user.id === 'string' && user.id.trim()) {
    return user.id.trim()
  }
  if (typeof resolveParticipantUserIdFn === 'function' && localParticipant) {
    const resolved = resolveParticipantUserIdFn(localParticipant, dbParticipants)
    if (resolved && typeof resolved === 'string' && resolved.trim()) {
      return resolved.trim()
    }
  }
  if (localParticipant?.customParticipantId && typeof localParticipant.customParticipantId === 'string' && localParticipant.customParticipantId.trim()) {
    return localParticipant.customParticipantId.trim()
  }
  if (localParticipant?.metadata) {
    try {
      const meta = typeof localParticipant.metadata === 'string'
        ? JSON.parse(localParticipant.metadata)
        : localParticipant.metadata
      if (meta?.userId && typeof meta.userId === 'string' && meta.userId.trim()) {
        return meta.userId.trim()
      }
    } catch (_) {}
  }
  if (localParticipant?.id && typeof localParticipant.id === 'string' && localParticipant.id.trim()) {
    return localParticipant.id.trim()
  }
  if (localParticipant?.identity && typeof localParticipant.identity === 'string' && localParticipant.identity.trim()) {
    return localParticipant.identity.trim()
  }
  return ''
}

export function getMediaStorageKey(userId, storage = getDefaultStorage()) {
  const normalized = normalizeMediaUserId(userId)
  if (normalized) {
    return `${MEDIA_PREFS_KEY_PREFIX}${normalized}`
  }
  // If userId is momentarily unavailable during early initial render, check the last active user key
  try {
    const lastUser = storage?.getItem(MEDIA_PREFS_LAST_USER_KEY)
    if (lastUser && typeof lastUser === 'string' && lastUser.trim()) {
      return `${MEDIA_PREFS_KEY_PREFIX}${lastUser.trim().toLowerCase()}`
    }
  } catch (_) {}
  return `${MEDIA_PREFS_KEY_PREFIX}default`
}

/**
 * Reads saved boolean media preferences for the given user.
 * Returns { micEnabled: boolean, camEnabled: boolean }.
 */
export function getSavedMediaPreferences(userId, storage = getDefaultStorage()) {
  if (!storage) {
    return { ...DEFAULT_MEDIA_PREFERENCES }
  }
  try {
    const key = getMediaStorageKey(userId, storage)
    const raw = storage.getItem(key)
    if (!raw) {
      return { ...DEFAULT_MEDIA_PREFERENCES }
    }
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') {
      return { ...DEFAULT_MEDIA_PREFERENCES }
    }
    return {
      micEnabled: typeof parsed.micEnabled === 'boolean' ? parsed.micEnabled : DEFAULT_MEDIA_PREFERENCES.micEnabled,
      camEnabled: typeof parsed.camEnabled === 'boolean' ? parsed.camEnabled : DEFAULT_MEDIA_PREFERENCES.camEnabled
    }
  } catch (_) {
    return { ...DEFAULT_MEDIA_PREFERENCES }
  }
}

/**
 * Saves partial or full media preferences ({ micEnabled?, camEnabled? }) for the user
 * without overwriting the other device's saved state.
 */
export function saveMediaPreference(userId, partialPrefs, storage = getDefaultStorage()) {
  const current = getSavedMediaPreferences(userId, storage)
  const next = {
    micEnabled: typeof partialPrefs?.micEnabled === 'boolean' ? partialPrefs.micEnabled : current.micEnabled,
    camEnabled: typeof partialPrefs?.camEnabled === 'boolean' ? partialPrefs.camEnabled : current.camEnabled
  }
  if (!storage) {
    return next
  }
  try {
    const normalized = normalizeMediaUserId(userId)
    if (normalized) {
      storage.setItem(MEDIA_PREFS_LAST_USER_KEY, normalized)
    }
    const key = getMediaStorageKey(userId, storage)
    storage.setItem(key, JSON.stringify(next))
  } catch (_) {}
  return next
}

/**
 * Computes the intended initial microphone and camera states before media devices
 * are initialized.
 */
export function resolveInitialMediaState({
  userId,
  isHost = false,
  muteAllEnabled = false,
  storage = getDefaultStorage()
} = {}) {
  const savedPrefs = getSavedMediaPreferences(userId, storage)
  const mutedByHost = Boolean(muteAllEnabled && !isHost)
  const shouldEnableMic = mutedByHost ? false : Boolean(savedPrefs.micEnabled)
  const shouldEnableCam = Boolean(savedPrefs.camEnabled)

  return {
    shouldEnableMic,
    shouldEnableCam,
    mutedByHost,
    savedPrefs
  }
}
