import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import express from 'express'
import jwt from 'jsonwebtoken'
import {
  MAX_TRANSCRIPT_FILE_SIZE_BYTES,
  handleTranscriptUpload
} from '../routes/meetings.js'
import { authenticateToken } from '../middleware/auth.js'

const TEST_JWT_SECRET = 'test-transcript-upload-jwt-secret'

const startTestServer = async () => {
  const app = express()
  app.use(express.json())
  app.post('/api/meetings/transcript', authenticateToken, handleTranscriptUpload, (req, res) => {
    if (!req.file) {
      return res.status(400).json({ message: 'No audio file uploaded.' })
    }
    return res.status(200).json({
      ok: true,
      filename: req.file.originalname,
      mimetype: req.file.mimetype,
      size: req.file.size
    })
  })

  const server = http.createServer(app)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return { server, baseUrl: `http://127.0.0.1:${port}` }
}

const stopTestServer = (server) => new Promise((resolve) => server.close(resolve))

const makeFormData = ({ filename, mimetype, sizeBytes, fieldName = 'file' }) => {
  const fd = new FormData()
  fd.append('meetingId', '11111111-1111-4111-8111-111111111111')
  fd.append('speakerName', 'Alice')
  if (sizeBytes !== null) {
    const blob = new Blob([new Uint8Array(sizeBytes)], { type: mimetype })
    fd.append(fieldName, blob, filename)
  }
  return fd
}

describe('Meetly AI — Transcript Upload Limits & Format Validation', () => {
  let origJwtSecret

  beforeEach(() => {
    origJwtSecret = process.env.JWT_SECRET
    process.env.JWT_SECRET = TEST_JWT_SECRET
  })

  afterEach(() => {
    if (origJwtSecret === undefined) delete process.env.JWT_SECRET
    else process.env.JWT_SECRET = origJwtSecret
  })

  it('1. Allows valid audio/webm transcript chunk within 10 MB limit', async () => {
    const { server, baseUrl } = await startTestServer()
    const token = jwt.sign({ id: 'user-1' }, TEST_JWT_SECRET, { expiresIn: '5m' })
    try {
      const fd = makeFormData({ filename: 'audio.webm', mimetype: 'audio/webm', sizeBytes: 2048 })
      const res = await fetch(`${baseUrl}/api/meetings/transcript`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: fd
      })
      assert.equal(res.status, 200)
      const json = await res.json()
      assert.equal(json.ok, true)
      assert.equal(json.size, 2048)
    } finally {
      await stopTestServer(server)
    }
  })

  it('2. Rejects oversized upload (> 10 MB) with HTTP 413 FILE_TOO_LARGE', async () => {
    const { server, baseUrl } = await startTestServer()
    const token = jwt.sign({ id: 'user-1' }, TEST_JWT_SECRET, { expiresIn: '5m' })
    try {
      const fd = makeFormData({
        filename: 'too-big.webm',
        mimetype: 'audio/webm',
        sizeBytes: MAX_TRANSCRIPT_FILE_SIZE_BYTES + 1024
      })
      const res = await fetch(`${baseUrl}/api/meetings/transcript`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: fd
      })
      assert.equal(res.status, 413)
      const json = await res.json()
      assert.equal(json.code, 'FILE_TOO_LARGE')
    } finally {
      await stopTestServer(server)
    }
  })

  it('3. Rejects unsupported MIME type and mismatched extension with HTTP 415', async () => {
    const { server, baseUrl } = await startTestServer()
    const token = jwt.sign({ id: 'user-1' }, TEST_JWT_SECRET, { expiresIn: '5m' })
    try {
      const badMime = await fetch(`${baseUrl}/api/meetings/transcript`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: makeFormData({ filename: 'malware.exe', mimetype: 'application/octet-stream', sizeBytes: 128 })
      })
      assert.equal(badMime.status, 415)
      const badMimeJson = await badMime.json()
      assert.equal(badMimeJson.code, 'UNSUPPORTED_AUDIO_TYPE')

      const badExt = await fetch(`${baseUrl}/api/meetings/transcript`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: makeFormData({ filename: 'script.sh', mimetype: 'audio/webm', sizeBytes: 128 })
      })
      assert.equal(badExt.status, 415)
    } finally {
      await stopTestServer(server)
    }
  })

  it('4. Rejects unauthenticated requests with 401 before buffering upload', async () => {
    const { server, baseUrl } = await startTestServer()
    try {
      const res = await fetch(`${baseUrl}/api/meetings/transcript`, {
        method: 'POST',
        body: makeFormData({ filename: 'audio.webm', mimetype: 'audio/webm', sizeBytes: 2048 })
      })
      assert.equal(res.status, 401)
    } finally {
      await stopTestServer(server)
    }
  })

  it('5. Handles missing file and unexpected field name cleanly with 400 (no 500)', async () => {
    const { server, baseUrl } = await startTestServer()
    const token = jwt.sign({ id: 'user-1' }, TEST_JWT_SECRET, { expiresIn: '5m' })
    try {
      const missingRes = await fetch(`${baseUrl}/api/meetings/transcript`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: makeFormData({ filename: 'audio.webm', mimetype: 'audio/webm', sizeBytes: null })
      })
      assert.equal(missingRes.status, 400)

      const unexpectedField = await fetch(`${baseUrl}/api/meetings/transcript`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: makeFormData({ filename: 'audio.webm', mimetype: 'audio/webm', sizeBytes: 512, fieldName: 'wrongField' })
      })
      assert.equal(unexpectedField.status, 400)
    } finally {
      await stopTestServer(server)
    }
  })
})
