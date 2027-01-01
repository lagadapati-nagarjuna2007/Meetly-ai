-- ============================================================================
-- Meetly AI — Persistent Mute All Security State Migration
-- Migration: 20270101_persist_mute_all_state.sql
-- Description: Persists meeting-wide Mute All / microphone-lock state and
--              monotonic reconciliation version tracking on public.meetings so
--              the state survives backend restarts, converges safely across
--              multiple backend instances, and is cleared when meetings end.
--
-- Notes:
--   - Forward-only, additive migration. Does not drop or rename columns.
--   - Existing meeting rows receive mute_all_enabled = false, NULL locked_by,
--     NULL updated_at, mute_all_version = 0, and mute_all_synced_version = 0.
--   - Apply manually in staging/production Supabase SQL editor or migration CLI.
-- ============================================================================

ALTER TABLE public.meetings
  ADD COLUMN IF NOT EXISTS mute_all_enabled BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS mute_all_locked_by UUID NULL REFERENCES public.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS mute_all_updated_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS mute_all_version BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS mute_all_synced_version BIGINT NOT NULL DEFAULT 0;

-- Partial index for fast startup/background reconciliation of active locked or unsynced meetings
CREATE INDEX IF NOT EXISTS idx_meetings_mute_all_active
  ON public.meetings (meeting_id)
  WHERE (
    mute_all_enabled = true
    OR mute_all_version > 0
    OR mute_all_synced_version < mute_all_version
  )
  AND meeting_status <> 'Ended';
