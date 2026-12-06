-- ============================================================================
-- Migration: 20261206_transcript_idempotency_and_ordering.sql
-- Description: Hardened Lease-Based Transcript Idempotency & Atomic Persistence
--
-- Rollback SQL (safe to run if reverting Phase 1):
--   REVOKE ALL ON FUNCTION public.cleanup_completed_transcript_claims(INTERVAL) FROM service_role;
--   REVOKE ALL ON FUNCTION public.complete_transcript_chunk_claim_tx(UUID, UUID, UUID) FROM service_role;
--   REVOKE ALL ON FUNCTION public.release_transcript_chunk_claim_tx(UUID, UUID, UUID) FROM service_role;
--   REVOKE ALL ON FUNCTION public.persist_transcript_chunk_tx(UUID, UUID, UUID, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ) FROM service_role;
--   REVOKE ALL ON FUNCTION public.claim_transcript_chunk_tx(UUID, UUID, UUID, INTEGER) FROM service_role;
--   DROP FUNCTION IF EXISTS public.cleanup_completed_transcript_claims(INTERVAL);
--   DROP FUNCTION IF EXISTS public.complete_transcript_chunk_claim_tx(UUID, UUID, UUID);
--   DROP FUNCTION IF EXISTS public.release_transcript_chunk_claim_tx(UUID, UUID, UUID);
--   DROP FUNCTION IF EXISTS public.persist_transcript_chunk_tx(UUID, UUID, UUID, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ);
--   DROP FUNCTION IF EXISTS public.claim_transcript_chunk_tx(UUID, UUID, UUID, INTEGER);
--   DROP TABLE IF EXISTS public.meeting_transcript_claims;
--   DROP INDEX IF EXISTS public.uq_meeting_transcripts_chunk_id;
--   DROP INDEX IF EXISTS public.idx_meeting_transcripts_ordering;
--   ALTER TABLE public.meeting_transcripts DROP COLUMN IF EXISTS client_chunk_id;
--   ALTER TABLE public.meeting_transcripts DROP COLUMN IF EXISTS chunk_started_at;
-- ============================================================================

-- 1. Add chunk_started_at and client_chunk_id to public.meeting_transcripts (preserves existing rows)
ALTER TABLE public.meeting_transcripts
    ADD COLUMN IF NOT EXISTS chunk_started_at TIMESTAMPTZ NULL;

ALTER TABLE public.meeting_transcripts
    ADD COLUMN IF NOT EXISTS client_chunk_id UUID NULL;

-- 2. Partial unique index for idempotent storage (allows unlimited NULLs for legacy/unkeyed requests)
CREATE UNIQUE INDEX IF NOT EXISTS uq_meeting_transcripts_chunk_id
    ON public.meeting_transcripts (meeting_id, client_chunk_id)
    WHERE client_chunk_id IS NOT NULL;

-- 3. Ordering index for chronological retrieval
CREATE INDEX IF NOT EXISTS idx_meeting_transcripts_ordering
    ON public.meeting_transcripts (meeting_id, COALESCE(chunk_started_at, created_at), created_at);

-- 4. Atomic lease-based claim table
CREATE TABLE IF NOT EXISTS public.meeting_transcript_claims (
    meeting_id UUID NOT NULL REFERENCES public.meetings(meeting_id) ON DELETE CASCADE,
    user_id UUID NOT NULL,
    client_chunk_id UUID NOT NULL,
    claim_token UUID NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'in_flight' CHECK (status IN ('in_flight', 'completed')),
    lease_expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (meeting_id, client_chunk_id)
);

CREATE INDEX IF NOT EXISTS idx_meeting_transcript_claims_cleanup
    ON public.meeting_transcript_claims (status, updated_at);

ALTER TABLE public.meeting_transcript_claims ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.meeting_transcript_claims FROM PUBLIC;
REVOKE ALL ON TABLE public.meeting_transcript_claims FROM anon;
REVOKE ALL ON TABLE public.meeting_transcript_claims FROM authenticated;
GRANT ALL ON TABLE public.meeting_transcript_claims TO service_role;

-- 5. Atomic RPC to acquire or atomically reclaim an expired lease before calling Groq Whisper
CREATE OR REPLACE FUNCTION public.claim_transcript_chunk_tx(
    p_meeting_id UUID,
    p_user_id UUID,
    p_client_chunk_id UUID,
    p_lease_seconds INTEGER DEFAULT 90
)
RETURNS TABLE(claimed BOOLEAN, claim_token UUID, reason TEXT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_new_token UUID := gen_random_uuid();
    v_lease_seconds INTEGER := GREATEST(15, COALESCE(p_lease_seconds, 90));
    v_lease_until TIMESTAMPTZ := clock_timestamp() + make_interval(secs => v_lease_seconds);
    v_won_token UUID := NULL;
    v_existing_status VARCHAR(20) := NULL;
BEGIN
    IF p_meeting_id IS NULL OR p_user_id IS NULL OR p_client_chunk_id IS NULL THEN
        RETURN QUERY SELECT FALSE, NULL::UUID, 'invalid_parameters'::TEXT;
        RETURN;
    END IF;

    -- Self-heal & short-circuit if transcript row was already persisted
    IF EXISTS (
        SELECT 1
        FROM public.meeting_transcripts
        WHERE meeting_id = p_meeting_id
          AND client_chunk_id = p_client_chunk_id
    ) THEN
        UPDATE public.meeting_transcript_claims
        SET status = 'completed',
            updated_at = now()
        WHERE meeting_id = p_meeting_id
          AND client_chunk_id = p_client_chunk_id
          AND status <> 'completed';

        RETURN QUERY SELECT FALSE, NULL::UUID, 'already_stored'::TEXT;
        RETURN;
    END IF;

    -- Single atomic statement: insert new claim OR atomically reclaim ONLY if in_flight AND lease expired
    INSERT INTO public.meeting_transcript_claims (
        meeting_id,
        user_id,
        client_chunk_id,
        claim_token,
        status,
        lease_expires_at,
        created_at,
        updated_at
    )
    VALUES (
        p_meeting_id,
        p_user_id,
        p_client_chunk_id,
        v_new_token,
        'in_flight',
        v_lease_until,
        now(),
        now()
    )
    ON CONFLICT (meeting_id, client_chunk_id) DO UPDATE
        SET user_id = EXCLUDED.user_id,
            claim_token = EXCLUDED.claim_token,
            lease_expires_at = clock_timestamp() + make_interval(secs => v_lease_seconds),
            updated_at = clock_timestamp()
        WHERE public.meeting_transcript_claims.status = 'in_flight'
          AND public.meeting_transcript_claims.lease_expires_at < clock_timestamp()
    RETURNING public.meeting_transcript_claims.claim_token INTO v_won_token;

    IF v_won_token IS NOT NULL THEN
        RETURN QUERY SELECT TRUE, v_won_token, 'claimed'::TEXT;
        RETURN;
    END IF;

    SELECT c.status
    INTO v_existing_status
    FROM public.meeting_transcript_claims c
    WHERE c.meeting_id = p_meeting_id
      AND c.client_chunk_id = p_client_chunk_id;

    RETURN QUERY SELECT FALSE, NULL::UUID, COALESCE(v_existing_status, 'in_flight')::TEXT;
END;
$$;

-- 6. Atomic transcript persistence + claim completion
--    Verifies matching claim_token, status = 'in_flight', AND unexpired lease (lease_expires_at > now())
CREATE OR REPLACE FUNCTION public.persist_transcript_chunk_tx(
    p_meeting_id UUID,
    p_client_chunk_id UUID,
    p_claim_token UUID,
    p_speaker_name TEXT,
    p_transcript TEXT,
    p_english_transcript TEXT,
    p_language TEXT,
    p_chunk_started_at TIMESTAMPTZ
)
RETURNS TABLE(persisted BOOLEAN, reason TEXT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_status VARCHAR(20);
    v_token UUID;
    v_lease_expires_at TIMESTAMPTZ;
BEGIN
    IF p_meeting_id IS NULL OR p_client_chunk_id IS NULL OR p_claim_token IS NULL THEN
        RETURN QUERY SELECT FALSE, 'invalid_parameters'::TEXT;
        RETURN;
    END IF;

    SELECT c.status, c.claim_token, c.lease_expires_at
    INTO v_status, v_token, v_lease_expires_at
    FROM public.meeting_transcript_claims c
    WHERE c.meeting_id = p_meeting_id
      AND c.client_chunk_id = p_client_chunk_id
    FOR UPDATE;

    IF NOT FOUND
       OR v_token <> p_claim_token
       OR v_status <> 'in_flight'
       OR v_lease_expires_at <= clock_timestamp() THEN
        RETURN QUERY SELECT FALSE, 'stale_or_invalid_claim'::TEXT;
        RETURN;
    END IF;

    INSERT INTO public.meeting_transcripts (
        meeting_id,
        speaker_name,
        transcript,
        english_transcript,
        language,
        chunk_started_at,
        client_chunk_id
    )
    VALUES (
        p_meeting_id,
        p_speaker_name,
        p_transcript,
        p_english_transcript,
        p_language,
        p_chunk_started_at,
        p_client_chunk_id
    )
    ON CONFLICT (meeting_id, client_chunk_id) WHERE client_chunk_id IS NOT NULL DO NOTHING;

    UPDATE public.meeting_transcript_claims
    SET status = 'completed',
        updated_at = clock_timestamp()
    WHERE meeting_id = p_meeting_id
      AND client_chunk_id = p_client_chunk_id
      AND claim_token = p_claim_token;

    RETURN QUERY SELECT TRUE, 'persisted'::TEXT;
END;
$$;

-- 7. Release an in-flight claim ONLY if caller presents the matching claim_token
CREATE OR REPLACE FUNCTION public.release_transcript_chunk_claim_tx(
    p_meeting_id UUID,
    p_client_chunk_id UUID,
    p_claim_token UUID
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF p_meeting_id IS NULL OR p_client_chunk_id IS NULL OR p_claim_token IS NULL THEN
        RETURN FALSE;
    END IF;

    DELETE FROM public.meeting_transcript_claims
    WHERE meeting_id = p_meeting_id
      AND client_chunk_id = p_client_chunk_id
      AND claim_token = p_claim_token
      AND status = 'in_flight';

    RETURN FOUND;
END;
$$;

-- 8. Complete a claim (used for silent/hallucination chunks where no transcript row is inserted)
--    Verifies matching claim_token, status = 'in_flight', AND unexpired lease (lease_expires_at > now())
CREATE OR REPLACE FUNCTION public.complete_transcript_chunk_claim_tx(
    p_meeting_id UUID,
    p_client_chunk_id UUID,
    p_claim_token UUID
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF p_meeting_id IS NULL OR p_client_chunk_id IS NULL OR p_claim_token IS NULL THEN
        RETURN FALSE;
    END IF;

    UPDATE public.meeting_transcript_claims
    SET status = 'completed',
        updated_at = clock_timestamp()
    WHERE meeting_id = p_meeting_id
      AND client_chunk_id = p_client_chunk_id
      AND claim_token = p_claim_token
      AND status = 'in_flight'
      AND lease_expires_at > clock_timestamp();

    RETURN FOUND;
END;
$$;

-- 9. Safe cleanup: ONLY deletes completed claims whose transcript row is already safely persisted
CREATE OR REPLACE FUNCTION public.cleanup_completed_transcript_claims(
    p_older_than INTERVAL DEFAULT interval '24 hours'
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_deleted_count INTEGER := 0;
BEGIN
    DELETE FROM public.meeting_transcript_claims c
    WHERE c.status = 'completed'
      AND c.updated_at < (now() - COALESCE(p_older_than, interval '24 hours'))
      AND EXISTS (
          SELECT 1
          FROM public.meeting_transcripts t
          WHERE t.meeting_id = c.meeting_id
            AND t.client_chunk_id = c.client_chunk_id
      );

    GET DIAGNOSTICS v_deleted_count = ROW_COUNT;
    RETURN v_deleted_count;
END;
$$;

-- 10. Strictly restrict SECURITY DEFINER RPC execution to service_role only
REVOKE ALL ON FUNCTION public.claim_transcript_chunk_tx(UUID, UUID, UUID, INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.persist_transcript_chunk_tx(UUID, UUID, UUID, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.release_transcript_chunk_claim_tx(UUID, UUID, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.complete_transcript_chunk_claim_tx(UUID, UUID, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.cleanup_completed_transcript_claims(INTERVAL) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.claim_transcript_chunk_tx(UUID, UUID, UUID, INTEGER) TO service_role;
GRANT EXECUTE ON FUNCTION public.persist_transcript_chunk_tx(UUID, UUID, UUID, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ) TO service_role;
GRANT EXECUTE ON FUNCTION public.release_transcript_chunk_claim_tx(UUID, UUID, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.complete_transcript_chunk_claim_tx(UUID, UUID, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.cleanup_completed_transcript_claims(INTERVAL) TO service_role;
