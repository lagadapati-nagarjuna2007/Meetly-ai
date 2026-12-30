import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  resolveEffectiveProvider,
  shouldMountProvider,
  validateSharedAdapterProps
} from '../../src/components/meeting/providerSelectionUtils.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '../..')

describe('Meetly AI — MeetingRoom Stream Video Sole Provider Suite', () => {
  it('1. Always resolves effective provider to stream', () => {
    assert.equal(resolveEffectiveProvider(), 'stream')
    assert.equal(resolveEffectiveProvider({ activeProvider: 'cloudflare' }), 'stream')
  })

  it('2. Mounts Stream when meetingData is available and reports missing otherwise', () => {
    assert.deepEqual(shouldMountProvider({ hasMeetingData: true }), {
      mountStream: true,
      hasUsableCredentials: true,
      selectedProvider: 'stream'
    })
    assert.deepEqual(shouldMountProvider({ hasMeetingData: false }), {
      mountStream: false,
      hasUsableCredentials: false,
      selectedProvider: null
    })
  })

  it('3. MeetingRoom.jsx mounts StreamVideoAdapter exclusively and contains zero Cloudflare imports', () => {
    const src = fs.readFileSync(path.join(repoRoot, 'src/pages/MeetingRoom.jsx'), 'utf8')
    assert.ok(src.includes('import StreamVideoAdapter'))
    assert.ok(src.includes('<StreamVideoAdapter'))
    assert.equal(src.includes('RealtimeKitAdapter'), false)
    assert.equal(src.includes('cloudflareToken'), false)
    assert.equal(src.includes('cloudflareMeetingId'), false)
  })

  it('4. validateSharedAdapterProps validates complete prop contract', () => {
    const missing = validateSharedAdapterProps({})
    assert.equal(missing.isValid, false)
    assert.ok(missing.missing.includes('meetingData'))
    assert.ok(missing.missing.includes('handleLeave'))
  })
})
