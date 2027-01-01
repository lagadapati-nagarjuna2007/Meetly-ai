import React from 'react'
import { Monitor, Check, X, ShieldOff, Clock, Send } from 'lucide-react'
import { STREAM_PERMISSIONS } from './streamPermissionUtils'

/**
 * Screen-sharing host approval UI for Stream Video.
 *
 * Camera and microphone controls are independent for all participants (no approval required).
 * This component handles ONLY:
 * - Host view: Pending screen-share requests (Approve / Reject) and approved sharers (Revoke).
 * - Attendee view: Status badge/cancel for active screen-share requests.
 * - Confirmation modal: Shown when a non-host clicks "Share Screen" before sending a request.
 */
export function StreamPermissionControls({
  canModerate = false,
  hideHostPanel = false,
  screenShareStatus = 'none',
  showScreenShareConfirm = false,
  screenShareRequestLoading = false,
  pendingHostRequests = [],
  approvedParticipants = [],
  onConfirmSendScreenShareRequest,
  onDismissScreenShareConfirm,
  onCancelSelfRequest,
  onStartApprovedScreenShare,
  onApproveRequest,
  onRejectRequest,
  onRevokePermission
}) {
  // ── Host Moderation View (Screen-Share Requests Only) ──────────
  if (canModerate) {
    if (hideHostPanel) {
      return null
    }
    const hasPending = Array.isArray(pendingHostRequests) && pendingHostRequests.length > 0
    const hasApproved = Array.isArray(approvedParticipants) && approvedParticipants.length > 0

    if (!hasPending && !hasApproved) {
      return null
    }

    return (
      <div
        className="bg-slate-900/95 border border-white/10 rounded-2xl p-3 shadow-2xl backdrop-blur-md w-72 flex flex-col gap-2.5 text-left"
        data-testid="stream-host-permission-panel"
      >
        {hasPending && (
          <div className="flex flex-col gap-2">
            <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-amber-300">
              <Monitor size={13} />
              <span>Screen Share Requests ({pendingHostRequests.length})</span>
            </div>
            {pendingHostRequests.map((req) => {
              const label = req.userName || req.user?.name || req.userId
              return (
                <div
                  key={req.userId}
                  className="bg-slate-800/80 border border-white/10 rounded-xl p-2.5 flex flex-col gap-2"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-white truncate">{label}</span>
                    <span className="inline-flex items-center gap-1 text-[10px] text-amber-300">
                      <Clock size={10} /> Pending
                    </span>
                  </div>
                  <div className="text-[11px] text-slate-300">
                    Requests permission to share their screen.
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => onApproveRequest?.(req.userId, [STREAM_PERMISSIONS.SCREENSHARE])}
                      className="flex-1 inline-flex items-center justify-center gap-1 px-2.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-semibold transition-colors cursor-pointer"
                    >
                      <Check size={12} /> Approve
                    </button>
                    <button
                      type="button"
                      onClick={() => onRejectRequest?.(req.userId)}
                      className="flex-1 inline-flex items-center justify-center gap-1 px-2.5 py-1.5 rounded-lg bg-rose-600/80 hover:bg-rose-500 text-white text-[11px] font-semibold transition-colors cursor-pointer"
                    >
                      <X size={12} /> Reject
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        )}

        {hasApproved && (
          <div className="flex flex-col gap-1.5 border-t border-white/10 pt-2">
            <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-400">
              Approved Screen Sharing
            </div>
            {approvedParticipants.map((p) => (
              <div
                key={p.userId}
                className="flex items-center justify-between gap-2 bg-slate-800/50 rounded-lg px-2 py-1.5"
              >
                <span className="text-[11px] text-slate-200 truncate">{p.userName || p.name || p.userId}</span>
                <button
                  type="button"
                  title="Revoke Screen Share"
                  onClick={() => onRevokePermission?.(p.userId, [STREAM_PERMISSIONS.SCREENSHARE])}
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-slate-700 hover:bg-rose-600/80 text-[10px] text-slate-200 hover:text-white transition-colors cursor-pointer"
                >
                  <ShieldOff size={10} />
                  Revoke
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    )
  }

  // ── Attendee Confirmation Dialog + Status Pill ─────────────────
  return (
    <>
      {showScreenShareConfirm && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4"
          data-testid="screen-share-request-modal"
        >
          <div className="bg-slate-900 border border-white/15 rounded-2xl p-5 max-w-sm w-full shadow-2xl flex flex-col gap-4">
            <div className="flex items-center gap-2.5">
              <div className="w-9 h-9 rounded-xl bg-purple-500/20 border border-purple-400/30 flex items-center justify-center text-purple-300">
                <Monitor size={18} />
              </div>
              <div>
                <h3 className="text-sm font-semibold text-white">Request Screen Sharing</h3>
                <p className="text-xs text-slate-400">Host approval is required before sharing.</p>
              </div>
            </div>
            <p className="text-xs text-slate-300 leading-relaxed">
              Send a request to the meeting host to allow you to share your screen?
            </p>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={onDismissScreenShareConfirm}
                disabled={screenShareRequestLoading}
                className="px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs font-medium text-slate-200 transition-colors cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={onConfirmSendScreenShareRequest}
                disabled={screenShareRequestLoading}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-purple-600 hover:bg-purple-500 disabled:opacity-60 text-xs font-semibold text-white transition-colors cursor-pointer"
              >
                <Send size={13} />
                {screenShareRequestLoading ? 'Sending...' : 'Send Request'}
              </button>
            </div>
          </div>
        </div>
      )}

      {screenShareStatus && screenShareStatus !== 'none' && screenShareStatus !== 'cancelled' && screenShareStatus !== 'revoked' && (
        <div
          className="bg-slate-900/95 border border-white/10 rounded-2xl p-2.5 shadow-2xl backdrop-blur-md flex items-center gap-2"
          data-testid="stream-attendee-permission-bar"
        >
          {screenShareStatus === 'pending' && (
            <button
              type="button"
              onClick={() => onCancelSelfRequest?.(STREAM_PERMISSIONS.SCREENSHARE)}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-amber-500/15 border border-amber-400/30 hover:bg-amber-500/25 text-[11px] font-medium text-amber-200 transition-colors cursor-pointer"
            >
              <Clock size={12} />
              Screen Share Pending · Cancel
            </button>
          )}

          {screenShareStatus === 'approved' && (
            <button
              type="button"
              onClick={onStartApprovedScreenShare}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-emerald-500/20 border border-emerald-400/40 hover:bg-emerald-500/30 text-[11px] font-semibold text-emerald-200 transition-colors cursor-pointer"
            >
              <Monitor size={12} />
              Approved · Start Sharing
            </button>
          )}

          {(screenShareStatus === 'rejected' || screenShareStatus === 'expired') && (
            <button
              type="button"
              onClick={onConfirmSendScreenShareRequest}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-rose-500/15 border border-rose-400/30 hover:bg-rose-500/25 text-[11px] font-medium text-rose-200 transition-colors cursor-pointer"
            >
              <Monitor size={12} />
              {screenShareStatus === 'expired' ? 'Request Expired · Retry' : 'Request Rejected · Retry'}
            </button>
          )}
        </div>
      )}
    </>
  )
}

export default StreamPermissionControls
