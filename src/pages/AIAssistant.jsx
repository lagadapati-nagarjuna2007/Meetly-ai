import { useState, useEffect, useCallback, useRef } from 'react'
import { Send, Bot, User, HelpCircle, RotateCcw, AlertCircle, Video } from 'lucide-react'
import Button from '../components/Button'
import { useAuth } from '../context/AuthContext'
import { useMeetings } from '../context/MeetingContext'

const SUGGESTIONS = [
  'Summarize the current meeting',
  'What were the key topics discussed?',
  'What action items or decisions were mentioned?',
  'Who spoke in this meeting?'
]

const getAuthHeaders = () => {
  const token = typeof window !== 'undefined' ? sessionStorage.getItem('meetly_auth_token') : null
  const headers = { 'Content-Type': 'application/json' }
  if (token) {
    headers['Authorization'] = `Bearer ${token}`
  }
  return headers
}

export default function AIAssistant() {
  const { user } = useAuth()
  const { currentMeeting } = useMeetings()
  const apiUrl = import.meta.env.VITE_API_URL || 'http://localhost:5000'

  const [activeMeeting, setActiveMeeting] = useState(null)
  const [isContextLoading, setIsContextLoading] = useState(true)
  const [contextError, setContextError] = useState(null)

  const [messages, setMessages] = useState([
    {
      sender: 'bot',
      text: `Hello${user?.name ? ` ${user.name}` : ''}! I am your Meetly AI Assistant. Ask me anything about your current meeting.`
    }
  ])
  const [input, setInput] = useState('')
  const [isSending, setIsSending] = useState(false)
  const [requestError, setRequestError] = useState(null)
  const lastFailedQueryRef = useRef(null)

  const loadCurrentMeeting = useCallback(async () => {
    setIsContextLoading(true)
    setContextError(null)
    try {
      const queryParam = currentMeeting?.meeting_id
        ? `?meetingId=${encodeURIComponent(currentMeeting.meeting_id)}`
        : ''
      const res = await fetch(`${apiUrl}/api/meetings/ai-assistant/current${queryParam}`, {
        method: 'GET',
        headers: getAuthHeaders(),
        credentials: 'include'
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        throw new Error(data.message || 'Unable to load current meeting context.')
      }
      setActiveMeeting(data.hasMeeting ? data.meeting : null)
    } catch (err) {
      setContextError(err.message || 'Failed to load current meeting context.')
      setActiveMeeting(null)
    } finally {
      setIsContextLoading(false)
    }
  }, [apiUrl, currentMeeting?.meeting_id])

  useEffect(() => {
    loadCurrentMeeting()
  }, [loadCurrentMeeting])

  const sendQuestion = useCallback(
    async (queryText, { isRetry = false } = {}) => {
      const trimmed = (queryText || '').trim()
      if (!trimmed || isSending) return

      setRequestError(null)
      lastFailedQueryRef.current = null

      if (!isRetry) {
        setMessages((prev) => [...prev, { sender: 'user', text: trimmed }])
        setInput('')
      }

      setIsSending(true)
      try {
        const res = await fetch(`${apiUrl}/api/meetings/ai-assistant/ask`, {
          method: 'POST',
          headers: getAuthHeaders(),
          credentials: 'include',
          body: JSON.stringify({
            question: trimmed,
            ...(activeMeeting?.meeting_id ? { meetingId: activeMeeting.meeting_id } : {})
          })
        })

        const data = await res.json().catch(() => ({}))
        if (!res.ok) {
          throw new Error(data.message || 'Failed to get AI response.')
        }

        setMessages((prev) => [
          ...prev,
          { sender: 'bot', text: data.answer || 'No response received.' }
        ])
      } catch (err) {
        const errMsg = err.message || 'Failed to contact AI Assistant. Please try again.'
        setRequestError(errMsg)
        lastFailedQueryRef.current = trimmed
      } finally {
        setIsSending(false)
      }
    },
    [apiUrl, activeMeeting?.meeting_id, isSending]
  )

  const handleSend = (textToSend) => {
    const query = textToSend ?? input
    if (!query.trim()) return
    sendQuestion(query, { isRetry: false })
  }

  const handleRetry = () => {
    if (lastFailedQueryRef.current) {
      sendQuestion(lastFailedQueryRef.current, { isRetry: true })
    }
  }

  return (
    <div className="flex flex-col gap-6 w-full text-left h-full">
      {/* Title & Current Meeting Context Banner */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-white tracking-wide mb-1">AI Meeting Assistant</h1>
          <p className="text-xs text-gray-400">
            Ask questions grounded in your current meeting&apos;s transcript, participants, and details.
          </p>
        </div>

        <div className="flex items-center gap-2 px-3 py-2 rounded-xl bg-white/3 border border-white/10 text-xs">
          <Video size={14} className="text-brand-purple shrink-0" />
          {isContextLoading ? (
            <span className="text-gray-400">Checking current meeting...</span>
          ) : contextError ? (
            <div className="flex items-center gap-2 text-red-400">
              <span>{contextError}</span>
              <button
                type="button"
                onClick={loadCurrentMeeting}
                className="underline hover:text-red-300 cursor-pointer"
              >
                Retry
              </button>
            </div>
          ) : activeMeeting ? (
            <span className="text-gray-200 font-medium truncate max-w-[260px]">
              {activeMeeting.meeting_title} ({activeMeeting.meeting_code})
            </span>
          ) : (
            <span className="text-amber-300">No active meeting detected</span>
          )}
        </div>
      </div>

      {/* Main chat layout */}
      <div className="grid grid-cols-1 lg:grid-cols-4 gap-6 flex-1 h-[520px] items-stretch">
        {/* Left Suggestions Sidepane */}
        <div className="lg:col-span-1 bg-white/2 border border-white/5 rounded-2xl p-5 flex flex-col gap-4.5">
          <span className="text-[10px] font-bold text-gray-400 uppercase tracking-widest pl-1 flex items-center gap-1.5">
            <HelpCircle size={13} className="text-brand-purple" />
            <span>Suggested Prompts</span>
          </span>

          <div className="flex flex-col gap-2.5">
            {SUGGESTIONS.map((sug, idx) => (
              <button
                key={idx}
                type="button"
                disabled={isSending || !activeMeeting}
                onClick={() => handleSend(sug)}
                className="text-left p-3 bg-white/2 hover:bg-brand-purple/10 border border-white/5 hover:border-brand-purple/30 rounded-xl text-xs text-gray-300 hover:text-white transition-all duration-200 cursor-pointer font-medium leading-normal disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {sug}
              </button>
            ))}
          </div>
        </div>

        {/* Right Chat Panel */}
        <div className="lg:col-span-3 bg-white/2 border border-white/5 rounded-2xl p-5 flex flex-col justify-between items-stretch gap-4">
          {/* Messages list */}
          <div className="flex-1 overflow-y-auto pr-2 flex flex-col gap-4">
            {messages.map((msg, idx) => (
              <div
                key={idx}
                className={`flex gap-3 max-w-[85%] ${
                  msg.sender === 'user' ? 'self-end flex-row-reverse' : 'self-start'
                }`}
              >
                <div
                  className={`w-8 h-8 rounded-full flex items-center justify-center shrink-0 border ${
                    msg.sender === 'user'
                      ? 'bg-brand-blue/15 border-brand-blue/30 text-brand-blue'
                      : 'bg-brand-purple/15 border-brand-purple/30 text-brand-purple'
                  }`}
                >
                  {msg.sender === 'user' ? <User size={14} /> : <Bot size={14} />}
                </div>

                <div
                  className={`p-3.5 rounded-2xl text-xs leading-relaxed ${
                    msg.sender === 'user'
                      ? 'bg-brand-blue text-white rounded-tr-none'
                      : 'bg-white/3 text-gray-200 border border-white/5 rounded-tl-none'
                  }`}
                >
                  <p className="whitespace-pre-line">{msg.text}</p>
                </div>
              </div>
            ))}

            {isSending && (
              <div className="flex gap-3 max-w-[85%] self-start">
                <div className="w-8 h-8 rounded-full flex items-center justify-center shrink-0 border bg-brand-purple/15 border-brand-purple/30 text-brand-purple">
                  <Bot size={14} />
                </div>
                <div className="p-3.5 rounded-2xl text-xs bg-white/3 text-gray-400 border border-white/5 rounded-tl-none">
                  Analyzing current meeting context...
                </div>
              </div>
            )}

            {requestError && (
              <div
                role="alert"
                className="flex items-center justify-between gap-3 p-3 rounded-xl bg-red-500/10 border border-red-500/30 text-xs text-red-300"
              >
                <div className="flex items-center gap-2">
                  <AlertCircle size={14} className="shrink-0" />
                  <span>{requestError}</span>
                </div>
                <button
                  type="button"
                  onClick={handleRetry}
                  className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-red-500/20 hover:bg-red-500/30 text-red-200 cursor-pointer shrink-0"
                >
                  <RotateCcw size={12} />
                  <span>Retry</span>
                </button>
              </div>
            )}
          </div>

          {/* Form input */}
          <form
            onSubmit={(e) => {
              e.preventDefault()
              handleSend()
            }}
            className="flex items-center gap-3 border-t border-white/5 pt-3"
          >
            <input
              type="text"
              aria-label="Ask a question about the current meeting"
              placeholder={
                activeMeeting
                  ? 'Ask a question about the current meeting...'
                  : 'Join or start a meeting to ask meeting questions...'
              }
              value={input}
              onChange={(e) => setInput(e.target.value)}
              disabled={isSending || !activeMeeting}
              className="flex-1 bg-slate-900/40 border border-white/10 rounded-xl px-4 py-3 text-xs text-white placeholder-gray-500 focus:outline-none focus:border-brand-purple focus:ring-1 focus:ring-brand-purple transition-all duration-200 disabled:opacity-50"
            />

            <Button
              type="submit"
              aria-label="Send question"
              disabled={isSending || !activeMeeting || !input.trim()}
              className="px-4 py-3 shrink-0"
            >
              <Send size={14} />
            </Button>
          </form>
        </div>
      </div>
    </div>
  )
}
