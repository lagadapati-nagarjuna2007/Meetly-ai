import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  STREAM_CALL_TYPE,
  addStreamCallMember,
  generateStreamUserToken
} from '../config/streamVideo.js'
import { defaultCreateHostCall } from '../controllers/meetingController.js'
import { createStreamSessionHandler } from '../controllers/streamController.js'

const TEST_KEY = 'provisioning_test_key'
const TEST_SECRET = 'provisioning_test_secret_never_leak'

const baseMeeting = {
  meeting_id: '22222222-2222-4222-8222-222222222222',
  meeting_code: 'PROV1234',
  room_name: 'meetly-room-prov1234',
  host_id: 'host-uuid-prov',
  assigned_host_id: null,
  active_host_id: 'host-uuid-prov',
  meeting_status: 'Active',
  is_deleted: false
}

const makeMockSupabase = ({ meeting = baseMeeting, participant = null } = {}) => ({
  from: (table) => {
    const chain = {
      select: () => chain,
      eq: () => chain,
      maybeSingle: async () => {
        if (table === 'meetings') return { data: meeting, error: null }
        if (table === 'participants') return { data: participant, error: null }
        return { data: null, error: null }
      }
    }
    return chain
  }
})

const makeMockRes = () => ({
  statusCode: 200,
  body: null,
  status(code) {
    this.statusCode = code
    return this
  },
  json(data) {
    this.body = data
    return this
  }
})

describe('Meetly AI — Stream User Provisioning Regression Tests', () => {
  it('1. defaultCreateHostCall provisions host user via upsertUsers before calling getOrCreate', async () => {
    const order = []
    const upserted = []
    let createPayload = null

    const client = {
      upsertUsers: async (users) => {
        order.push('upsertUsers')
        upserted.push(...users)
        return { users: { [users[0].id]: users[0] } }
      },
      video: {
        call: (type, callId) => {
          assert.equal(type, STREAM_CALL_TYPE)
          assert.equal(callId, 'meetly-room-prov1234')
          return {
            getOrCreate: async (payload) => {
              order.push('getOrCreate')
              createPayload = payload
            }
          }
        }
      }
    }

    const res = await defaultCreateHostCall({
      callId: 'meetly-room-prov1234',
      hostUserId: 'host-uuid-prov',
      hostName: 'Host User',
      options: { client }
    })

    assert.deepEqual(res, { synced: true, callId: 'meetly-room-prov1234' })
    assert.deepEqual(order, ['upsertUsers', 'getOrCreate'])
    assert.deepEqual(upserted, [{ id: 'host-uuid-prov', name: 'Host User' }])
    assert.deepEqual(createPayload, {
      data: {
        created_by_id: 'host-uuid-prov',
        members: [{ user_id: 'host-uuid-prov', role: 'host' }]
      }
    })
  })

  it('2. addStreamCallMember provisions attendee user via upsertUsers before calling updateCallMembers', async () => {
    const order = []
    const upserted = []
    const memberUpdates = []

    const client = {
      upsertUsers: async (users) => {
        order.push('upsertUsers')
        upserted.push(...users)
        return { users: { [users[0].id]: users[0] } }
      },
      video: {
        call: (type, callId) => {
          assert.equal(type, STREAM_CALL_TYPE)
          assert.equal(callId, 'meetly-room-prov1234')
          return {
            updateCallMembers: async (req) => {
              order.push('updateCallMembers')
              memberUpdates.push(req)
            }
          }
        }
      }
    }

    const res = await addStreamCallMember({
      callId: 'meetly-room-prov1234',
      userId: '  attendee-uuid-new  ',
      role: 'call_member',
      name: 'Attendee User',
      options: { client }
    })

    assert.deepEqual(res, {
      synced: true,
      callId: 'meetly-room-prov1234',
      userId: 'attendee-uuid-new',
      role: 'call_member'
    })
    assert.deepEqual(order, ['upsertUsers', 'updateCallMembers'])
    assert.deepEqual(upserted, [{ id: 'attendee-uuid-new', name: 'Attendee User' }])
    assert.deepEqual(memberUpdates, [
      { update_members: [{ user_id: 'attendee-uuid-new', role: 'call_member' }] }
    ])
  })

  it('3. Existing Stream users are handled idempotently and preserve user IDs', async () => {
    const existingUsers = new Map([['existing-user-1', { id: 'existing-user-1', name: 'Old Name' }]])
    let upsertCalls = 0
    let memberUpdateCalls = 0

    const client = {
      upsertUsers: async (users) => {
        upsertCalls += 1
        for (const u of users) {
          existingUsers.set(u.id, { ...existingUsers.get(u.id), ...u })
        }
        return { users: Object.fromEntries(existingUsers) }
      },
      video: {
        call: () => ({
          updateCallMembers: async (req) => {
            memberUpdateCalls += 1
            assert.equal(req.update_members[0].user_id, 'existing-user-1')
          }
        })
      }
    }

    await addStreamCallMember({ callId: 'room-existing', userId: 'existing-user-1', options: { client } })
    await addStreamCallMember({ callId: 'room-existing', userId: 'existing-user-1', options: { client } })

    assert.equal(upsertCalls, 2)
    assert.equal(memberUpdateCalls, 2)
    assert.equal(existingUsers.get('existing-user-1').id, 'existing-user-1')
    assert.equal(existingUsers.get('existing-user-1').name, 'Old Name')
  })

  it('4. Provisioning failure aborts before getOrCreate or updateCallMembers and hides secrets', async () => {
    let getOrCreateCalled = false
    let updateMembersCalled = false

    const failingClient = {
      upsertUsers: async () => {
        const err = new Error(`upstream failure involving ${TEST_SECRET}`)
        err.code = 500
        throw err
      },
      video: {
        call: () => ({
          getOrCreate: async () => {
            getOrCreateCalled = true
          },
          updateCallMembers: async () => {
            updateMembersCalled = true
          }
        })
      }
    }

    await assert.rejects(
      () => defaultCreateHostCall({
        callId: 'room-fail',
        hostUserId: 'host-fail',
        options: { client: failingClient }
      }),
      (err) => {
        assert.equal(err.code, 500)
        assert.match(err.message, /Failed to upsert user/)
        return true
      }
    )
    assert.equal(getOrCreateCalled, false)

    await assert.rejects(
      () => addStreamCallMember({
        callId: 'room-fail',
        userId: 'attendee-fail',
        options: { client: failingClient }
      }),
      (err) => {
        assert.equal(err.code, 500)
        assert.match(err.message, /Failed to upsert user/)
        return true
      }
    )
    assert.equal(updateMembersCalled, false)

    // Session endpoint returns 502 cleanly without leaking secrets or issuing tokens
    const sessionHandler = createStreamSessionHandler({
      supabaseClient: makeMockSupabase({
        meeting: baseMeeting,
        participant: { participant_id: 'p1', participant_status: 'joined' }
      }),
      getConfig: () => ({ apiKey: TEST_KEY, apiSecret: TEST_SECRET }),
      getClient: () => failingClient,
      generateUserToken: (uid) =>
        generateStreamUserToken(uid, {
          configOverrides: { apiKey: TEST_KEY, apiSecret: TEST_SECRET }
        })
    })

    const hostRes = makeMockRes()
    await sessionHandler(
      { user: { id: 'host-uuid-prov' }, body: { meetingId: baseMeeting.meeting_id } },
      hostRes
    )
    assert.equal(hostRes.statusCode, 502)
    assert.equal(hostRes.body.token, undefined)
    assert.equal(JSON.stringify(hostRes.body).includes(TEST_SECRET), false)

    const attendeeRes = makeMockRes()
    await sessionHandler(
      { user: { id: 'attendee-uuid-1' }, body: { meetingId: baseMeeting.meeting_code } },
      attendeeRes
    )
    assert.equal(attendeeRes.statusCode, 502)
    assert.equal(attendeeRes.body.token, undefined)
    assert.equal(JSON.stringify(attendeeRes.body).includes(TEST_SECRET), false)
  })
})
