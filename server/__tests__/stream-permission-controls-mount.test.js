import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '../..')

describe('Meetly AI — Phase 5.1: StreamPermissionControls mounted for screen-share approval only', () => {
  it('mounts StreamPermissionControls inside StreamVideoAdapter with screen-share props only', () => {
    const src = fs.readFileSync(
      path.join(repoRoot, 'src/components/meeting/StreamVideoAdapter.jsx'),
      'utf8'
    )
    assert.ok(src.includes('<StreamPermissionControls'))
    assert.ok(src.includes('showScreenShareConfirm={showScreenShareConfirm}'))
    assert.ok(src.includes('onConfirmSendScreenShareRequest={handleConfirmSendScreenShareRequest}'))
    assert.ok(src.includes('onApproveRequest={handleApprovePermission}'))
    assert.ok(src.includes('onRejectRequest={handleRejectPermission}'))
    assert.ok(src.includes('onRevokePermission={handleRevokePermission}'))
    assert.ok(src.includes('screen_share_request_created'))
    assert.ok(src.includes('screen_share_request_updated'))
  })

  it('removes camera and microphone approval requests from StreamPermissionControls', () => {
    const src = fs.readFileSync(
      path.join(repoRoot, 'src/components/meeting/StreamPermissionControls.jsx'),
      'utf8'
    )
    assert.equal(src.includes('STREAM_PERMISSIONS.SEND_AUDIO'), false)
    assert.equal(src.includes('STREAM_PERMISSIONS.SEND_VIDEO'), false)
    assert.ok(src.includes('STREAM_PERMISSIONS.SCREENSHARE'))
    assert.ok(src.includes('screen-share-request-modal'))
  })
})
