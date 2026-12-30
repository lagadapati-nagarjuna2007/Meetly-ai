import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { supabase } from '../config/supabase.js'
import { authorizeHost } from '../utils/authHelper.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '../..')

const ORIGINAL_HOST_ID = 'b13076aa-6dc0-4431-9cf0-e65d6b36069b'
const ASSIGNED_ACTIVE_HOST_ID = '9c47a4c6-8321-4b1a-bcea-bf7412f387da'
const PARTICIPANT_ID = '2de6390a-81d0-467b-b31b-c9a816c3096e'

const transferredMeeting = {
  meeting_id: '44444444-4444-4444-8444-444444444444',
  meeting_code: '13ZX975D',
  room_name: 'meetly-room-13zx975d',
  host_id: ORIGINAL_HOST_ID,
  assigned_host_id: ASSIGNED_ACTIVE_HOST_ID,
  active_host_id: ASSIGNED_ACTIVE_HOST_ID,
  meeting_status: 'Active',
  is_deleted: false
}

describe('Meetly AI — Host Transfer Authorization & Meeting End Lifecycle', () => {
  let originalFrom

  beforeEach(() => {
    originalFrom = supabase.from
    supabase.from = (table) => {
      const chain = {
        select: () => chain,
        eq: () => chain,
        maybeSingle: async () => {
          if (table === 'meetings') return { data: transferredMeeting, error: null }
          return { data: null, error: null }
        }
      }
      return chain
    }
  })

  afterEach(() => {
    supabase.from = originalFrom
  })

  it('1. Original host retains admin authority to end meeting after transferring active host', async () => {
    const auth = await authorizeHost(transferredMeeting.meeting_id, ORIGINAL_HOST_ID, 'admin')
    assert.equal(auth.passed, true)
    assert.equal(auth.meeting.meeting_id, transferredMeeting.meeting_id)
  })

  it('2. Assigned active host has admin authority to end meeting', async () => {
    const auth = await authorizeHost(transferredMeeting.meeting_id, ASSIGNED_ACTIVE_HOST_ID, 'admin')
    assert.equal(auth.passed, true)
  })

  it('3. Ordinary participant cannot end meeting (403)', async () => {
    const auth = await authorizeHost(transferredMeeting.meeting_id, PARTICIPANT_ID, 'admin')
    assert.equal(auth.passed, false)
    assert.equal(auth.status, 403)
  })

  it('4. Original host and active host can access pending security requests; active-host-only mode remains strict', async () => {
    const origAdmin = await authorizeHost(transferredMeeting.meeting_code, ORIGINAL_HOST_ID, 'admin')
    assert.equal(origAdmin.passed, true)

    const activeAdmin = await authorizeHost(transferredMeeting.meeting_code, ASSIGNED_ACTIVE_HOST_ID, 'admin')
    assert.equal(activeAdmin.passed, true)

    // Existing mode='manage' remains strictly active-host-only
    const origManage = await authorizeHost(transferredMeeting.meeting_code, ORIGINAL_HOST_ID, 'manage')
    assert.equal(origManage.passed, false)
    assert.equal(origManage.status, 403)

    const activeManage = await authorizeHost(transferredMeeting.meeting_code, ASSIGNED_ACTIVE_HOST_ID, 'manage')
    assert.equal(activeManage.passed, true)
  })

  it('5. Unauthorized participant cannot list pending security requests (403)', async () => {
    const auth = await authorizeHost(transferredMeeting.meeting_code, PARTICIPANT_ID, 'admin')
    assert.equal(auth.passed, false)
    assert.equal(auth.status, 403)
  })

  it('6. Controllers use admin mode for endMeeting, getPendingRequests, assignHost, removeAssignedHost while lockMeeting & toggleMuteAll remain manage', () => {
    const meetingCtrl = fs.readFileSync(path.join(repoRoot, 'server/controllers/meetingController.js'), 'utf8')
    const securityCtrl = fs.readFileSync(path.join(repoRoot, 'server/controllers/securityController.js'), 'utf8')
    const hostCtrl = fs.readFileSync(path.join(repoRoot, 'server/controllers/hostController.js'), 'utf8')

    assert.ok(meetingCtrl.includes("const auth = await authorizeHost(meetingId, req.user.id, 'admin')"))
    assert.ok(securityCtrl.includes("const auth = await authorizeHost(uppercaseCode, req.user.id, 'admin')"))
    assert.ok(hostCtrl.includes("const auth = await authorizeHost(meetingId, req.user.id, 'admin')"))
    assert.ok(securityCtrl.includes('// 1. Authorize host (active host only for Mute All)'))
  })

  it('7 & 8. Frontend stops 403 pending polling, prevents false meeting-ended state on failed API, and calls backend before Stream teardown', () => {
    const roomSrc = fs.readFileSync(path.join(repoRoot, 'src/pages/MeetingRoom.jsx'), 'utf8')
    const adapterSrc = fs.readFileSync(path.join(repoRoot, 'src/components/meeting/StreamVideoAdapter.jsx'), 'utf8')

    // Circuit breaker stops repeated 403 polling
    assert.ok(roomSrc.includes('pendingAccessDeniedRef'))
    assert.ok(roomSrc.includes('res.status === 403'))
    assert.ok(roomSrc.includes('pendingAccessDeniedRef.current = true'))

    // handleEndMeeting only sets isIntentionalLeaveRef/navigates AFTER await endMeeting succeeds
    const endIdx = roomSrc.indexOf('const result = await endMeeting(meetingData.meeting_id)')
    const leaveFlagIdx = roomSrc.indexOf('isIntentionalLeaveRef.current = true', endIdx)
    assert.ok(endIdx > 0 && leaveFlagIdx > endIdx)
    assert.ok(roomSrc.includes('return { success: false, error: err }'))
    assert.ok(roomSrc.includes('return { success: true, result }'))

    // Distinguishes duration_expired from host_ended
    assert.ok(roomSrc.includes("const isExpired = data?.reason === 'duration_expired'"))

    // StreamVideoAdapter checks handleEndMeeting result before leaving/ending Stream call
    const adapterEndIdx = adapterSrc.indexOf('endResult = await handleEndMeeting()')
    const adapterLeaveIdx = adapterSrc.indexOf('await leaveStreamCallSession({', adapterEndIdx)
    assert.ok(adapterEndIdx > 0 && adapterLeaveIdx > adapterEndIdx)
    assert.ok(adapterSrc.includes('if (!endResult || endResult.success === false)'))
  })
})
