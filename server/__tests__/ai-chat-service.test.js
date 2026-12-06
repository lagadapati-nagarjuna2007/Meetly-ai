import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_AI_CHAT_MODEL,
  resolveChatCompletionsEndpoint,
  validateProviderConsistency,
  getAIChatResponse
} from '../services/aiChat.service.js'

describe('Meetly AI — AI Chat Service & Base URL Configuration', () => {
  const originalEnv = { ...process.env }
  let originalFetch = global.fetch

  beforeEach(() => {
    process.env = { ...originalEnv }
  })

  afterEach(() => {
    process.env = { ...originalEnv }
    global.fetch = originalFetch
  })

  // --------------------------------------------------------------------------
  // 1. Endpoint Resolution
  // --------------------------------------------------------------------------
  it('1. resolveChatCompletionsEndpoint defaults to Groq completions endpoint when undefined or empty', () => {
    assert.equal(
      resolveChatCompletionsEndpoint(undefined),
      'https://api.groq.com/openai/v1/chat/completions'
    )
    assert.equal(
      resolveChatCompletionsEndpoint(''),
      'https://api.groq.com/openai/v1/chat/completions'
    )
  })

  it('2. resolveChatCompletionsEndpoint appends /chat/completions to base URLs with and without trailing slashes', () => {
    assert.equal(
      resolveChatCompletionsEndpoint('https://api.groq.com/openai/v1'),
      'https://api.groq.com/openai/v1/chat/completions'
    )
    assert.equal(
      resolveChatCompletionsEndpoint('https://api.groq.com/openai/v1/'),
      'https://api.groq.com/openai/v1/chat/completions'
    )
    assert.equal(
      resolveChatCompletionsEndpoint('https://openrouter.ai/api/v1/'),
      'https://openrouter.ai/api/v1/chat/completions'
    )
    assert.equal(
      resolveChatCompletionsEndpoint('https://api.openai.com/v1'),
      'https://api.openai.com/v1/chat/completions'
    )
  })

  it('3. resolveChatCompletionsEndpoint does not duplicate /chat/completions if already included', () => {
    assert.equal(
      resolveChatCompletionsEndpoint('https://api.groq.com/openai/v1/chat/completions'),
      'https://api.groq.com/openai/v1/chat/completions'
    )
    assert.equal(
      resolveChatCompletionsEndpoint('https://custom-gateway.internal/v1/chat/completions/'),
      'https://custom-gateway.internal/v1/chat/completions'
    )
  })

  // --------------------------------------------------------------------------
  // 2. Provider Consistency Checks
  // --------------------------------------------------------------------------
  it('4. validateProviderConsistency verifies Groq officially supports openai/gpt-oss-120b without false warnings', () => {
    const warnings = []
    const originalWarn = console.warn
    console.warn = (msg) => warnings.push(msg)

    try {
      // Test 5 Requirement: Endpoint: https://api.groq.com/openai/v1, Model: openai/gpt-oss-120b, Provider: Groq -> Valid, NO warning
      validateProviderConsistency('https://api.groq.com/openai/v1', 'gsk_valid_groq_key_12345', 'openai/gpt-oss-120b')
      assert.equal(warnings.length, 0, 'Must NOT flag openai/gpt-oss-120b as incompatible with Groq endpoint')

      // Also verify with /chat/completions endpoint
      validateProviderConsistency('https://api.groq.com/openai/v1/chat/completions', 'gsk_valid_groq_key_12345', 'openai/gpt-oss-120b')
      assert.equal(warnings.length, 0, 'Must NOT flag openai/gpt-oss-120b with full completions endpoint')

      // Key mismatch checks still function appropriately
      validateProviderConsistency('https://api.groq.com/openai/v1/chat/completions', 'sk-or-test1234', 'openai/gpt-oss-120b')
      assert.ok(warnings.some(w => w.includes('OpenRouter prefix')), 'Should warn about OpenRouter key with Groq')

      warnings.length = 0
      validateProviderConsistency('https://api.groq.com/openai/v1/chat/completions', 'sk-proj-test1234', 'openai/gpt-oss-120b')
      assert.ok(warnings.some(w => w.includes('OpenAI key')), 'Should warn about OpenAI key with Groq')
    } finally {
      console.warn = originalWarn
    }
  })

  it('5. validateProviderConsistency warns when Groq keys are used with OpenRouter or OpenAI endpoints', () => {
    const warnings = []
    const originalWarn = console.warn
    console.warn = (msg) => warnings.push(msg)

    try {
      validateProviderConsistency('https://openrouter.ai/api/v1/chat/completions', 'gsk_test123', 'openai/gpt-4o-mini')
      assert.ok(warnings.some(w => w.includes('Groq prefix')), 'Should warn about Groq key with OpenRouter')

      warnings.length = 0
      validateProviderConsistency('https://api.openai.com/v1/chat/completions', 'gsk_test123', 'gpt-4o-mini')
      assert.ok(warnings.some(w => w.includes('Groq prefix')), 'Should warn about Groq key with OpenAI')

      warnings.length = 0
      // Consistent OpenRouter config
      validateProviderConsistency('https://openrouter.ai/api/v1/chat/completions', 'sk-or-valid123', 'openai/gpt-4o-mini')
      assert.equal(warnings.length, 0, 'No warning for consistent OpenRouter config')
    } finally {
      console.warn = originalWarn
    }
  })

  // --------------------------------------------------------------------------
  // 3. getAIChatResponse Input Validation & Default Model Fallback
  // --------------------------------------------------------------------------
  it('6. getAIChatResponse defaults to openai/gpt-oss-120b when AI_CHAT_MODEL is omitted', async () => {
    delete process.env.AI_CHAT_MODEL
    process.env.AI_CHAT_API_KEY = 'gsk_mock_api_key'

    assert.equal(DEFAULT_AI_CHAT_MODEL, 'openai/gpt-oss-120b')

    let capturedBody = null
    global.fetch = async (url, opts) => {
      capturedBody = JSON.parse(opts.body)
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: 'Default model answered successfully.' } }]
        })
      }
    }

    const answer = await getAIChatResponse('Speaker 1: Hello.', 'Hi?')
    assert.equal(answer, 'Default model answered successfully.')
    assert.equal(capturedBody.model, 'openai/gpt-oss-120b', 'Must use default model openai/gpt-oss-120b')
  })

  it('7. getAIChatResponse requires AI_CHAT_API_KEY and non-empty transcript', async () => {
    delete process.env.AI_CHAT_API_KEY
    process.env.AI_CHAT_MODEL = 'openai/gpt-oss-120b'

    await assert.rejects(
      getAIChatResponse('Test transcript', 'What happened?'),
      /AI_CHAT_API_KEY is not configured/
    )

    process.env.AI_CHAT_API_KEY = 'test-key'
    await assert.rejects(
      getAIChatResponse('', 'What happened?'),
      /Transcript not available yet/
    )
  })

  // --------------------------------------------------------------------------
  // 4. getAIChatResponse Execution & Request Headers
  // --------------------------------------------------------------------------
  it('8. getAIChatResponse dispatches to configured AI_CHAT_BASE_URL and returns answer', async () => {
    process.env.AI_CHAT_BASE_URL = 'https://custom-ai-provider.internal/v1'
    process.env.AI_CHAT_API_KEY = 'test-secret-key-123'
    process.env.AI_CHAT_MODEL = 'custom-llm-v1'

    let capturedUrl = null
    let capturedHeaders = null
    let capturedBody = null

    global.fetch = async (url, opts) => {
      capturedUrl = url
      capturedHeaders = opts.headers
      capturedBody = JSON.parse(opts.body)
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [
            { message: { content: 'This is the verified answer from transcript.' } }
          ]
        })
      }
    }

    const answer = await getAIChatResponse('Speaker 1: Project status is green.', 'What is the project status?')
    assert.equal(answer, 'This is the verified answer from transcript.')
    assert.equal(capturedUrl, 'https://custom-ai-provider.internal/v1/chat/completions')
    assert.equal(capturedHeaders['Authorization'], 'Bearer test-secret-key-123')
    assert.equal(capturedHeaders['Content-Type'], 'application/json')
    assert.equal(capturedBody.model, 'custom-llm-v1')
    assert.equal(capturedBody.temperature, 0.0)
    assert.ok(capturedBody.messages.some(m => m.content.includes('Speaker 1: Project status is green.')))
  })

  it('9. getAIChatResponse includes OpenRouter referrer headers when OpenRouter is used', async () => {
    process.env.AI_CHAT_BASE_URL = 'https://openrouter.ai/api/v1'
    process.env.AI_CHAT_API_KEY = 'sk-or-valid-key'
    process.env.AI_CHAT_MODEL = 'openai/gpt-4o-mini'

    let capturedHeaders = null

    global.fetch = async (url, opts) => {
      capturedHeaders = opts.headers
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: 'OpenRouter answered successfully.' } }]
        })
      }
    }

    const answer = await getAIChatResponse('Alice: We agreed on Friday.', 'When did we agree?')
    assert.equal(answer, 'OpenRouter answered successfully.')
    assert.equal(capturedHeaders['HTTP-Referer'], 'https://meetly.ai')
    assert.equal(capturedHeaders['X-Title'], 'Meetly AI')
  })

  it('10. getAIChatResponse handles model provider errors cleanly without exposing secrets', async () => {
    process.env.AI_CHAT_API_KEY = 'gsk_super_secret_token_abc'
    process.env.AI_CHAT_MODEL = 'openai/gpt-oss-120b'

    // Test 401
    global.fetch = async () => ({
      ok: false,
      status: 401,
      text: async () => 'Unauthorized'
    })
    await assert.rejects(
      getAIChatResponse('Meeting transcript', 'Question?'),
      /Invalid AI Chat API key configuration/
    )

    // Test 429
    global.fetch = async () => ({
      ok: false,
      status: 429,
      text: async () => 'Rate limited'
    })
    await assert.rejects(
      getAIChatResponse('Meeting transcript', 'Question?'),
      /Rate limit exceeded/
    )

    // Test 400
    global.fetch = async () => ({
      ok: false,
      status: 400,
      text: async () => 'Bad Request'
    })
    await assert.rejects(
      getAIChatResponse('Meeting transcript', 'Question?'),
      /Invalid AI Chat model configuration or request/
    )
  })
})
