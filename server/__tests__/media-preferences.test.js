import test from 'node:test'
import assert from 'node:assert/strict'
import * as MediaPrefsModule from '../../src/utils/mediaPreferences.js'
import {
  MEDIA_PREFS_KEY_PREFIX,
  MEDIA_PREFS_LAST_USER_KEY,
  DEFAULT_MEDIA_PREFERENCES,
  normalizeMediaUserId,
  resolveMediaUserId,
  getMediaStorageKey,
  getSavedMediaPreferences,
  saveMediaPreference,
  resolveInitialMediaState
} from '../../src/utils/mediaPreferences.js'

function createMockStorage() {
  const store = new Map()
  return {
    getItem(key) {
      return store.has(key) ? store.get(key) : null
    },
    setItem(key, value) {
      store.set(key, String(value))
    },
    removeItem(key) {
      store.delete(key)
    },
    clear() {
      store.clear()
    },
    _dump() {
      return Object.fromEntries(store.entries())
    }
  }
}

test('1. Sensible defaults for users without saved preferences & boolean-only storage', () => {
  const storage = createMockStorage()
  const userId = 'aaaaaaaa-1111-4111-8111-111111111111'

  const prefs = getSavedMediaPreferences(userId, storage)
  assert.deepEqual(prefs, { micEnabled: true, camEnabled: true })

  saveMediaPreference(userId, { micEnabled: false, camEnabled: false }, storage)
  const rawEntries = storage._dump()
  const userEntry = rawEntries[`${MEDIA_PREFS_KEY_PREFIX}${userId}`]
  assert.ok(userEntry)
  assert.deepEqual(JSON.parse(userEntry), { micEnabled: false, camEnabled: false })
})

test('2. Per-user isolation and independent device toggling without side effects', () => {
  const storage = createMockStorage()
  const userA = 'aaaaaaaa-1111-4111-8111-111111111111'
  const userB = 'bbbbbbbb-2222-4222-8222-222222222222'

  // User A turns OFF only microphone
  saveMediaPreference(userA, { micEnabled: false }, storage)
  assert.deepEqual(getSavedMediaPreferences(userA, storage), {
    micEnabled: false,
    camEnabled: true
  })

  // User A turns OFF camera; microphone remains OFF
  saveMediaPreference(userA, { camEnabled: false }, storage)
  assert.deepEqual(getSavedMediaPreferences(userA, storage), {
    micEnabled: false,
    camEnabled: false
  })

  // User A turns ON microphone; camera remains OFF
  saveMediaPreference(userA, { micEnabled: true }, storage)
  assert.deepEqual(getSavedMediaPreferences(userA, storage), {
    micEnabled: true,
    camEnabled: false
  })

  // User B still has untouched defaults
  assert.deepEqual(getSavedMediaPreferences(userB, storage), {
    micEnabled: true,
    camEnabled: true
  })
})

test('3. Scenario: Both Mic and Camera turned OFF before refresh stay OFF after refresh without activating hardware', () => {
  const storage = createMockStorage()
  const userId = '11111111-1111-4111-8111-111111111111'

  // User joins with defaults (both ON), then turns OFF both Mic and Camera
  saveMediaPreference(userId, { micEnabled: false, camEnabled: false }, storage)

  // After refresh: resolve initial media state before hardware initialization
  const initial = resolveInitialMediaState({ userId, isHost: false, muteAllEnabled: false, storage })
  assert.equal(initial.shouldEnableMic, false, 'Mic must remain OFF after refresh')
  assert.equal(initial.shouldEnableCam, false, 'Cam must remain OFF after refresh')
  assert.equal(initial.mutedByHost, false)
})

test('4. Scenario: Mic ON + Camera OFF and Mic OFF + Camera ON preserved accurately across refresh', () => {
  const storage = createMockStorage()
  const userId = '22222222-2222-4222-8222-222222222222'

  // Case A: Mic ON, Camera OFF
  saveMediaPreference(userId, { micEnabled: true, camEnabled: false }, storage)
  const initialA = resolveInitialMediaState({ userId, isHost: false, muteAllEnabled: false, storage })
  assert.equal(initialA.shouldEnableMic, true)
  assert.equal(initialA.shouldEnableCam, false)

  // Case B: Mic OFF, Camera ON
  saveMediaPreference(userId, { micEnabled: false, camEnabled: true }, storage)
  const initialB = resolveInitialMediaState({ userId, isHost: false, muteAllEnabled: false, storage })
  assert.equal(initialB.shouldEnableMic, false)
  assert.equal(initialB.shouldEnableCam, true)
})

test('5. Host mute_all_enabled overrides participant mic ON at join without overwriting saved preference', () => {
  const storage = createMockStorage()
  const userId = '33333333-3333-4333-8333-333333333333'
  saveMediaPreference(userId, { micEnabled: true, camEnabled: false }, storage)

  const initial = resolveInitialMediaState({
    userId,
    isHost: false,
    muteAllEnabled: true,
    storage
  })

  assert.equal(initial.shouldEnableMic, false, 'Participant must be muted when host enabled muteAll')
  assert.equal(initial.shouldEnableCam, false)
  assert.equal(initial.mutedByHost, true)
  // Saved preference in storage remains micEnabled: true for other meetings
  assert.deepEqual(getSavedMediaPreferences(userId, storage), {
    micEnabled: true,
    camEnabled: false
  })
})

test('6. Reconnection synchronization enforces saved OFF states without obsolete LiveKit functions', () => {
  const storage = createMockStorage()
  const userId = '44444444-4444-4444-8444-444444444444'
  saveMediaPreference(userId, { micEnabled: false, camEnabled: false }, storage)

  const initial = resolveInitialMediaState({ userId, storage })
  assert.equal(initial.shouldEnableMic, false)
  assert.equal(initial.shouldEnableCam, false)

  // Verify that obsolete LiveKit track synchronization functions are removed
  assert.strictEqual(MediaPrefsModule.readActualLiveKitMediaState, undefined, 'readActualLiveKitMediaState must not be exported')
  assert.strictEqual(MediaPrefsModule.unpublishLocalCameraTrack, undefined, 'unpublishLocalCameraTrack must not be exported')
  assert.strictEqual(MediaPrefsModule.applyInitialMediaState, undefined, 'applyInitialMediaState must not be exported')
  assert.strictEqual(MediaPrefsModule.toggleMicrophoneState, undefined, 'toggleMicrophoneState must not be exported')
  assert.strictEqual(MediaPrefsModule.toggleCameraState, undefined, 'toggleCameraState must not be exported')
  assert.strictEqual(MediaPrefsModule.syncAndEnforceMediaState, undefined, 'syncAndEnforceMediaState must not be exported')
})

test('7. resolveMediaUserId resolves user ID from AuthContext user or fallback participant properties', () => {
  assert.equal(
    resolveMediaUserId({ id: 'explicit-user-id' }, { customParticipantId: 'p-1' }),
    'explicit-user-id'
  )
  assert.equal(
    resolveMediaUserId(null, { customParticipantId: '55555555-5555-4555-8555-555555555555' }),
    '55555555-5555-4555-8555-555555555555'
  )
  assert.equal(
    resolveMediaUserId(null, { metadata: JSON.stringify({ userId: 'meta-user-id' }) }),
    'meta-user-id'
  )
  assert.equal(
    resolveMediaUserId(null, { id: 'rtk-id' }),
    'rtk-id'
  )
  assert.equal(
    resolveMediaUserId(null, null),
    ''
  )
})
