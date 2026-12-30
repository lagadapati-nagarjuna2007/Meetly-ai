-- ============================================================================
-- Migration: 20261230_remove_cloudflare_columns.sql
-- Description: Forward migration completing removal of Cloudflare RealtimeKit
--              after migration to GetStream.io Video SDK.
--
-- IMPORTANT:
-- - Does NOT modify previously applied migrations.
-- - Preserves all meeting history, participants, attendance, transcripts,
--   summaries, waiting-room requests, and device-ban records.
-- - Run against staging/production ONLY after explicit verification.
-- ============================================================================

-- 1. Update finalize_participant_admission_tx RPC to remove obsolete
--    p_cloudflare_participant_id parameter and column write.
--    Preserves the complete advisory-lock & device-ban concurrency protocol.
DROP FUNCTION IF EXISTS public.finalize_participant_admission_tx(UUID, UUID, TEXT);

CREATE OR REPLACE FUNCTION public.finalize_participant_admission_tx(
    p_meeting_id UUID,
    p_user_id UUID
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_clean_code VARCHAR(255);
    v_meeting_status VARCHAR(50);
    v_is_deleted BOOLEAN;
    v_participant_found BOOLEAN := FALSE;
    v_fingerprint VARCHAR(255);
    v_status VARCHAR(50);
    v_locked_found BOOLEAN := FALSE;
    v_locked_fp VARCHAR(255);
    v_locked_status VARCHAR(50);
    v_ban_id UUID;
    v_updated_count INT;
BEGIN
    IF p_meeting_id IS NULL OR p_user_id IS NULL THEN
        RETURN FALSE;
    END IF;

    -- Step 1: Lock meeting row FOR SHARE (coordinates with meeting termination)
    SELECT meeting_code, meeting_status, is_deleted
    INTO v_clean_code, v_meeting_status, v_is_deleted
    FROM public.meetings
    WHERE meeting_id = p_meeting_id
    FOR SHARE;

    IF v_clean_code IS NULL OR v_meeting_status = 'Ended' OR v_is_deleted = true THEN
        RETURN FALSE;
    END IF;

    v_clean_code := upper(trim(v_clean_code));

    -- Step 2: Per-user admission advisory lock
    PERFORM pg_advisory_xact_lock(
        hashtext('meetly-admission-user:' || v_clean_code),
        hashtext(p_user_id::text)
    );

    -- Step 3: Read participant state and fingerprint
    SELECT TRUE, nullif(trim(device_fingerprint), ''), participant_status
    INTO v_participant_found, v_fingerprint, v_status
    FROM public.participants
    WHERE meeting_id = p_meeting_id
      AND user_id = p_user_id;

    IF NOT coalesce(v_participant_found, false) OR v_status IS DISTINCT FROM 'enrolling' THEN
        RETURN FALSE;
    END IF;

    -- Step 4: Device-fingerprint advisory lock
    IF v_fingerprint IS NOT NULL AND length(trim(v_fingerprint)) > 0 THEN
        PERFORM pg_advisory_xact_lock(hashtext(v_clean_code), hashtext(v_fingerprint));
    END IF;

    -- Step 5: Re-read and lock participant record FOR UPDATE
    SELECT TRUE, nullif(trim(device_fingerprint), ''), participant_status
    INTO v_locked_found, v_locked_fp, v_locked_status
    FROM public.participants
    WHERE meeting_id = p_meeting_id
      AND user_id = p_user_id
    FOR UPDATE;

    IF NOT coalesce(v_locked_found, false)
       OR v_locked_status IS DISTINCT FROM 'enrolling'
       OR v_locked_fp IS DISTINCT FROM v_fingerprint THEN
        RETURN FALSE;
    END IF;

    -- Step 6: Final device-ban check
    IF v_fingerprint IS NOT NULL AND length(trim(v_fingerprint)) > 0 THEN
        SELECT id INTO v_ban_id
        FROM public.meeting_device_bans
        WHERE meeting_code = v_clean_code
          AND device_fingerprint = v_fingerprint
        LIMIT 1;

        IF v_ban_id IS NOT NULL THEN
            UPDATE public.participants
            SET participant_status = 'removed',
                left_at = now()
            WHERE meeting_id = p_meeting_id
              AND user_id = p_user_id;
            RETURN FALSE;
        END IF;
    END IF;

    -- Step 7: Finalize participant to 'joined'
    UPDATE public.participants
    SET participant_status = 'joined',
        left_at = NULL
    WHERE meeting_id = p_meeting_id
      AND user_id = p_user_id
      AND participant_status = 'enrolling';

    GET DIAGNOSTICS v_updated_count = ROW_COUNT;
    RETURN v_updated_count > 0;
END;
$$;

-- Restrict RPC execution to service_role only (matches prior security hardening)
REVOKE ALL ON FUNCTION public.finalize_participant_admission_tx(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.finalize_participant_admission_tx(UUID, UUID) TO service_role;

-- 2. Safely drop obsolete Cloudflare RealtimeKit identifier columns
--    IF EXISTS makes this migration idempotent.
ALTER TABLE public.meetings
    DROP COLUMN IF EXISTS cloudflare_meeting_id;

ALTER TABLE public.participants
    DROP COLUMN IF EXISTS cloudflare_participant_id;
