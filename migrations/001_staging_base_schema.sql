-- ============================================================================
-- Meetly AI — Reconstructed Staging Base Schema (Pre-20261011)
--
-- Purpose:
--   Creates ONLY the 8 original base tables in public before running the 10
--   incremental migrations in migrations/ on a fresh staging Supabase project.
--
-- Excludes all columns, tables, indexes, and RPCs introduced by migrations
-- 20261011 through 20261206.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- 1. public.users
--    Stores registered Meetly AI user accounts (email/password and Google OAuth).
CREATE TABLE IF NOT EXISTS public.users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    full_name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 2. public.otp_verifications
--    Stores temporary hashed OTP codes for signup verification and password resets.
CREATE TABLE IF NOT EXISTS public.otp_verifications (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email TEXT NOT NULL,
    full_name TEXT NOT NULL,
    password_hash TEXT NOT NULL DEFAULT '',
    otp_hash TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    verification_attempts INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_otp_verifications_email
    ON public.otp_verifications (email);

-- 3. public.meetings
--    Stores meeting rooms, host ownership/continuity IDs, status, and AI feature flags.
CREATE TABLE IF NOT EXISTS public.meetings (
    meeting_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    meeting_code VARCHAR(50) NOT NULL UNIQUE,
    room_name TEXT NOT NULL UNIQUE,
    meeting_title TEXT NOT NULL,
    host_id UUID NOT NULL REFERENCES public.users(id),
    assigned_host_id UUID NULL REFERENCES public.users(id),
    active_host_id UUID NULL REFERENCES public.users(id),
    meeting_status VARCHAR(50) NOT NULL DEFAULT 'Waiting',
    is_deleted BOOLEAN NOT NULL DEFAULT false,
    meeting_password_hash TEXT NULL,
    meeting_type VARCHAR(20) NOT NULL DEFAULT 'public',
    enable_ai_analyzer BOOLEAN NOT NULL DEFAULT false,
    enable_ai_attendance BOOLEAN NOT NULL DEFAULT false,
    auto_admit BOOLEAN NOT NULL DEFAULT true,
    started_at TIMESTAMPTZ NULL,
    ended_at TIMESTAMPTZ NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 4. public.participants
--    Tracks admitted/removed/left participants per meeting and their device fingerprints.
CREATE TABLE IF NOT EXISTS public.participants (
    participant_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    meeting_id UUID NOT NULL REFERENCES public.meetings(meeting_id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    role VARCHAR(50) NOT NULL DEFAULT 'participant',
    participant_status VARCHAR(50) NOT NULL DEFAULT 'joined',
    device_fingerprint VARCHAR(255) NULL,
    joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    left_at TIMESTAMPTZ NULL,
    CONSTRAINT uq_participants_meeting_user UNIQUE (meeting_id, user_id)
);

-- 5. public.meeting_join_requests
--    Stores pending waiting-room admission requests keyed by meeting_code and user_id.
CREATE TABLE IF NOT EXISTS public.meeting_join_requests (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    meeting_code VARCHAR(255) NOT NULL,
    user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    device_fingerprint VARCHAR(255) NULL,
    status VARCHAR(50) NOT NULL DEFAULT 'pending',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_meeting_join_requests_code_user UNIQUE (meeting_code, user_id)
);

-- 6. public.meeting_transcripts
--    Stores per-chunk speech transcripts and optional English translations for meetings.
CREATE TABLE IF NOT EXISTS public.meeting_transcripts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    meeting_id UUID NOT NULL REFERENCES public.meetings(meeting_id) ON DELETE CASCADE,
    speaker_name TEXT NULL,
    transcript TEXT NULL,
    english_transcript TEXT NULL,
    language TEXT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 7. public.meeting_ai_summaries
--    Stores generated JSON/text AI summaries (one summary record per meeting).
CREATE TABLE IF NOT EXISTS public.meeting_ai_summaries (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    meeting_id UUID NOT NULL UNIQUE REFERENCES public.meetings(meeting_id) ON DELETE CASCADE,
    summary TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 8. public.meeting_attendance
--    Stores per-participant presence duration, attendance percentage, and status.
CREATE TABLE IF NOT EXISTS public.meeting_attendance (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    meeting_id UUID NOT NULL REFERENCES public.meetings(meeting_id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    meeting_duration_seconds INTEGER NOT NULL DEFAULT 0,
    presence_seconds INTEGER NOT NULL DEFAULT 0,
    attendance_percentage NUMERIC(5, 2) NOT NULL DEFAULT 0,
    status VARCHAR(50) NOT NULL DEFAULT 'Absent',
    camera_permission BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_meeting_attendance_meeting_user UNIQUE (meeting_id, user_id)
);
