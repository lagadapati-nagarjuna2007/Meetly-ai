import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useAuth } from '../context/AuthContext'
import { useMeetings } from '../context/MeetingContext'
import { useToast } from '../components/Toast'
import MeetingCard from '../components/MeetingCard'
import Modal from '../components/Modal'
import Input from '../components/Input'
import Button from '../components/Button'
import {
  Video,
  UserPlus,
  Sparkles,
  ArrowRight,
  Copy,
  CheckCircle
} from 'lucide-react'

export default function Home() {
  const { user } = useAuth()
  const { meetings, createMeeting, joinMeeting, isCreatingMeeting, isJoiningMeeting } = useMeetings()
  const { showToast } = useToast()
  const navigate = useNavigate()

  // Modal States
  const [isCreateOpen, setIsCreateOpen] = useState(false)
  const [isJoinOpen, setIsJoinOpen] = useState(false)
  
  // Create Meeting Fields
  const [meetingName, setMeetingName] = useState('')
  const [meetingDuration, setMeetingDuration] = useState(null)
  const [durationError, setDurationError] = useState('')
  const [meetingType, setMeetingType] = useState('public')
  const [meetingPassword, setMeetingPassword] = useState('')
  const [enableAiAnalyzer, setEnableAiAnalyzer] = useState(false)
  const [enableAiAttendance, setEnableAiAttendance] = useState(false)
  
  // Create Success State
  const [createdMtg, setCreatedMtg] = useState(null)

  const handleOpenCreateModal = () => {
    setCreatedMtg(null)
    setMeetingName('')
    setMeetingDuration(null)
    setDurationError('')
    setMeetingType('public')
    setMeetingPassword('')
    setEnableAiAnalyzer(false)
    setEnableAiAttendance(false)
    setIsCreateOpen(true)
  }

  // Join Meeting Fields
  const [joinId, setJoinId] = useState('')
  const [joinPassword, setJoinPassword] = useState('')

  // Handle Create Submit
  const handleCreateSubmit = async (e) => {
    e.preventDefault()
    if (!meetingName.trim()) {
      showToast('Please enter a meeting title', 'error')
      return
    }

    const durationNum = Number(meetingDuration)
    if (!meetingDuration || ![5, 15, 30, 40].includes(durationNum)) {
      setDurationError('Please select a meeting duration')
      showToast('Please select a meeting duration', 'error')
      return
    }

    try {
      const mtg = await createMeeting(
        meetingName.trim(),
        meetingType,
        meetingPassword,
        enableAiAnalyzer,
        enableAiAttendance,
        durationNum
      )
      setCreatedMtg(mtg)
      showToast('Meeting created successfully!', 'success')
    } catch (err) {
      showToast(err.message || 'Failed to create meeting', 'error')
    }
  }

  // Handle Join Submit
  const handleJoinSubmit = async (e) => {
    e.preventDefault()
    if (!joinId.trim()) {
      showToast('Please enter a meeting code', 'error')
      return
    }

    try {
      let deviceFingerprint = ''
      try {
        console.log('[Security] Browser fingerprint generated.')
        const FingerprintJS = (await import('@fingerprintjs/fingerprintjs')).default
        const fp = await FingerprintJS.load()
        const fpResult = await fp.get()
        deviceFingerprint = fpResult.visitorId
      } catch (fpErr) {
        console.error('[Security Error] Failed to generate browser fingerprint:', fpErr)
      }

      const code = joinId.trim().toUpperCase()
      const mtg = await joinMeeting(code, joinPassword, deviceFingerprint)
      
      setIsJoinOpen(false)
      setJoinId('')
      setJoinPassword('')

      if (mtg && mtg.status === 'waiting') {
        showToast('Waiting for host approval.', 'info')
        navigate(`/meeting/${code}`)
      } else {
        showToast('Joined meeting successfully!', 'success')
        navigate(`/meeting/${mtg.id}`)
      }
    } catch (err) {
      showToast(err.message || 'Failed to join meeting', 'error')
    }
  }

  const handleCopyLink = () => {
    const link = `${window.location.origin}/meeting/${createdMtg.id}`
    navigator.clipboard.writeText(link)
    showToast('Link copied to clipboard!', 'success')
  }

  const handleStartMeeting = () => {
    setIsCreateOpen(false)
    const code = createdMtg.id
    setCreatedMtg(null)
    setMeetingName('')
    setMeetingType('public')
    setMeetingPassword('')
    setEnableAiAnalyzer(false)
    setEnableAiAttendance(false)
    navigate(`/meeting/${code}`)
  }

  const now = new Date()
  const firstName = user?.name?.trim().split(/\s+/)[0]
  const greeting = now.getHours() < 12 ? 'Good morning' : now.getHours() < 17 ? 'Good afternoon' : 'Good evening'

  return (
    <div className="home">
      <header className="launch">
        <div>
          <time>{now.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })}</time>
          <h1>{greeting}{firstName && ', ' + firstName}</h1>
          <div className="launch-actions">
            <button onClick={handleOpenCreateModal}><Video size={19}/>New meeting</button>
            <button onClick={() => setIsJoinOpen(true)}><UserPlus size={19}/>Join meeting</button>
          </div>
        </div>
      </header>
      <section>
        <div className="recent-title">
          <h2>Recent meetings</h2>
          <button onClick={() => navigate('/history')}>View history <ArrowRight size={16}/></button>
        </div>
        {meetings?.length ? meetings.slice(0, 4).map((mtg, index) => (
          <MeetingCard key={mtg.id} meeting={mtg} index={index} />
        )) : (
          <div className="no-meetings">
            <Video size={28}/>
            <h3>No meetings yet</h3>
            <p>Meetings you start or join will appear here.</p>
          </div>
        )}
      </section>
      <button className="ask" onClick={() => navigate('/ai-assistant')}>
        <Sparkles size={19}/>Ask about a past meeting<ArrowRight size={18}/>
      </button>

      {/* CREATE MODAL */}
      <Modal
        isOpen={isCreateOpen}
        onClose={() => {
          setIsCreateOpen(false)
          setMeetingDuration(null)
          setDurationError('')
        }}
        title="Create New Meeting"
      >
        {!createdMtg ? (
          <form onSubmit={handleCreateSubmit} className="flex flex-col gap-4">
            <Input
              label="Meeting Name"
              type="text"
              placeholder="e.g. Project review"
              value={meetingName}
              onChange={(e) => setMeetingName(e.target.value)}
            />

            <div className="flex flex-col gap-1 text-left">
              <div className="flex items-center justify-between pl-0.5">
                <label className="text-xs font-semibold text-gray-300">Meeting Duration</label>
                <span className="text-[10px] text-gray-500 font-medium">Required</span>
              </div>
              <div className="grid grid-cols-4 gap-2 mt-1.5">
                {[5, 15, 30, 40].map((mins) => (
                  <button
                    key={mins} aria-pressed={meetingDuration === mins}
                    type="button"
                    onClick={() => {
                      setMeetingDuration(mins)
                      setDurationError('')
                    }}
                    className={`py-2.5 px-2 rounded-xl text-xs font-bold border transition-all duration-200 cursor-pointer ${
                      meetingDuration === mins
                        ? 'bg-[#08735f]/25 border-[#259e83] text-white shadow-none'
                        : 'bg-white/2 border-white/5 text-gray-400 hover:text-white hover:border-white/20'
                    }`}
                  >
                    {mins} min
                  </button>
                ))}
              </div>
              {durationError && (
                <span className="text-[10px] text-red-400 font-medium pl-0.5 mt-0.5">{durationError}</span>
              )}
            </div>
            
            <div className="flex flex-col gap-1 text-left">
              <label className="text-xs font-semibold text-gray-300 pl-0.5">Meeting Type</label>
              <div className="grid grid-cols-2 gap-3 mt-1.5">
                <button
                  type="button"
                  aria-pressed={meetingType === 'public'}
                  onClick={() => setMeetingType('public')}
                  className={`py-2.5 px-4 rounded-xl text-xs font-bold border transition-all duration-200 cursor-pointer ${
                    meetingType === 'public'
                      ? 'bg-[#259e83]/15 border-[#259e83]/50 text-white'
                      : 'bg-white/2 border-white/5 text-gray-400 hover:text-white'
                  }`}
                >
                  Public
                </button>
                <button
                  type="button"
                  aria-pressed={meetingType === 'private'}
                  onClick={() => setMeetingType('private')}
                  className={`py-2.5 px-4 rounded-xl text-xs font-bold border transition-all duration-200 cursor-pointer ${
                    meetingType === 'private'
                      ? 'bg-[#259e83]/15 border-[#259e83]/50 text-white'
                      : 'bg-white/2 border-white/5 text-gray-400 hover:text-white'
                  }`}
                >
                  Private
                </button>
              </div>
            </div>

            {meetingType === 'private' && (
              <Input
                label="Optional Password"
                type="password"
                placeholder="Enter password if required"
                value={meetingPassword}
                onChange={(e) => setMeetingPassword(e.target.value)}
              />
            )}

            <div className="flex items-center justify-between p-3.5 bg-white/2 border border-white/5 rounded-2xl mt-1 text-left">
              <div className="flex flex-col gap-0.5">
                <span className="text-xs font-bold text-white">AI summaries</span>
                <span className="text-[10px] text-gray-500 font-semibold">Record transcripts and generate summaries</span>
              </div>
              <button
                type="button"
                role="switch" aria-label="AI summaries" aria-checked={enableAiAnalyzer}
                onClick={() => setEnableAiAnalyzer(!enableAiAnalyzer)}
                className={`w-10 h-6 rounded-full p-1 transition-all duration-300 focus:outline-none cursor-pointer shrink-0 ${
                  enableAiAnalyzer ? 'bg-[#08735f]' : 'bg-slate-800'
                }`}
              >
                <div
                  className={`w-4 h-4 rounded-full bg-white transition-all duration-300 transform ${
                    enableAiAnalyzer ? 'translate-x-4' : 'translate-x-0'
                  }`}
                />
              </button>
            </div>

            <div className="flex items-center justify-between p-3.5 bg-white/2 border border-white/5 rounded-2xl mt-1 text-left">
              <div className="flex flex-col gap-0.5">
                <span className="text-xs font-bold text-white">AI attendance</span>
                <span className="text-[10px] text-gray-500 font-semibold">Track attendance using face detection</span>
              </div>
              <button
                type="button"
                role="switch" aria-label="AI attendance" aria-checked={enableAiAttendance}
                onClick={() => setEnableAiAttendance(!enableAiAttendance)}
                className={`w-10 h-6 rounded-full p-1 transition-all duration-300 focus:outline-none cursor-pointer shrink-0 ${
                  enableAiAttendance ? 'bg-[#08735f]' : 'bg-slate-800'
                }`}
              >
                <div
                  className={`w-4 h-4 rounded-full bg-white transition-all duration-300 transform ${
                    enableAiAttendance ? 'translate-x-4' : 'translate-x-0'
                  }`}
                />
              </button>
            </div>

            <Button
              type="submit"
              disabled={isCreatingMeeting || !meetingName.trim() || !meetingDuration}
              className="w-full py-3 mt-2 text-xs font-bold"
            >
              {isCreatingMeeting ? 'Generating Code...' : 'Generate Meeting Code'}
            </Button>
          </form>
        ) : (
          <div className="flex flex-col gap-4.5 text-center py-1">
            <div className="flex flex-col items-center gap-1.5">
              <div className="w-9 h-9 rounded-full bg-emerald-500/20 text-emerald-400 flex items-center justify-center mb-1 border border-emerald-500/10">
                <CheckCircle size={18} />
              </div>
              <h3 className="text-sm font-bold text-white">Meeting Code Generated!</h3>
              <p className="text-[10px] text-gray-500 font-semibold">Share this code or link with other participants.</p>
            </div>

            <div className="flex flex-col gap-3 bg-white/2 rounded-xl p-3.5 border border-white/5">
              <div className="flex flex-col gap-1 text-left">
                <span className="text-[9px] font-bold text-gray-500 uppercase">Meeting ID</span>
                <span className="text-xs font-bold text-white tracking-wide">{createdMtg.id}</span>
              </div>
              
              <div className="h-px bg-white/5" />

              <div className="flex flex-col gap-1 text-left">
                <span className="text-[9px] font-bold text-gray-500 uppercase">Room Link</span>
                <span className="text-[11px] font-medium text-gray-300 truncate">{window.location.origin}/meeting/{createdMtg.id}</span>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3 mt-1">
              <button
                type="button"
                onClick={handleCopyLink}
                className="flex items-center justify-center gap-2 py-2.5 px-4 bg-white/2 hover:bg-white/5 border border-white/5 rounded-xl text-[11px] font-bold text-gray-300 transition-all duration-200 cursor-pointer"
              >
                <Copy size={13} />
                <span>Copy Link</span>
              </button>

              <Button onClick={handleStartMeeting} className="text-xs font-bold">
                Start Meeting
              </Button>
            </div>
          </div>
        )}
      </Modal>

      {/* JOIN MODAL */}
      <Modal isOpen={isJoinOpen} onClose={() => setIsJoinOpen(false)} title="Join Existing Meeting">
        <form onSubmit={handleJoinSubmit} className="flex flex-col gap-4">
          <Input
            label="Meeting ID / Code"
            type="text"
            placeholder="e.g. mtg-xyz-123"
            value={joinId}
            onChange={(e) => setJoinId(e.target.value)}
          />

          <Input
            label="Password (Optional)"
            type="password"
            placeholder="Enter password if required"
            value={joinPassword}
            onChange={(e) => setJoinPassword(e.target.value)}
          />

          <Button type="submit" variant="secondary" disabled={isJoiningMeeting} className="w-full py-3 mt-2 text-xs font-bold">
            {isJoiningMeeting ? 'Joining...' : 'Join Meeting'}
          </Button>
        </form>
      </Modal>
    </div>
  )
}
