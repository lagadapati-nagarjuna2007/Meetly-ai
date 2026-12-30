import React from 'react'
import { Mic, Video, Monitor, Hand, Check, X, ShieldOff, Clock } from 'lucide-react'
import { STREAM_PERMISSIONS } from './streamPermissionUtils'

const PERMISSION_META = {
  [STREAM_PERMISSIONS.SEND_AUDIO]: { label: 'Microphone', Icon: Mic },
  [STREAM_PERMISSIONS.SEND_VIDEO]: { label: 'Camera', Icon: Video },
  [STREAM_PERMISSIONS.SCREENSHARE]: { label: 'Screen Share', Icon: Monitor }
}

/**
 * Isolated attendee permission-request & host approval UI for Stream Video.
 * Derives visibility strictly from actual Stream call capabilities rather than
 * maintaining conflicting local permission state.
 */
export function StreamPermissionControls({
  canModerate = false,
  canSendAudio = false,
  canSendVideo = false,
  canScreenShare = false,
  pendingSelfRequests = [],
  deniedPermissions = [],
  pendingHostRequests = [],
  approvedParticipants = [],
  onRequestPermission,
  onCancelSelfRequest,
  onApproveRequest,
  onRejectRequest,
  onRevokePermission
}) {
  // ── Host Moderation View ───────────────────────────────────────
  if (canModerate) {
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
              <Hand size={13} />
              <span>Permission Requests ({pendingHostRequests.length})</span>
            </div>
            {pendingHostRequests.map((req) => {
              const label = req.user?.name || req.userId
              const perms = Array.isArray(req.permissions) ? req.permissions : []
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
                  <div className="flex flex-wrap gap-1">
                    {perms.map((perm) => {
                      const meta = PERMISSION_META[perm] || { label: perm, Icon: Hand }
                      const PermIcon = meta.Icon
                      return (
                        <span
                          key={perm}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-purple-500/15 border border-purple-400/30 text-[10px] text-purple-200"
                        >
                          <PermIcon size={10} />
                          {meta.label}
                        </span>
                      )
                    })}
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => onApproveRequest?.(req.userId, perms)}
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
              Granted Permissions
            </div>
            {approvedParticipants.map((p) => (
              <div
                key={p.userId}
                className="flex items-center justify-between gap-2 bg-slate-800/50 rounded-lg px-2 py-1.5"
              >
                <span className="text-[11px] text-slate-200 truncate">{p.name || p.userId}</span>
                <div className="flex items-center gap-1">
                  {(p.permissions || []).map((perm) => {
                    const meta = PERMISSION_META[perm] || { label: perm, Icon: ShieldOff }
                    return (
                      <button
                        key={perm}
                        type="button"
                        title={`Revoke ${meta.label}`}
                        onClick={() => onRevokePermission?.(p.userId, [perm])}
                        className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-slate-700 hover:bg-rose-600/80 text-[10px] text-slate-200 hover:text-white transition-colors cursor-pointer"
                      >
                        <ShieldOff size={10} />
                        {meta.label}
                      </button>
                    )
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    )
  }

  // ── Attendee Request-to-Speak View ─────────────────────────────
  const capabilityState = [
    { perm: STREAM_PERMISSIONS.SEND_AUDIO, granted: canSendAudio },
    { perm: STREAM_PERMISSIONS.SEND_VIDEO, granted: canSendVideo },
    { perm: STREAM_PERMISSIONS.SCREENSHARE, granted: canScreenShare }
  ]

  const allGranted = capabilityState.every((c) => c.granted)
  if (allGranted) return null

  return (
    <div
      className="bg-slate-900/95 border border-white/10 rounded-2xl p-2.5 shadow-2xl backdrop-blur-md flex flex-wrap items-center gap-1.5"
      data-testid="stream-attendee-permission-bar"
    >
      {capabilityState.map(({ perm, granted }) => {
        const meta = PERMISSION_META[perm]
        const PermIcon = meta.Icon
        const isPending = pendingSelfRequests.includes(perm)
        const isDenied = deniedPermissions.includes(perm)

        if (granted) {
          return (
            <span
              key={perm}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-emerald-500/15 border border-emerald-400/30 text-[11px] font-medium text-emerald-300"
            >
              <PermIcon size={12} />
              {meta.label} Granted
            </span>
          )
        }

        if (isPending) {
          return (
            <button
              key={perm}
              type="button"
              onClick={() => onCancelSelfRequest?.(perm)}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-amber-500/15 border border-amber-400/30 hover:bg-amber-500/25 text-[11px] font-medium text-amber-200 transition-colors cursor-pointer"
            >
              <Clock size={12} />
              {meta.label} Pending · Cancel
            </button>
          )
        }

        return (
          <button
            key={perm}
            type="button"
            onClick={() => onRequestPermission?.(perm)}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-slate-800 hover:bg-purple-600/80 border border-white/10 text-[11px] font-medium text-slate-100 transition-colors cursor-pointer"
          >
            <PermIcon size={12} />
            {isDenied ? `Retry ${meta.label}` : `Request ${meta.label}`}
          </button>
        )
      })}
    </div>
  )
}

export default StreamPermissionControls
