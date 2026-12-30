import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  STREAM_PERMISSIONS,
  createPermissionRequestStore,
  approveStreamPermissionRequest
} from '../../src/components/meeting/streamPermissionUtils.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '../..')

describe('Meetly AI — StreamPermissionControls Mount & Lifecycle Verification', () => {
  it('1. Mounts StreamPermissionControls ONLY inside StreamVideoAdapter, and RealtimeKitAdapter is removed', () => {
    const streamAdapter = fs.readFileSync(
      path.join(repoRoot, 'src/components/meeting/StreamVideoAdapter.jsx'),
      'utf8'
    )
    const cfAdapterExists = fs.existsSync(
      path.join(repoRoot, 'src/components/meeting/RealtimeKitAdapter.jsx')
    )
    const meetingView = fs.readFileSync(
      path.join(repoRoot, 'src/components/meeting/MeetingRoomView.jsx'),
      'utf8'
    )

    assert.ok(streamAdapter.includes('<StreamPermissionControls'))
    assert.equal(cfAdapterExists, false)
    assert.equal(meetingView.includes('StreamPermissionControls'), false)
  })

  it('2. Passes all required StreamPermissionControls props and checks actual Stream capabilities', () => {
    const src = fs.readFileSync(
      path.join(repoRoot, 'src/components/meeting/StreamVideoAdapter.jsx'),
      'utf8'
    )

    const requiredProps = [
      'canModerate={canModerate}',
      'canSendAudio={canSendAudio}',
      'canSendVideo={canSendVideo}',
      'canScreenShare={canScreenShare}',
      'pendingSelfRequests={pendingSelfRequests}',
      'deniedPermissions={deniedPermissions}',
      'pendingHostRequests={pendingPermissionRequests}',
      'approvedParticipants={approvedParticipants}',
      'onRequestPermission={handleRequestPermission}',
      'onCancelSelfRequest={handleCancelPermissionRequest}',
      'onApproveRequest={handleApprovePermission}',
      'onRejectRequest={handleRejectPermission}',
      'onRevokePermission={handleRevokePermission}'
    ]

    for (const prop of requiredProps) {
      assert.ok(src.includes(prop), `Missing prop wiring: ${prop}`)
    }

    assert.ok(src.includes('useOwnCapabilities'))
    assert.ok(src.includes('UPDATE_CALL_PERMISSIONS'))
    assert.ok(src.includes("call.on('call.permission_request'"))
    assert.ok(src.includes("call.on('call.permissions_updated'"))
    assert.ok(src.includes('unsubscribeReq()'))
    assert.ok(src.includes('unsubscribeUpd()'))
  })

  it('3. Revoked permissions disable publishing and duplicate requests are deduplicated', async () => {
    const store = createPermissionRequestStore()
    store.add({ user: { id: 'u1', name: 'Alice' }, permissions: ['send-audio'] })
    store.add({ user: { id: 'u1', name: 'Alice' }, permissions: ['send-audio'] })
    assert.equal(store.size(), 1)
    assert.deepEqual(store.get('u1').permissions, ['send-audio'])

    // Approving mic does NOT grant camera
    const granted = []
    const call = {
      grantPermissions: async (uid, perms) => granted.push({ uid, perms })
    }
    await approveStreamPermissionRequest({
      call,
      userId: 'u1',
      permissions: [STREAM_PERMISSIONS.SEND_AUDIO]
    })
    assert.deepEqual(granted, [{ uid: 'u1', perms: ['send-audio'] }])
    assert.equal(granted[0].perms.includes('send-video'), false)

    // Source checks that revoked_permissions disables local media
    const src = fs.readFileSync(
      path.join(repoRoot, 'src/components/meeting/StreamVideoAdapter.jsx'),
      'utf8'
    )
    assert.ok(src.includes('revoked.includes(STREAM_PERMISSIONS.SEND_AUDIO)'))
    assert.ok(src.includes('revoked.includes(STREAM_PERMISSIONS.SEND_VIDEO)'))
    assert.ok(src.includes('revoked.includes(STREAM_PERMISSIONS.SCREENSHARE)'))
  })

  it('4. Synchronizes host_mute_toggle and meeting_mute_all_changed listeners with Stream mic state and cleans up', () => {
    const src = fs.readFileSync(
      path.join(repoRoot, 'src/components/meeting/StreamVideoAdapter.jsx'),
      'utf8'
    )
    assert.ok(src.includes('useMicrophoneState'))
    assert.ok(src.includes("currentSocket.on('host_mute_toggle'"))
    assert.ok(src.includes("currentSocket.off('host_mute_toggle'"))
    assert.ok(src.includes("currentSocket.on('meeting_mute_all_changed'"))
    assert.ok(src.includes("currentSocket.off('meeting_mute_all_changed'"))
  })
})
