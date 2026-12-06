import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import crypto from 'node:crypto'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const migrationPath = path.resolve(__dirname, '../../migrations/20261206_transcript_idempotency_and_ordering.sql')

const loadPgDriver = async () => {
  try {
    const mod = await import('pg')
    return mod.default || mod
  } catch {
    return null
  }
}

describe('Phase 1 — PostgreSQL Lease Expiry & Row-Lock Integration Tests', () => {
  it('1. SQL migration uses clock_timestamp() for all lease calculations and post-lock expiry checks', () => {
    const sql = fs.readFileSync(migrationPath, 'utf8')

    // claim_transcript_chunk_tx: initial lease & reclamation must use clock_timestamp(), never EXCLUDED.lease_expires_at
    assert.ok(sql.includes('v_lease_until TIMESTAMPTZ := clock_timestamp() + make_interval(secs => v_lease_seconds);'))
    assert.ok(sql.includes('lease_expires_at = clock_timestamp() + make_interval(secs => v_lease_seconds)'))
    assert.ok(sql.includes('AND public.meeting_transcript_claims.lease_expires_at < clock_timestamp()'))
    assert.ok(!sql.includes('EXCLUDED.lease_expires_at'), 'Must not reuse EXCLUDED.lease_expires_at on reclamation')

    // persist_transcript_chunk_tx: row lock FOR UPDATE followed by clock_timestamp() check
    assert.ok(sql.includes('v_lease_expires_at <= clock_timestamp()'))

    // complete_transcript_chunk_claim_tx: clock_timestamp() check on UPDATE
    assert.ok(sql.includes('AND lease_expires_at > clock_timestamp()'))
  })

  it('2. Row-lock wait past lease expiry rejects expired worker in persist_transcript_chunk_tx', async (t) => {
    const dbUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL
    const pg = await loadPgDriver()

    if (!dbUrl || !pg) {
      t.skip('Skipping live PostgreSQL test: requires TEST_DATABASE_URL (or DATABASE_URL) and pg package.')
      return
    }

    const { Client } = pg
    const clientA = new Client({ connectionString: dbUrl })
    const clientB = new Client({ connectionString: dbUrl })
    await clientA.connect()
    await clientB.connect()

    const meetingId = crypto.randomUUID()
    const userId = crypto.randomUUID()
    const chunkId = crypto.randomUUID()

    try {
      // Seed temporary meeting row if meetings table enforces FK
      await clientA.query(
        `INSERT INTO public.meetings (meeting_id, meeting_code, room_name, meeting_title, host_id, meeting_status, is_deleted)
         VALUES ($1, $2, $3, 'Lease Test', $4, 'Active', false)
         ON CONFLICT (meeting_id) DO NOTHING`,
        [meetingId, `T${meetingId.slice(0, 7).toUpperCase()}`, meetingId, userId]
      )

      // Acquire short lease (15s minimum enforced by GREATEST(15, ...); force 1s expiry via direct update for fast test)
      const claimRes = await clientA.query(
        `SELECT * FROM public.claim_transcript_chunk_tx($1, $2, $3, 15)`,
        [meetingId, userId, chunkId]
      )
      assert.equal(claimRes.rows[0].claimed, true)
      const claimToken = claimRes.rows[0].claim_token

      // Set lease_expires_at to 1.2s from now so test completes quickly
      await clientA.query(
        `UPDATE public.meeting_transcript_claims
         SET lease_expires_at = clock_timestamp() + interval '1200 milliseconds'
         WHERE meeting_id = $1 AND client_chunk_id = $2`,
        [meetingId, chunkId]
      )

      // Client A holds row lock
      await clientA.query('BEGIN')
      await clientA.query(
        `SELECT * FROM public.meeting_transcript_claims WHERE meeting_id = $1 AND client_chunk_id = $2 FOR UPDATE`,
        [meetingId, chunkId]
      )

      // Client B starts transaction BEFORE lease expires and blocks on FOR UPDATE inside persist_transcript_chunk_tx
      await clientB.query('BEGIN')
      const persistPromise = clientB.query(
        `SELECT * FROM public.persist_transcript_chunk_tx($1, $2, $3, 'Host', 'Hello', 'Hello', 'english', clock_timestamp())`,
        [meetingId, chunkId, claimToken]
      )

      // Wait 1.6s so lease expires while Client B is waiting on row lock
      await new Promise((r) => setTimeout(r, 1600))
      await clientA.query('COMMIT')

      const persistRes = await persistPromise
      await clientB.query('COMMIT')

      assert.equal(persistRes.rows[0].persisted, false, 'Expired claim must be rejected after lock wait')
      assert.equal(persistRes.rows[0].reason, 'stale_or_invalid_claim')

      const countRes = await clientA.query(
        `SELECT count(*)::int AS cnt FROM public.meeting_transcripts WHERE meeting_id = $1 AND client_chunk_id = $2`,
        [meetingId, chunkId]
      )
      assert.equal(countRes.rows[0].cnt, 0, 'No transcript row may be inserted for expired claim')
    } finally {
      await clientA.query(`DELETE FROM public.meetings WHERE meeting_id = $1`, [meetingId]).catch(() => {})
      await clientA.end().catch(() => {})
      await clientB.end().catch(() => {})
    }
  })

  it('3. Reclaimed lease receives a fresh expiry based on reclamation clock_timestamp()', async (t) => {
    const dbUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL
    const pg = await loadPgDriver()

    if (!dbUrl || !pg) {
      t.skip('Skipping live PostgreSQL test: requires TEST_DATABASE_URL (or DATABASE_URL) and pg package.')
      return
    }

    const { Client } = pg
    const clientA = new Client({ connectionString: dbUrl })
    const clientB = new Client({ connectionString: dbUrl })
    await clientA.connect()
    await clientB.connect()

    const meetingId = crypto.randomUUID()
    const userId = crypto.randomUUID()
    const chunkId = crypto.randomUUID()

    try {
      await clientA.query(
        `INSERT INTO public.meetings (meeting_id, meeting_code, room_name, meeting_title, host_id, meeting_status, is_deleted)
         VALUES ($1, $2, $3, 'Reclaim Test', $4, 'Active', false)
         ON CONFLICT (meeting_id) DO NOTHING`,
        [meetingId, `R${meetingId.slice(0, 7).toUpperCase()}`, meetingId, userId]
      )

      await clientA.query(`SELECT * FROM public.claim_transcript_chunk_tx($1, $2, $3, 15)`, [meetingId, userId, chunkId])
      await clientA.query(
        `UPDATE public.meeting_transcript_claims
         SET lease_expires_at = clock_timestamp() - interval '1 second'
         WHERE meeting_id = $1 AND client_chunk_id = $2`,
        [meetingId, chunkId]
      )

      // Client A holds row lock for 1.5s while Client B attempts reclamation
      await clientA.query('BEGIN')
      await clientA.query(
        `SELECT * FROM public.meeting_transcript_claims WHERE meeting_id = $1 AND client_chunk_id = $2 FOR UPDATE`,
        [meetingId, chunkId]
      )

      await clientB.query('BEGIN')
      const reclaimPromise = clientB.query(
        `SELECT * FROM public.claim_transcript_chunk_tx($1, $2, $3, 20)`,
        [meetingId, userId, chunkId]
      )

      await new Promise((r) => setTimeout(r, 1500))
      const lockReleasedAtMs = Date.now()
      await clientA.query('COMMIT')

      const reclaimRes = await reclaimPromise
      await clientB.query('COMMIT')

      assert.equal(reclaimRes.rows[0].claimed, true)

      const rowRes = await clientB.query(
        `SELECT EXTRACT(EPOCH FROM lease_expires_at) * 1000 AS exp_ms
         FROM public.meeting_transcript_claims
         WHERE meeting_id = $1 AND client_chunk_id = $2`,
        [meetingId, chunkId]
      )
      const expMs = Number(rowRes.rows[0].exp_ms)
      assert.ok(expMs >= lockReleasedAtMs + 18000, 'Reclaimed lease_expires_at must be computed at reclamation time, not pre-wait')
    } finally {
      await clientA.query(`DELETE FROM public.meetings WHERE meeting_id = $1`, [meetingId]).catch(() => {})
      await clientA.end().catch(() => {})
      await clientB.end().catch(() => {})
    }
  })
})
