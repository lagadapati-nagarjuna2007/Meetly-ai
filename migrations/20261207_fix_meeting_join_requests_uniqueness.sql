-- ============================================================================
-- Migration: 20261207_fix_meeting_join_requests_uniqueness.sql
-- Description: Idempotently replace legacy unique_meeting_join_request
--              UNIQUE (meeting_code, device_fingerprint) with
--              uq_meeting_join_requests_code_user UNIQUE (meeting_code, user_id)
--              without deleting or modifying any rows.
-- ============================================================================

BEGIN;

-- 1. Lock table, validate column/constraint preconditions, and swap uniqueness rule atomically
DO $$
DECLARE
    v_valid_cols_count INTEGER;
    v_dup_count        INTEGER;
    v_old_con_type     "char";
    v_old_con_def      TEXT;
    v_new_con_type     "char";
    v_new_con_def      TEXT;
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM information_schema.tables
        WHERE table_schema = 'public'
          AND table_name = 'meeting_join_requests'
    ) THEN
        RAISE EXCEPTION 'Precondition failed: public.meeting_join_requests does not exist.';
    END IF;

    -- Acquire table lock before duplicate/constraint checks; held until COMMIT
    LOCK TABLE public.meeting_join_requests IN SHARE ROW EXCLUSIVE MODE;

    -- 1a. Explicitly verify BOTH meeting_code and user_id exist and are NOT NULL
    SELECT COUNT(*)
    INTO v_valid_cols_count
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'meeting_join_requests'
      AND column_name IN ('meeting_code', 'user_id')
      AND is_nullable = 'NO';

    IF v_valid_cols_count <> 2 THEN
        RAISE EXCEPTION 'Precondition failed: both meeting_code and user_id must exist on public.meeting_join_requests and be NOT NULL.';
    END IF;

    -- 1b. If uq_meeting_join_requests_code_user already exists, verify its exact definition
    SELECT contype, pg_get_constraintdef(oid)
    INTO v_new_con_type, v_new_con_def
    FROM pg_constraint
    WHERE conrelid = 'public.meeting_join_requests'::regclass
      AND conname = 'uq_meeting_join_requests_code_user';

    IF FOUND AND (v_new_con_type <> 'u' OR v_new_con_def <> 'UNIQUE (meeting_code, user_id)') THEN
        RAISE EXCEPTION 'Precondition failed: existing constraint uq_meeting_join_requests_code_user has unexpected definition (%) instead of UNIQUE (meeting_code, user_id).', v_new_con_def;
    END IF;

    -- 1c. Verify no duplicate (meeting_code, user_id) rows exist (never delete/modify rows)
    SELECT COUNT(*)
    INTO v_dup_count
    FROM (
        SELECT meeting_code, user_id
        FROM public.meeting_join_requests
        GROUP BY meeting_code, user_id
        HAVING COUNT(*) > 1
    ) dups;

    IF v_dup_count > 0 THEN
        RAISE EXCEPTION 'Precondition failed: % duplicate (meeting_code, user_id) group(s) found in public.meeting_join_requests.', v_dup_count;
    END IF;

    -- 1d. If unique_meeting_join_request exists, verify its exact definition before dropping
    SELECT contype, pg_get_constraintdef(oid)
    INTO v_old_con_type, v_old_con_def
    FROM pg_constraint
    WHERE conrelid = 'public.meeting_join_requests'::regclass
      AND conname = 'unique_meeting_join_request';

    IF FOUND THEN
        IF v_old_con_type <> 'u' OR v_old_con_def <> 'UNIQUE (meeting_code, device_fingerprint)' THEN
            RAISE EXCEPTION 'Precondition failed: constraint unique_meeting_join_request has unexpected definition (%) instead of UNIQUE (meeting_code, device_fingerprint).', v_old_con_def;
        END IF;

        -- Dropping the table constraint automatically removes its backing index
        ALTER TABLE public.meeting_join_requests
            DROP CONSTRAINT unique_meeting_join_request;
    END IF;

    -- 1e. Add uq_meeting_join_requests_code_user if not already present
    IF v_new_con_def IS NULL THEN
        ALTER TABLE public.meeting_join_requests
            ADD CONSTRAINT uq_meeting_join_requests_code_user
            UNIQUE (meeting_code, user_id);
    END IF;
END;
$$;

-- 2. Preserve non-unique lookup indexes without modifying unrelated indexes
CREATE INDEX IF NOT EXISTS idx_meeting_join_requests_fingerprint
    ON public.meeting_join_requests (meeting_code, device_fingerprint);

CREATE INDEX IF NOT EXISTS idx_meeting_join_requests_user_lookup
    ON public.meeting_join_requests (meeting_code, user_id);

COMMIT;
