import React, { useState, useRef, useEffect, useCallback, useId } from 'react'
import UniversalVideoTrack from './VideoTrack'
import {
  Mic, MicOff, AudioLines, ZoomIn,
  ZoomOut,
  Maximize2,
  Minimize2,
  VideoOff,
  RotateCcw
} from 'lucide-react'

const ZOOM_PRESETS = [50, 75, 100, 125, 150, 175, 200]

export default function ParticipantVideoTile({
  participant,
  localParticipant,
  user,
  localCamActive,
  camInitializing = false,
  camError = null,
  onRetryCam,
  speaking = false,
  micEnabled = participant?.audioEnabled,
  raisedHand = false,
  status = null,
  activeReaction = null,
  onExpand,
  className = ''
}) {
  const containerRef = useRef(null)
  const instanceId = useId()
  const [zoom, setZoom] = useState(100)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const [isDragging, setIsDragging] = useState(false)
  const [isFullscreen, setIsFullscreen] = useState(false)
  const dragStartRef = useRef({ startX: 0, startY: 0, initialPanX: 0, initialPanY: 0 })

  // Fullscreen state synchronization
  useEffect(() => {
    const handleFullscreenChange = () => {
      setIsFullscreen(document.fullscreenElement === containerRef.current)
    }
    document.addEventListener('fullscreenchange', handleFullscreenChange)
    return () => {
      document.removeEventListener('fullscreenchange', handleFullscreenChange)
    }
  }, [])

  // Reset pan when zoom returns to 100% or below
  useEffect(() => {
    if (zoom <= 100) {
      setPan({ x: 0, y: 0 })
    }
  }, [zoom])

  // Floating self-view thumbnail state in fullscreen
  const [thumbPos, setThumbPos] = useState({ x: 0, y: 0 })
  const [isThumbDragging, setIsThumbDragging] = useState(false)
  const thumbDragRef = useRef({ startX: 0, startY: 0, initialX: 0, initialY: 0 })

  // Reset thumbnail position when entering or exiting fullscreen
  useEffect(() => {
    if (!isFullscreen) {
      setThumbPos({ x: 0, y: 0 })
      setIsThumbDragging(false)
    }
  }, [isFullscreen])

  // Dragging handlers for floating self-view thumbnail
  const handleThumbPointerDown = (e) => {
    if (e.button !== 0) return
    e.stopPropagation()
    setIsThumbDragging(true)
    thumbDragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      initialX: thumbPos.x,
      initialY: thumbPos.y
    }
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch (_) {}
  }

  const handleThumbPointerMove = (e) => {
    if (!isThumbDragging) return
    e.stopPropagation()
    const dx = e.clientX - thumbDragRef.current.startX
    const dy = e.clientY - thumbDragRef.current.startY
    setThumbPos({
      x: thumbDragRef.current.initialX + dx,
      y: thumbDragRef.current.initialY + dy
    })
  }

  const handleThumbPointerUp = (e) => {
    if (isThumbDragging) {
      e.stopPropagation()
      setIsThumbDragging(false)
      try {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId)
        }
      } catch (_) {}
    }
  }

  const handleZoomIn = useCallback(() => {
    setZoom((prev) => {
      const next = ZOOM_PRESETS.find((z) => z > prev)
      return next !== undefined ? next : Math.min(200, prev + 25)
    })
  }, [])

  const handleZoomOut = useCallback(() => {
    setZoom((prev) => {
      const prevPresets = ZOOM_PRESETS.filter((z) => z < prev)
      const next = prevPresets.length > 0 ? prevPresets[prevPresets.length - 1] : 50
      return Math.max(50, next)
    })
  }, [])

  const handleResetZoom = useCallback(() => {
    setZoom(100)
    setPan({ x: 0, y: 0 })
  }, [])

  const toggleFullscreen = useCallback(async () => {
    const tile = containerRef.current
    if (!tile) return
    if (document.fullscreenElement === tile) {
      await document.exitFullscreen().catch(() => {})
      return
    }
    if (tile.requestFullscreen && document.fullscreenEnabled !== false) {
      try {
        await tile.requestFullscreen()
        return
      } catch {
        // Embedded browsers may deny native fullscreen. Use the in-app stage.
      }
    }
    onExpand?.(participant.identity || participant.sid || participant.id)
  }, [onExpand, participant])

  // Pointer panning handlers (active only when zoom > 100%)
  const handlePointerDown = (e) => {
    if (zoom <= 100 || e.button !== 0) return
    setIsDragging(true)
    dragStartRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      initialPanX: pan.x,
      initialPanY: pan.y
    }
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch (_) {}
  }

  const handlePointerMove = (e) => {
    if (!isDragging || zoom <= 100) return
    const dx = e.clientX - dragStartRef.current.startX
    const dy = e.clientY - dragStartRef.current.startY

    const container = containerRef.current
    const boundX = container ? (container.clientWidth * (zoom / 100 - 1)) / 2 + 50 : 200
    const boundY = container ? (container.clientHeight * (zoom / 100 - 1)) / 2 + 50 : 200

    const nextX = Math.max(-boundX, Math.min(boundX, dragStartRef.current.initialPanX + dx))
    const nextY = Math.max(-boundY, Math.min(boundY, dragStartRef.current.initialPanY + dy))

    setPan({ x: nextX, y: nextY })
  }

  const handlePointerUp = (e) => {
    if (isDragging) {
      setIsDragging(false)
      try {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId)
        }
      } catch (_) {}
    }
  }

  // Keyboard zoom controls
  const handleKeyDown = (e) => {
    if (e.key === '+' || e.key === '=') {
      e.preventDefault()
      handleZoomIn()
    } else if (e.key === '-' || e.key === '_') {
      e.preventDefault()
      handleZoomOut()
    } else if (e.key === '0') {
      e.preventDefault()
      handleResetZoom()
    }
  }

  // Resolve host status: RealtimeKit isHost boolean + metadata role fallback
  let role = 'participant'
  if (participant?.isHost) {
    role = 'host'
  } else {
    try {
      const meta = typeof participant?.metadata === 'string'
        ? JSON.parse(participant.metadata || '{}')
        : (participant?.metadata || {})
      role = meta.role || 'participant'
    } catch (_) {}
  }

  // Resolve local participant identity:
  // 1. RealtimeKit: customParticipantId matched against user.id or localParticipant.customParticipantId
  // 2. Identity equality check
  const isCurrentUser = Boolean(
    (participant?.customParticipantId && user?.id && participant.customParticipantId === user.id) ||
    (participant?.customParticipantId && localParticipant?.customParticipantId &&
      participant.customParticipantId === localParticipant.customParticipantId) ||
    (participant?.identity && localParticipant?.identity &&
      participant.identity === localParticipant.identity) ||
    (participant && localParticipant && participant === localParticipant)
  )

  const displayName = isCurrentUser
    ? (user?.name || user?.full_name || participant?.name || 'You')
    : (participant?.name || 'Participant')

  // Resolve video tracks (RealtimeKit MediaStreamTrack)
  const participantVideoTrack = participant?.videoTrack || null
  const localParticipantVideoTrack = localParticipant?.videoTrack || null

  // Unique session keys for React elements
  const rtkVideoKey = participant?.id
    ? `rtk-${participant.id}`
    : `rtk-${instanceId}`

  const localRtkVideoKey = localParticipant?.id
    ? `rtk-local-${localParticipant.id}`
    : `rtk-local-${instanceId}`

  // Resolve camera active state (RealtimeKit: participant.videoEnabled)
  const isParticipantCameraActive = participant?.videoEnabled !== undefined
    ? Boolean(participant.videoEnabled)
    : Boolean(participant?.isCameraEnabled)

  const isCameraEnabled = isCurrentUser && typeof localCamActive === 'boolean'
    ? Boolean(localCamActive && isParticipantCameraActive)
    : Boolean(isParticipantCameraActive)

  const isLocalParticipantCameraActive = localParticipant?.videoEnabled !== undefined
    ? Boolean(localParticipant.videoEnabled)
    : Boolean(localParticipant?.isCameraEnabled)

  const isLocalCameraRenderable = typeof localCamActive === 'boolean'
    ? Boolean(localCamActive && isLocalParticipantCameraActive)
    : Boolean(isLocalParticipantCameraActive)

  return (
    <div
      ref={containerRef}
      data-speaking={Boolean(speaking && micEnabled)}
      data-video={isCameraEnabled}
      tabIndex={0}
      onKeyDown={handleKeyDown}
      className={`call-tile bg-slate-900/60 rounded-2xl border border-white/5 relative overflow-hidden flex flex-col justify-end items-center group shadow-xl min-h-[220px] select-none outline-none ${className}`}
    >
      {/* Video / Avatar Container with CSS transform */}
      <div
        className="absolute inset-0 w-full h-full flex items-center justify-center overflow-hidden touch-none"
        style={{
          cursor: zoom > 100 ? (isDragging ? 'grabbing' : 'grab') : 'default'
        }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
      >
        <div
          className="w-full h-full flex items-center justify-center"
          style={{
            transform: `translate3d(${pan.x}px, ${pan.y}px, 0px) scale(${zoom / 100})`,
            transformOrigin: 'center center',
            transition: isDragging ? 'none' : 'transform 0.15s cubic-bezier(0.2, 0, 0, 1)'
          }}
        >
          {isCameraEnabled ? (
            participantVideoTrack ? (
              <UniversalVideoTrack
                key={rtkVideoKey}
                track={participantVideoTrack}
                className="w-full h-full object-cover pointer-events-none"
              />
            ) : (
              /* RealtimeKit video is enabled, but track is null/connecting: safe loading state */
              <div className="w-full h-full bg-slate-950 flex flex-col items-center justify-center gap-3">
                <div className="w-8 h-8 rounded-full border-2 border-white/10 border-t-purple-500 animate-spin" />
                <span className="text-[10px] font-semibold text-gray-400 uppercase tracking-widest">
                  Connecting video...
                </span>
              </div>
            )
          ) : isCurrentUser && camInitializing ? (
            <div className="w-full h-full bg-slate-950 flex flex-col items-center justify-center gap-3">
              <div className="w-8 h-8 rounded-full border-2 border-white/10 border-t-purple-500 animate-spin" />
              <span className="text-[10px] font-semibold text-gray-400 uppercase tracking-widest">
                Starting camera...
              </span>
            </div>
          ) : isCurrentUser && camError ? (
            <div className="w-full h-full bg-slate-950 flex flex-col items-center justify-center gap-3 px-4">
              <VideoOff size={28} className="text-red-400/60" />
              <span className="text-[10px] font-semibold text-red-400/80 text-center max-w-[200px]">
                {camError}
              </span>
              {onRetryCam && (
                <button
                  type="button"
                  onClick={onRetryCam}
                  className="mt-1 px-3 py-1 rounded-lg bg-purple-600/20 border border-purple-500/30 text-[10px] font-bold text-purple-300 hover:bg-purple-600/30 transition-colors cursor-pointer"
                >
                  Retry Camera
                </button>
              )}
            </div>
          ) : (
            <div className="dusk">
              <div className="initials">
                {displayName.trim().split(/\s+/).slice(0, 2).map(word => word[0]).join('').toUpperCase() || 'P'}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Floating Viewing Controls Pill (Available to EVERY participant on EVERY tile) */}
      <div className="absolute top-2.5 right-2.5 z-25 flex items-center gap-1.5 select-none pointer-events-auto">
        <div
          className="bg-[#181a20]/90 hover:bg-[#181a20] backdrop-blur-md border border-white/10 rounded-full px-2 py-1 flex items-center gap-1 shadow-2xl text-white transition-all"
          role="toolbar"
          aria-label={`${displayName}'s video controls`}
        >
          {/* Zoom Out Button */}
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              handleZoomOut()
            }}
            disabled={zoom <= 50}
            title="Zoom out"
            aria-label="Zoom out"
            className="text-gray-300 hover:text-white disabled:opacity-30 disabled:cursor-not-allowed transition-colors p-1 rounded-full hover:bg-white/10 cursor-pointer focus:outline-none"
          >
            <ZoomOut size={13} />
          </button>

          {/* Zoom Level Indicator & Reset */}
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              handleResetZoom()
            }}
            title="Click to reset zoom (100%)"
            aria-label={`Current zoom ${zoom}%. Click to reset`}
            className="text-[#38bdf8] hover:text-sky-300 font-semibold text-[11px] px-1.5 py-0.5 rounded hover:bg-white/10 transition-colors font-mono tracking-tight cursor-pointer focus:outline-none"
          >
            {zoom}%
          </button>

          {/* Zoom In Button */}
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              handleZoomIn()
            }}
            disabled={zoom >= 200}
            title="Zoom in"
            aria-label="Zoom in"
            className="text-gray-300 hover:text-white disabled:opacity-30 disabled:cursor-not-allowed transition-colors p-1 rounded-full hover:bg-white/10 cursor-pointer focus:outline-none"
          >
            <ZoomIn size={13} />
          </button>

          <div className="w-[1px] h-3 bg-white/15 mx-0.5" />

          {/* Single Fullscreen Button (Enters and exits fullscreen) */}
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              toggleFullscreen()
            }}
            title={isFullscreen ? 'Exit full screen' : 'Enter full screen'}
            aria-label={isFullscreen ? 'Exit full screen' : 'Enter full screen'}
            className="text-gray-300 hover:text-white transition-colors p-1 rounded-full hover:bg-white/10 cursor-pointer focus:outline-none"
          >
            {isFullscreen ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          </button>
        </div>
      </div>

      {/* Signal Quality Status (Top Left) */}
      {participant?.connectionQuality && <div className="absolute top-2.5 left-2.5 flex flex-col gap-1 z-15 text-[9px] font-bold uppercase tracking-wider pointer-events-none">
        <span className="px-2 py-1 rounded bg-black/70 backdrop-blur-sm border border-white/10 flex items-center gap-1.5 text-gray-300 shadow-md">
          <span
            className={`w-1.5 h-1.5 rounded-full ${
              participant?.connectionQuality === 'excellent'
                ? 'bg-emerald-500'
                : participant?.connectionQuality === 'good'
                ? 'bg-yellow-500'
                : participant?.connectionQuality === 'poor'
                ? 'bg-red-500'
                : 'bg-gray-500'
            }`}
          />
          <span>Signal: {participant?.connectionQuality || 'good'}</span>
        </span>
      </div>}

      {/* Raised Hand Badge */}
      {raisedHand && (
        <div className="absolute top-11 right-2.5 z-20 px-2.5 py-1 rounded-full bg-amber-500/90 border border-amber-300 text-slate-950 font-extrabold text-[10px] shadow-lg animate-bounce flex items-center gap-1 pointer-events-none">
          <span>✋</span>
          <span>Hand Raised</span>
        </div>
      )}

      {/* Be Right Back Overlay */}
      {status === 'be_right_back' && (
        <div className="absolute inset-0 z-20 bg-black/85 backdrop-blur-sm flex flex-col items-center justify-center gap-2 p-4 text-center select-none pointer-events-none">
          <span className="text-3xl animate-pulse">⌛</span>
          <span className="text-xs font-bold text-amber-300 tracking-wider uppercase">
            Be Right Back
          </span>
          <span className="text-[10px] text-gray-400 font-medium">
            {displayName} is temporarily away
          </span>
        </div>
      )}

      {/* Floating Reaction Animation Overlay */}
      {activeReaction && (
        <div className="absolute bottom-12 left-1/2 -translate-x-1/2 z-20 px-3.5 py-1.5 rounded-2xl bg-black/80 border border-purple-500/50 text-white font-bold text-3xl shadow-2xl animate-bounce pointer-events-none">
          {activeReaction}
        </div>
      )}

      {/* Name Tag Bottom Bar */}
      <div className="call-name absolute bottom-2.5 left-2.5 px-3 py-1.5 rounded-xl bg-black/60 backdrop-blur-md border border-white/5 text-[10px] font-bold text-white z-15 flex items-center gap-1.5 pointer-events-none shadow-md">
        {!micEnabled ? <MicOff size={15} color="#ff8177"/> : speaking ? <AudioLines size={18} color="#85caff"/> : <Mic size={15}/>}
        <span className="truncate">{displayName}{isCurrentUser && ' (You)'}</span>
        {role === 'host' && <span className="host-tag">Host</span>}
        {raisedHand && <span className="text-amber-400">✋</span>}
        {status === 'be_right_back' && <span className="text-amber-400">⌛</span>}
      </div>

      {/* Floating Self-View Thumbnail (Bottom-Left in Fullscreen on another participant) */}
      {isFullscreen && !isCurrentUser && localParticipant && (
        <div
          role="region"
          aria-label="Your floating camera preview"
          onPointerDown={handleThumbPointerDown}
          onPointerMove={handleThumbPointerMove}
          onPointerUp={handleThumbPointerUp}
          onPointerCancel={handleThumbPointerUp}
          style={{
            transform: `translate3d(${thumbPos.x}px, ${thumbPos.y}px, 0px)`
          }}
          className={`absolute bottom-6 left-6 z-35 w-44 h-28 sm:w-52 sm:h-32 md:w-56 md:h-36 rounded-2xl border border-white/20 bg-slate-950/90 shadow-2xl backdrop-blur-md overflow-hidden flex flex-col justify-end transition-shadow ${
            isThumbDragging ? 'cursor-grabbing shadow-purple-500/30' : 'cursor-grab'
          }`}
        >
          {isLocalCameraRenderable ? (
            localParticipantVideoTrack ? (
              <UniversalVideoTrack
                key={localRtkVideoKey}
                track={localParticipantVideoTrack}
                className="absolute inset-0 w-full h-full object-cover pointer-events-none"
              />
            ) : (
              <div className="absolute inset-0 bg-slate-900 flex flex-col items-center justify-center gap-1.5 pointer-events-none">
                <div className="w-6 h-6 rounded-full border-2 border-white/10 border-t-purple-500 animate-spin" />
                <span className="text-[9px] text-gray-400 font-medium">Connecting...</span>
              </div>
            )
          ) : (
            <div className="absolute inset-0 bg-slate-900 flex flex-col items-center justify-center gap-1.5 pointer-events-none">
              <div className="w-10 h-10 rounded-full bg-[#7c3aed]/20 border border-[#7c3aed]/40 flex items-center justify-center text-[#8b5cf6] font-bold text-sm">
                {(user?.name || user?.full_name || localParticipant?.name || 'You')?.charAt(0).toUpperCase() || 'Y'}
              </div>
              <span className="text-[10px] text-gray-400 font-medium">Camera off</span>
            </div>
          )}

          {/* Self View Badge */}
          <div className="absolute top-2 left-2 px-1.5 py-0.5 rounded bg-black/60 border border-white/10 text-[9px] font-semibold text-gray-300 pointer-events-none select-none">
            Self View
          </div>

          {/* Name Tag */}
          <div className="absolute bottom-2 left-2 px-2 py-0.5 rounded-lg bg-black/70 backdrop-blur-sm border border-white/10 text-[10px] font-bold text-white z-10 flex items-center gap-1 pointer-events-none">
            <span className="truncate max-w-[120px]">
              {user?.name || user?.full_name || localParticipant?.name || 'You'} (You)
            </span>
          </div>
        </div>
      )}
    </div>
  )
}
