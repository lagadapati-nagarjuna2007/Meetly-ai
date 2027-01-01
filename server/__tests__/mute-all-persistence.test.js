import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { supabase } from '../config/supabase.js'
import {
  isMuteAllEnabled,
  isActiveMeetingHost,
  toggleMuteAll,
  acceptJoinRequest,
  reconcileMuteAllForParticipant,
  reconcileMeetingMuteAllState,
  reconcileActiveMuteAllMeetings,
  startMuteAllReconciliationWorker,
  stopMuteAllReconciliationWorker,
  setSecurityDatabaseClient,
  resetSecurityDatabaseClient,
  setStreamModerationService,
  resetStreamModerationService
} from '../controllers/securityController.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '../..')

const HOST_ID = '11111111-1111-4111-8111-111111111111'
const DEFERRED_ID = '22222222-2222-4222-8222-222222222222'
const ALICE_ID = '33333333-3333-4333-8333-333333333333'
const BOB_ID = '44444444-4444-4444-8444-444444444444'
const MEETING_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const MEETING_CODE = 'MUTE1234'

function createMockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code
      return this
    },
    json(payload) {
      this.body = payload
      return this
    }
  }
}

function createMockReq({ userId, body = {}, emitted = [] }) {
  return {
    user: { id: userId },
    body,
    app: {
      get: (key) => {
        if (key === 'io') {
          return {
            to: (room) => ({
              emit: (event, payload) => emitted.push({ room, event, payload })
            })
          }
        }
        return null
      }
    }
  }
}

function createInMemoryDb(initialMeetings, initialParticipants) {
  const state = {
    meetings: initialMeetings.map((m) => ({ ...m })),
    participants: initialParticipants.map((p) => ({ ...p }))
  }

  return {
    state,
    from(table) {
      const filters = []
      let rangeBounds = null
      const op = { type: 'select', payload: null }

      const matches = (row) =>
        filters.every(({ kind, col, val }) => {
          if (kind === 'eq') return row[col] === val
          if (kind === 'neq') return row[col] !== val
          if (kind === 'in') return val.includes(row[col])
          return true
        })

      const execute = async () => {
        const rows = state[table] || []
        if (op.type === 'select') {
          let result = rows.filter(matches).map((r) => ({ ...r }))
          if (rangeBounds) {
            result = result.slice(rangeBounds.from, rangeBounds.to + 1)
          }
          return { data: result, error: null }
        }
        if (op.type === 'update') {
          const updated = []
          for (const row of rows) {
            if (matches(row)) {
              Object.assign(row, op.payload)
              updated.push({ ...row })
            }
          }
          return { data: updated, error: null }
        }
        return { data: [], error: null }
      }

      const chain = {
        select() {
          if (op.type !== 'update') op.type = 'select'
          return chain
        },
        update(payload) {
          op.type = 'update'
          op.payload = payload
          return chain
        },
        eq(col, val) {
          filters.push({ kind: 'eq', col, val })
          return chain
        },
        neq(col, val) {
          filters.push({ kind: 'neq', col, val })
          return chain
        },
        in(col, val) {
          filters.push({ kind: 'in', col, val })
          return chain
        },
        range(from, to) {
          rangeBounds = { from, to }
          return chain
        },
        async maybeSingle() {
          const { data, error } = await execute()
          return { data: data[0] || null, error }
        },
        then(resolve, reject) {
          return execute().then(resolve, reject)
        }
      }

      return chain
    }
  }
}

describe('Meetly AI — Persistent Mute All Security State', () => {
  let db
  let origFrom
  let streamCalls
  let failStreamCount
  let streamHook

  beforeEach(() => {
    stopMuteAllReconciliationWorker()
    streamCalls = []
    failStreamCount = 0
    streamHook = null
    db = createInMemoryDb(
      [
        {
          meeting_id: MEETING_ID,
          meeting_code: MEETING_CODE,
          room_name: 'room-mute1234',
          host_id: HOST_ID,
          assigned_host_id: DEFERRED_ID,
          active_host_id: HOST_ID,
          meeting_status: 'Active',
          is_deleted: false,
          mute_all_enabled: false,
          mute_all_locked_by: null,
          mute_all_updated_at: null,
          mute_all_version: 0,
          mute_all_synced_version: 0
        }
      ],
      [
        { meeting_id: MEETING_ID, user_id: HOST_ID, participant_status: 'joined' },
        { meeting_id: MEETING_ID, user_id: DEFERRED_ID, participant_status: 'joined' },
        { meeting_id: MEETING_ID, user_id: ALICE_ID, participant_status: 'joined' },
        { meeting_id: MEETING_ID, user_id: BOB_ID, participant_status: 'disconnected' }
      ]
    )

    origFrom = supabase.from
    supabase.from = db.from.bind(db)
    setSecurityDatabaseClient(db)

    setStreamModerationService({
      isConfigured: () => true,
      deriveCallId: (meeting) => meeting.room_name,
      moderateParticipant: async (payload) => {
        streamCalls.push(payload)
        if (typeof streamHook === 'function') {
          await streamHook(payload)
        }
        if (failStreamCount > 0) {
          failStreamCount--
          throw new Error('Transient Stream timeout')
        }
        return { synced: true }
      }
    })
  })

  afterEach(() => {
    stopMuteAllReconciliationWorker()
    supabase.from = origFrom
    resetSecurityDatabaseClient()
    resetStreamModerationService()
  })

  it('1, 2 & 3. Activating and disabling Mute All persists state + monotonic version in PostgreSQL', async () => {
    const emitted = []
    const onRes = createMockRes()
    await toggleMuteAll(
      createMockReq({ userId: HOST_ID, body: { meetingCode: MEETING_CODE, muteAllEnabled: true }, emitted }),
      onRes
    )

    assert.equal(onRes.statusCode, 200)
    assert.equal(onRes.body.muteAllEnabled, true)
    assert.equal(onRes.body.muteAllVersion, 1)
    assert.equal(onRes.body.streamSynced, true)
    assert.equal(onRes.body.syncPending, false)
    assert.equal(db.state.meetings[0].mute_all_enabled, true)
    assert.equal(db.state.meetings[0].mute_all_version, 1)
    assert.equal(db.state.meetings[0].mute_all_synced_version, 1)
    assert.ok(emitted.some((e) => e.event === 'meeting_mute_all_changed' && e.payload.version === 1))

    // Simulated restart: reset DI clients, keep DB row
    resetSecurityDatabaseClient()
    setSecurityDatabaseClient(db)
    assert.equal(isMuteAllEnabled(db.state.meetings[0]), true)

    const offRes = createMockRes()
    await toggleMuteAll(
      createMockReq({ userId: HOST_ID, body: { meetingCode: MEETING_CODE, muteAllEnabled: false }, emitted }),
      offRes
    )
    assert.equal(offRes.statusCode, 200)
    assert.equal(offRes.body.muteAllEnabled, false)
    assert.equal(offRes.body.muteAllVersion, 2)
    assert.equal(db.state.meetings[0].mute_all_version, 2)
    assert.equal(db.state.meetings[0].mute_all_synced_version, 2)
  })

  it('4. Deferred assigned_host_id is NOT exempt; only active_host_id || host_id is exempt before/after transfer & revocation', async () => {
    const meeting = db.state.meetings[0]
    assert.equal(isActiveMeetingHost(meeting, HOST_ID), true)
    assert.equal(isActiveMeetingHost(meeting, DEFERRED_ID), false)

    // Before transfer: deferred assigned host IS muted alongside Alice & Bob
    const onRes = createMockRes()
    await toggleMuteAll(
      createMockReq({ userId: HOST_ID, body: { meetingCode: MEETING_CODE, muteAllEnabled: true } }),
      onRes
    )
    assert.equal(onRes.statusCode, 200)
    assert.deepEqual(streamCalls[0].targetUserIds.sort(), [DEFERRED_ID, ALICE_ID, BOB_ID].sort())

    // Simulate transfer: DEFERRED_ID becomes active_host_id
    streamCalls = []
    meeting.active_host_id = DEFERRED_ID
    assert.equal(isActiveMeetingHost(meeting, DEFERRED_ID), true)
    assert.equal(isActiveMeetingHost(meeting, HOST_ID), false)

    const afterTransferHost = await reconcileMuteAllForParticipant({ meeting, userId: DEFERRED_ID })
    assert.equal(afterTransferHost.reason, 'HOST_EXEMPT')
    const afterTransferPrevHost = await reconcileMuteAllForParticipant({ meeting, userId: HOST_ID })
    assert.equal(afterTransferPrevHost.synced, true)
    assert.deepEqual(streamCalls[0].targetUserIds, [HOST_ID])

    // Simulate revocation: HOST_ID restored as active_host_id
    meeting.active_host_id = HOST_ID
    assert.equal(isActiveMeetingHost(meeting, HOST_ID), true)
    assert.equal(isActiveMeetingHost(meeting, DEFERRED_ID), false)
  })

  it('5. Non-host and deferred host cannot toggle Mute All (403)', async () => {
    const deferredRes = createMockRes()
    await toggleMuteAll(
      createMockReq({ userId: DEFERRED_ID, body: { meetingCode: MEETING_CODE, muteAllEnabled: true } }),
      deferredRes
    )
    assert.equal(deferredRes.statusCode, 403)
    assert.equal(db.state.meetings[0].mute_all_enabled, false)
  })

  it('6. Out-of-order concurrent toggle during in-flight Stream sync converges to latest PostgreSQL state', async () => {
    db.state.meetings[0].mute_all_enabled = true
    db.state.meetings[0].mute_all_version = 1
    db.state.meetings[0].mute_all_synced_version = 0

    let bumpedDuringFirstCall = false
    streamHook = async (payload) => {
      if (!bumpedDuringFirstCall && payload.action === 'mute-all') {
        bumpedDuringFirstCall = true
        // Simulate another instance disabling Mute All (v2) while v1 mute-all is still in flight
        db.state.meetings[0].mute_all_enabled = false
        db.state.meetings[0].mute_all_version = 2
      }
    }

    const result = await reconcileMeetingMuteAllState(MEETING_ID)
    assert.equal(result.synced, true)
    assert.equal(result.converged, true)
    assert.equal(result.version, 2)
    assert.equal(result.action, 'unlock-all')
    assert.equal(result.passes, 2)
    assert.equal(db.state.meetings[0].mute_all_synced_version, 2)
    assert.deepEqual(streamCalls.map((c) => c.action), ['mute-all', 'unlock-all'])
  })

  it('7. Transient Stream failure retries; exhausted retries leave syncPending: true and reconcileActiveMuteAllMeetings recovers', async () => {
    failStreamCount = 1
    const retryOkRes = createMockRes()
    await toggleMuteAll(
      createMockReq({ userId: HOST_ID, body: { meetingCode: MEETING_CODE, muteAllEnabled: true } }),
      retryOkRes
    )
    assert.equal(retryOkRes.body.streamSynced, true)
    assert.equal(retryOkRes.body.syncPending, false)
    assert.equal(streamCalls.length, 2)

    streamCalls = []
    failStreamCount = 5
    const failRes = createMockRes()
    await toggleMuteAll(
      createMockReq({ userId: HOST_ID, body: { meetingCode: MEETING_CODE, muteAllEnabled: true } }),
      failRes
    )
    assert.equal(failRes.body.streamSynced, false)
    assert.equal(failRes.body.syncPending, true)
    assert.ok(failRes.body.syncWarning)
    assert.equal(db.state.meetings[0].mute_all_version, 2)
    assert.equal(db.state.meetings[0].mute_all_synced_version, 1)

    failStreamCount = 0
    streamCalls = []
    const recon = await reconcileActiveMuteAllMeetings()
    assert.equal(recon.reconciled, 1)
    assert.equal(recon.failed, 0)
    assert.equal(db.state.meetings[0].mute_all_synced_version, 2)
  })

  it('8. Worker respects ENABLE_BACKGROUND_WORKERS=false and prevents duplicate scheduling', () => {
    const disabled = startMuteAllReconciliationWorker({ enabled: false })
    assert.equal(disabled.started, false)
    assert.equal(disabled.reason, 'DISABLED')

    const first = startMuteAllReconciliationWorker({ enabled: true, intervalMs: 60_000 })
    assert.equal(first.started, true)
    const second = startMuteAllReconciliationWorker({ enabled: true, intervalMs: 60_000 })
    assert.equal(second.started, false)
    assert.equal(second.reason, 'ALREADY_RUNNING')
    assert.equal(stopMuteAllReconciliationWorker(), true)
  })

  it('9. Multi-page active meeting reconciliation processes all pages without dropping meetings', async () => {
    db.state.meetings.push(
      {
        ...db.state.meetings[0],
        meeting_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        meeting_code: 'MUTE2222',
        room_name: 'room-mute2222',
        mute_all_enabled: true,
        mute_all_version: 1,
        mute_all_synced_version: 0
      },
      {
        ...db.state.meetings[0],
        meeting_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        meeting_code: 'MUTE3333',
        room_name: 'room-mute3333',
        mute_all_enabled: true,
        mute_all_version: 1,
        mute_all_synced_version: 0
      }
    )

    const recon = await reconcileActiveMuteAllMeetings({ pageSize: 1 })
    assert.equal(recon.total, 2)
    assert.equal(recon.reconciled, 2)
    assert.equal(recon.failed, 0)
    assert.equal(db.state.meetings[1].mute_all_synced_version, 1)
    assert.equal(db.state.meetings[2].mute_all_synced_version, 1)
  })

  it('10. Ended meetings reject Mute All updates with 409', async () => {
    db.state.meetings[0].meeting_status = 'Ended'
    const res = createMockRes()
    await toggleMuteAll(
      createMockReq({ userId: HOST_ID, body: { meetingCode: MEETING_CODE, muteAllEnabled: true } }),
      res
    )
    assert.equal(res.statusCode, 409)
    assert.equal(res.body.code, 'MEETING_ENDED')
  })

  it('11. SQL migration, server worker startup, and fail-closed admission wiring are present', () => {
    const sql = fs.readFileSync(
      path.join(repoRoot, 'migrations/20270101_persist_mute_all_state.sql'),
      'utf8'
    )
    assert.match(sql, /ADD COLUMN IF NOT EXISTS mute_all_enabled BOOLEAN NOT NULL DEFAULT false/i)
    assert.match(sql, /ADD COLUMN IF NOT EXISTS mute_all_locked_by UUID NULL REFERENCES public\.users\(id\) ON DELETE SET NULL/i)
    assert.match(sql, /ADD COLUMN IF NOT EXISTS mute_all_updated_at TIMESTAMPTZ NULL/i)
    assert.match(sql, /ADD COLUMN IF NOT EXISTS mute_all_version BIGINT NOT NULL DEFAULT 0/i)
    assert.match(sql, /ADD COLUMN IF NOT EXISTS mute_all_synced_version BIGINT NOT NULL DEFAULT 0/i)
    assert.match(sql, /CREATE INDEX IF NOT EXISTS idx_meetings_mute_all_active/i)
    assert.match(sql, /mute_all_enabled\s*=\s*true/i)
    assert.match(sql, /mute_all_version\s*>\s*0/i)
    assert.match(sql, /mute_all_synced_version\s*<\s*mute_all_version/i)

    const serverSrc = fs.readFileSync(path.join(repoRoot, 'server/server.js'), 'utf8')
    assert.ok(serverSrc.includes('startMuteAllReconciliationWorker()'))
    assert.ok(serverSrc.includes('stopMuteAllReconciliationWorker()'))
    assert.ok(serverSrc.includes("process.once('SIGTERM'"))
    assert.ok(serverSrc.includes("process.once('SIGINT'"))

    const securitySrc = fs.readFileSync(path.join(repoRoot, 'server/controllers/securityController.js'), 'utf8')
    assert.ok(securitySrc.includes("code: 'MUTE_ALL_SYNC_FAILED'"))
    assert.equal(securitySrc.includes('meeting.assigned_host_id'), false)

    const meetingSrc = fs.readFileSync(path.join(repoRoot, 'server/controllers/meetingController.js'), 'utf8')
    assert.ok(meetingSrc.includes("code: 'MUTE_ALL_SYNC_FAILED'"))
    assert.ok(meetingSrc.includes('isActiveMeetingHost'))
    assert.equal((meetingSrc.match(/mute_all_enabled:\s*false/g) || []).length, 3)
  })

  it('12. Crash recovery: periodic worker reconciles unlocked active meetings (v > 0, synced === version) after stale late mute', async () => {
    // State after Instance B unlocked (v2, synced=2) and Instance A's delayed mute-all landed then crashed
    db.state.meetings[0].mute_all_enabled = false
    db.state.meetings[0].mute_all_version = 2
    db.state.meetings[0].mute_all_synced_version = 2
    let simulatedStreamMuted = true // stale state left behind by crashed Instance A

    setStreamModerationService({
      isConfigured: () => true,
      deriveCallId: (meeting) => meeting.room_name,
      moderateParticipant: async (payload) => {
        streamCalls.push(payload)
        if (payload.action === 'mute-all') simulatedStreamMuted = true
        if (payload.action === 'unlock-all') simulatedStreamMuted = false
        return { synced: true }
      }
    })

    const recon = await reconcileActiveMuteAllMeetings()
    assert.equal(recon.total, 1)
    assert.equal(recon.reconciled, 1)
    assert.equal(recon.failed, 0)
    assert.equal(streamCalls.length, 1)
    assert.equal(streamCalls[0].action, 'unlock-all')
    assert.equal(simulatedStreamMuted, false)
  })

  it('13. Admission ordering: Mute All restriction runs BEFORE finalize_participant_admission_tx; failure blocks finalization and rolls back', async () => {
    db.state.meetings[0].mute_all_enabled = true
    db.state.meetings[0].mute_all_version = 1
    db.state.users = [
      { id: ALICE_ID, full_name: 'Alice', email: 'alice@example.com' }
    ]

    const events = []
    const origRpc = supabase.rpc
    supabase.from = (table) => {
      if (table === 'users') {
        const chain = {
          select: () => chain,
          eq: () => chain,
          maybeSingle: async () => ({ data: db.state.users[0], error: null })
        }
        return chain
      }
      if (table === 'participants') {
        const chain = {
          select: () => chain,
          eq: () => chain,
          in: () => chain,
          delete: () => chain,
          maybeSingle: async () => ({ data: { participant_status: 'joined' }, error: null })
        }
        return chain
      }
      return db.from(table)
    }

    supabase.rpc = async (fn) => {
      events.push(`rpc:${fn}`)
      if (fn === 'accept_join_request_tx') return { data: 'fp-alice', error: null }
      if (fn === 'finalize_participant_admission_tx') return { data: true, error: null }
      if (fn === 'create_join_request_tx') return { data: true, error: null }
      return { data: null, error: null }
    }

    try {
      // 13a. Success ordering: addMember -> mute-all -> finalize_participant_admission_tx
      setStreamModerationService({
        isConfigured: () => true,
        deriveCallId: (m) => m.room_name,
        addMember: async () => {
          events.push('stream:addMember')
        },
        removeMember: async () => {
          events.push('stream:removeMember')
        },
        moderateParticipant: async (p) => {
          events.push(`stream:${p.action}`)
          return { synced: true }
        }
      })

      const emittedOk = []
      const resOk = createMockRes()
      await acceptJoinRequest(
        createMockReq({ userId: HOST_ID, body: { meetingCode: MEETING_CODE, userId: ALICE_ID }, emitted: emittedOk }),
        resOk
      )
      assert.equal(resOk.statusCode, 200)
      assert.ok(events.indexOf('stream:addMember') < events.indexOf('stream:mute-all'))
      assert.ok(events.indexOf('stream:mute-all') < events.indexOf('rpc:finalize_participant_admission_tx'))

      // 13b. Failure ordering: mute-all fails -> removeMember + rollback, NO finalize, NO participant_accepted, HTTP 503
      events.length = 0
      setStreamModerationService({
        isConfigured: () => true,
        deriveCallId: (m) => m.room_name,
        addMember: async () => {
          events.push('stream:addMember')
        },
        removeMember: async () => {
          events.push('stream:removeMember')
        },
        moderateParticipant: async (p) => {
          events.push(`stream:${p.action}:fail`)
          throw new Error('Stream unavailable')
        }
      })

      const emittedFail = []
      const resFail = createMockRes()
      await acceptJoinRequest(
        createMockReq({ userId: HOST_ID, body: { meetingCode: MEETING_CODE, userId: ALICE_ID }, emitted: emittedFail }),
        resFail
      )
      assert.equal(resFail.statusCode, 503)
      assert.equal(resFail.body.code, 'MUTE_ALL_SYNC_FAILED')
      assert.equal(events.includes('rpc:finalize_participant_admission_tx'), false)
      assert.equal(events.includes('stream:removeMember'), true)
      assert.equal(emittedFail.some((e) => e.event === 'participant_accepted'), false)
    } finally {
      supabase.rpc = origRpc
    }
  })
})
