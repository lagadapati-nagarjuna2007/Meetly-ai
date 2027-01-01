import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import jwt from 'jsonwebtoken'
import {
  extractSocketAuthUser,
  resolveVerifiedSocketUserId,
  resolveVerifiedPresenceEvent,
  registerPresenceEventHandlers
} from '../server.js'

const TEST_SECRET = 'socket_auth_test_secret_12345'

describe('Meetly AI — Socket.IO Verified Identity Security Suite', () => {
  it('1. Rejects missing or invalid JWT even when client claims a userId', () => {
    const orig = process.env.JWT_SECRET
    process.env.JWT_SECRET = TEST_SECRET
    try {
      const noTokenSocket = { handshake: { auth: {}, headers: {} } }
      assert.equal(resolveVerifiedSocketUserId(noTokenSocket), null)

      const forgedSocket = {
        handshake: {
          auth: { token: 'not-a-valid-jwt' },
          headers: {}
        }
      }
      assert.equal(resolveVerifiedSocketUserId(forgedSocket), null)

      const expiredJwt = jwt.sign({ id: 'victim-uuid' }, TEST_SECRET, { expiresIn: -10 })
      const expiredSocket = {
        handshake: {
          auth: { token: expiredJwt },
          headers: {}
        }
      }
      assert.equal(resolveVerifiedSocketUserId(expiredSocket), null)
      assert.equal(extractSocketAuthUser(expiredSocket).authenticated, false)
    } finally {
      if (orig !== undefined) process.env.JWT_SECRET = orig
      else delete process.env.JWT_SECRET
    }
  })

  it('2. Accepts valid JWT from handshake auth, Authorization header, or meetly_token cookie', () => {
    const orig = process.env.JWT_SECRET
    process.env.JWT_SECRET = TEST_SECRET
    try {
      const validJwt = jwt.sign({ id: 'real-user-123', email: 'real@meetly.ai' }, TEST_SECRET, { expiresIn: '1h' })

      assert.equal(
        resolveVerifiedSocketUserId({ handshake: { auth: { token: validJwt }, headers: {} } }),
        'real-user-123'
      )
      assert.equal(
        resolveVerifiedSocketUserId({
          handshake: { auth: {}, headers: { authorization: `Bearer ${validJwt}` } }
        }),
        'real-user-123'
      )
      assert.equal(
        resolveVerifiedSocketUserId({
          handshake: { auth: {}, headers: { cookie: `other=1; meetly_token=${encodeURIComponent(validJwt)}` } }
        }),
        'real-user-123'
      )
    } finally {
      if (orig !== undefined) process.env.JWT_SECRET = orig
      else delete process.env.JWT_SECRET
    }
  })

  it('3. Rejects unauthenticated sockets and cross-room presence events', () => {
    const unauthSocket = { data: {} }
    assert.equal(
      resolveVerifiedPresenceEvent({ socket: unauthSocket, data: { roomName: 'room-A', identity: 'victim' } }),
      null
    )

    const aliceSocket = {
      data: {
        verifiedMeeting: { roomName: 'room-A', userId: 'alice-uuid', userName: 'Alice Real' }
      }
    }
    // Cross-room attempt rejected
    assert.equal(
      resolveVerifiedPresenceEvent({ socket: aliceSocket, data: { roomName: 'room-B' } }),
      null
    )
    // Malformed payload rejected
    assert.equal(resolveVerifiedPresenceEvent({ socket: aliceSocket, data: null }), null)
  })

  it('4. Prevents Alice from spoofing Bob identity or senderName across reactions, typing, raise-hand, and status', () => {
    const aliceSocket = {
      data: {
        verifiedMeeting: { roomName: 'room-A', userId: 'alice-uuid', userName: 'Alice Real' }
      }
    }
    const spoofedPayload = {
      roomName: 'room-A',
      identity: 'bob-uuid',
      userId: 'bob-uuid',
      senderName: 'Bob Victim',
      name: 'Bob Victim',
      isHost: true,
      role: 'host',
      reaction: '👍',
      raised: true,
      status: 'away',
      isTyping: true
    }

    const ctx = resolveVerifiedPresenceEvent({ socket: aliceSocket, data: spoofedPayload })
    assert.deepEqual(ctx, {
      roomName: 'room-A',
      identity: 'alice-uuid',
      senderName: 'Alice Real'
    })

    // Disconnected socket (verifiedMeeting cleared) cannot emit
    aliceSocket.data.verifiedMeeting = null
    assert.equal(resolveVerifiedPresenceEvent({ socket: aliceSocket, data: spoofedPayload }), null)

    // Reconnected socket (verifiedMeeting restored) works again with verified identity
    aliceSocket.data.verifiedMeeting = { roomName: 'room-A', userId: 'bob-uuid', userName: 'Bob Real' }
    assert.deepEqual(
      resolveVerifiedPresenceEvent({ socket: aliceSocket, data: { roomName: 'room-A', senderName: 'Spoofed' } }),
      { roomName: 'room-A', identity: 'bob-uuid', senderName: 'Bob Real' }
    )
  })

  it('5. Registered Socket.IO handlers ignore spoofed claims, block unauth/cross-room, and emit only to verified room', () => {
    const createHarness = (verifiedMeeting) => {
      const handlers = new Map()
      const socketEmits = []
      const ioEmits = []
      const socket = {
        data: { verifiedMeeting },
        on: (event, fn) => handlers.set(event, fn),
        to: (room) => ({
          emit: (event, payload) => socketEmits.push({ room, event, payload })
        })
      }
      const io = {
        to: (room) => ({
          emit: (event, payload) => ioEmits.push({ room, event, payload })
        })
      }
      registerPresenceEventHandlers({ socket, io })
      return {
        emit: (event, data) => handlers.get(event)?.(data),
        socketEmits,
        ioEmits
      }
    }

    // 5a. Authenticated Alice attempts to spoof Bob across all 4 handlers
    const alice = createHarness({ roomName: 'room-A', userId: 'alice-uuid', userName: 'Alice Real' })
    const spoof = {
      roomName: 'room-A',
      identity: 'bob-uuid',
      userId: 'bob-uuid',
      senderName: 'Bob Victim',
      name: 'Bob Victim',
      isHost: true,
      role: 'host'
    }

    alice.emit('typing', { ...spoof, isTyping: true })
    alice.emit('send_reaction', { ...spoof, reaction: '👏' })
    alice.emit('send_reaction', { ...spoof, reaction: '   ' }) // empty ignored
    alice.emit('toggle_raise_hand', { ...spoof, raised: true })
    alice.emit('toggle_status', { ...spoof, status: 'brb' })

    assert.deepEqual(alice.socketEmits, [
      { room: 'room-A', event: 'typing', payload: { name: 'Alice Real', userId: 'alice-uuid', isTyping: true } }
    ])
    assert.deepEqual(alice.ioEmits, [
      { room: 'room-A', event: 'participant_reaction', payload: { identity: 'alice-uuid', senderName: 'Alice Real', reaction: '👏' } },
      { room: 'room-A', event: 'participant_raise_hand', payload: { identity: 'alice-uuid', senderName: 'Alice Real', raised: true } },
      { room: 'room-A', event: 'participant_status_change', payload: { identity: 'alice-uuid', senderName: 'Alice Real', status: 'brb' } }
    ])

    // 5b. Cross-room attempt emits nothing
    alice.socketEmits.length = 0
    alice.ioEmits.length = 0
    alice.emit('typing', { roomName: 'room-B', isTyping: true })
    alice.emit('send_reaction', { roomName: 'room-B', reaction: '🔥' })
    alice.emit('toggle_raise_hand', { roomName: 'room-B', raised: true })
    alice.emit('toggle_status', { roomName: 'room-B', status: 'away' })
    assert.equal(alice.socketEmits.length, 0)
    assert.equal(alice.ioEmits.length, 0)

    // 5c. Unauthenticated socket emits nothing
    const unauth = createHarness(null)
    unauth.emit('typing', { roomName: 'room-A', isTyping: true })
    unauth.emit('send_reaction', { roomName: 'room-A', reaction: '🔥' })
    unauth.emit('toggle_raise_hand', { roomName: 'room-A', raised: true })
    unauth.emit('toggle_status', { roomName: 'room-A', status: 'away' })
    assert.equal(unauth.socketEmits.length, 0)
    assert.equal(unauth.ioEmits.length, 0)
  })
})
