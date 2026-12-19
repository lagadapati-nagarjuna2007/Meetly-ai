import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import jwt from 'jsonwebtoken'
import aiChatRoutes from '../routes/aiChat.routes.js'
import { OFF_TOPIC_REJECTION_MESSAGE } from '../services/aiChat.service.js'
import { supabase } from '../config/supabase.js'

describe('Meetly AI — Meeting-Context AI Assistant Security & Grounding Suite', () => {
  const HOST_ID = '00000000-0000-4000-8000-000000000001'
  const PARTICIPANT_ID = '00000000-0000-4000-8000-000000000002'
  const REMOVED_ID = '00000000-0000-4000-8000-000000000003'
  const STRANGER_ID = '00000000-0000-4000-8000-000000000004'

  const MEETING_ID = '11111111-1111-4111-8111-111111111111'
  const MEETING_CODE = 'AI-CTX1'
  const EMPTY_TRANSCRIPT_MEETING_ID = '22222222-2222-4222-8222-222222222222'
  const EMPTY_TRANSCRIPT_CODE = 'AI-EMPTY'

  let app
  let server
  let baseUrl
  let originalSupabaseFrom
  let originalFetch
  let originalApiKey
  let originalModel
  let fetchCalls

  const createToken = (userId) =>
    jwt.sign({ id: userId, email: `${userId}@meetly.test` }, process.env.JWT_SECRET)

  beforeEach(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-ai-assistant-secret'
    originalApiKey = process.env.AI_CHAT_API_KEY
    originalModel = process.env.AI_CHAT_MODEL
    process.env.AI_CHAT_API_KEY = 'test-groq-key-never-leak'
    process.env.AI_CHAT_MODEL = 'llama-3.3-70b-versatile'

    originalSupabaseFrom = supabase.from
    originalFetch = globalThis.fetch
    fetchCalls = []

    const meetings = [
      {
        meeting_id: MEETING_ID,
        meeting_code: MEETING_CODE,
        meeting_title: 'Sprint Architecture Review',
        meeting_status: 'Active',
        host_id: HOST_ID,
        active_host_id: HOST_ID,
        assigned_host_id: null,
        duration_minutes: 30,
        started_at: '2026-12-10T06:00:00.000Z',
        created_at: '2026-12-10T06:00:00.000Z',
        is_deleted: false,
        host: { full_name: 'Dr. Host' }
      },
      {
        meeting_id: EMPTY_TRANSCRIPT_MEETING_ID,
        meeting_code: EMPTY_TRANSCRIPT_CODE,
        meeting_title: 'Silent Kickoff',
        meeting_status: 'Active',
        host_id: HOST_ID,
        active_host_id: HOST_ID,
        assigned_host_id: null,
        duration_minutes: 15,
        started_at: '2026-12-10T06:30:00.000Z',
        created_at: '2026-12-10T06:30:00.000Z',
        is_deleted: false,
        host: { full_name: 'Dr. Host' }
      }
    ]

    const participants = [
      {
        participant_id: 'p-1',
        meeting_id: MEETING_ID,
        user_id: PARTICIPANT_ID,
        participant_status: 'joined',
        joined_at: '2026-12-10T06:01:00.000Z',
        user: { full_name: 'Alice Dev' }
      },
      {
        participant_id: 'p-removed',
        meeting_id: MEETING_ID,
        user_id: REMOVED_ID,
        participant_status: 'removed',
        joined_at: '2026-12-10T06:01:00.000Z',
        user: { full_name: 'Removed User' }
      }
    ]

    const transcripts = [
      {
        id: 't-1',
        meeting_id: MEETING_ID,
        speaker_name: 'Dr. Host',
        transcript: 'We decided to migrate Socket.IO auth to JWT.',
        english_transcript: 'We decided to migrate Socket.IO auth to JWT.',
        created_at: '2026-12-10T06:02:00.000Z'
      },
      {
        id: 't-2',
        meeting_id: MEETING_ID,
        speaker_name: 'Alice Dev',
        transcript: 'Action item: I will add regression tests today.',
        english_transcript: 'Action item: I will add regression tests today.',
        created_at: '2026-12-10T06:03:00.000Z'
      }
    ]

    supabase.from = (table) => {
      const state = { eqFilters: {}, neqFilters: {}, inFilters: {} }
      const apply = (rows) =>
        rows.filter((row) => {
          for (const [k, v] of Object.entries(state.eqFilters)) {
            if (row[k] !== v) return false
          }
          for (const [k, v] of Object.entries(state.neqFilters)) {
            if (row[k] === v) return false
          }
          for (const [k, arr] of Object.entries(state.inFilters)) {
            if (!arr.includes(row[k])) return false
          }
          return true
        })

      const chain = {
        select() { return chain },
        eq(col, val) { state.eqFilters[col] = val; return chain },
        neq(col, val) { state.neqFilters[col] = val; return chain },
        in(col, arr) { state.inFilters[col] = arr; return chain },
        order() { return chain },
        limit() { return chain },
        async maybeSingle() {
          const source =
            table === 'meetings' ? meetings :
            table === 'participants' ? participants :
            table === 'meeting_transcripts' ? transcripts : []
          const matches = apply(source)
          return { data: matches[0] || null, error: null }
        },
        then(resolve, reject) {
          const source =
            table === 'meetings' ? meetings :
            table === 'participants' ? participants :
            table === 'meeting_transcripts' ? transcripts : []
          return Promise.resolve({ data: apply(source), error: null }).then(resolve, reject)
        }
      }
      return chain
    }

    globalThis.fetch = async (url, options) => {
      const urlStr = String(url)
      if (urlStr.startsWith(baseUrl)) {
        return originalFetch(url, options)
      }
      fetchCalls.push({ url: urlStr, options })
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: 'Dr. Host decided to migrate Socket.IO auth to JWT, and Alice Dev took the action item to add regression tests.'
              }
            }
          ]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }

    app = express()
    app.use(express.json())
    app.use('/api/meetings', aiChatRoutes)

    server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s))
    })
    const { port } = server.address()
    baseUrl = `http://127.0.0.1:${port}`
  })

  afterEach(async () => {
    supabase.from = originalSupabaseFrom
    globalThis.fetch = originalFetch
    if (originalApiKey === undefined) delete process.env.AI_CHAT_API_KEY
    else process.env.AI_CHAT_API_KEY = originalApiKey
    if (originalModel === undefined) delete process.env.AI_CHAT_MODEL
    else process.env.AI_CHAT_MODEL = originalModel
    if (server) {
      await new Promise((resolve) => server.close(resolve))
    }
  })

  it('1. Answers relevant meeting questions grounded in verified transcript, metadata, and participants', async () => {
    const token = createToken(PARTICIPANT_ID)

    // Context endpoint returns active meeting without private fields
    const ctxRes = await originalFetch(`${baseUrl}/api/meetings/ai-assistant/current`, {
      headers: { Authorization: `Bearer ${token}` }
    })
    assert.equal(ctxRes.status, 200)
    const ctxData = await ctxRes.json()
    assert.equal(ctxData.hasMeeting, true)
    assert.equal(ctxData.meeting.meeting_id, MEETING_ID)
    assert.equal(ctxData.meeting.has_transcript, true)

    // Ask grounded question
    const askRes = await originalFetch(`${baseUrl}/api/meetings/ai-assistant/ask`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        question: 'What decisions and action items were discussed in this meeting?',
        meetingId: MEETING_CODE
      })
    })
    assert.equal(askRes.status, 200)
    const askData = await askRes.json()
    assert.equal(askData.success, true)
    assert.match(askData.answer, /Socket\.IO auth/i)
    assert.equal(fetchCalls.length, 1)

    const llmBody = JSON.parse(fetchCalls[0].options.body)
    assert.equal(llmBody.model, 'llama-3.3-70b-versatile')
    assert.match(llmBody.messages[1].content, /Sprint Architecture Review/)
    assert.match(llmBody.messages[1].content, /Alice Dev/)
    assert.match(llmBody.messages[1].content, /migrate Socket\.IO auth to JWT/)
  })

  it('2. Rejects unrelated off-topic questions without calling the AI provider', async () => {
    const token = createToken(PARTICIPANT_ID)
    const res = await originalFetch(`${baseUrl}/api/meetings/ai-assistant/ask`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        question: 'What is the capital of France?',
        meetingId: MEETING_ID
      })
    })

    assert.equal(res.status, 200)
    const data = await res.json()
    assert.equal(data.success, true)
    assert.equal(data.rejected, true)
    assert.equal(data.answer, OFF_TOPIC_REJECTION_MESSAGE)
    assert.equal(fetchCalls.length, 0)
  })

  it('3. Handles missing transcript honestly without inventing events or calling AI provider', async () => {
    const token = createToken(HOST_ID)
    const res = await originalFetch(`${baseUrl}/api/meetings/ai-assistant/ask`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        question: 'Summarize the meeting discussion',
        meetingId: EMPTY_TRANSCRIPT_CODE
      })
    })

    assert.equal(res.status, 200)
    const data = await res.json()
    assert.equal(data.success, true)
    assert.equal(data.transcriptAvailable, false)
    assert.match(data.answer, /no transcript is available/i)
    assert.equal(fetchCalls.length, 0)
  })

  it('4. Blocks unauthenticated users, unrelated users, and removed participants from accessing meeting AI context', async () => {
    const unauthRes = await originalFetch(`${baseUrl}/api/meetings/ai-assistant/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'Summarize the meeting', meetingId: MEETING_ID })
    })
    assert.equal(unauthRes.status, 401)

    const strangerRes = await originalFetch(`${baseUrl}/api/meetings/ai-assistant/ask`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${createToken(STRANGER_ID)}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ question: 'Summarize the meeting', meetingId: MEETING_ID })
    })
    assert.equal(strangerRes.status, 403)
    assert.equal(fetchCalls.length, 0)

    const removedRes = await originalFetch(`${baseUrl}/api/meetings/ai-assistant/ask`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${createToken(REMOVED_ID)}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ question: 'Summarize the meeting', meetingId: MEETING_CODE })
    })
    assert.equal(removedRes.status, 403)
    assert.equal(fetchCalls.length, 0)
  })

  it('5. Handles AI provider failures gracefully without leaking API keys', async () => {
    globalThis.fetch = async (url, options) => {
      const urlStr = String(url)
      if (urlStr.startsWith(baseUrl)) {
        return originalFetch(url, options)
      }
      return new Response(JSON.stringify({ error: 'Rate limit' }), { status: 429 })
    }

    const token = createToken(PARTICIPANT_ID)
    const res = await originalFetch(`${baseUrl}/api/meetings/ai-assistant/ask`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        question: 'What did Dr. Host say in the meeting?',
        meetingId: MEETING_ID
      })
    })

    assert.equal(res.status, 500)
    const data = await res.json()
    assert.equal(data.success, false)
    assert.match(data.message, /rate limit/i)
    assert.equal(JSON.stringify(data).includes('test-groq-key-never-leak'), false)
  })
})
