import { useState, useRef, useEffect, useCallback } from 'react'
import { Send, Bot, User, HelpCircle, Loader2, Sparkles, AlertCircle, RefreshCw, Trash2 } from 'lucide-react'
import Button from '../components/Button'
import { useAuth } from '../context/AuthContext'

const SUGGESTIONS = [
  'Draft an agenda for a 45-minute sprint planning meeting',
  'How do I structure effective action items after a project review?',
  'What are best practices to increase participant engagement in remote meetings?',
  'Draft a polite follow-up email summarizing key meeting outcomes'
]

/**
 * Safely parse and render basic Markdown (bold, italic, lists, inline code)
 * into safe React nodes without using dangerouslySetInnerHTML.
 */
const renderFormattedContent = (text) => {
  if (!text) return null

  const lines = text.split('\n')
  const elements = []
  let currentList = null // { type: 'ul' | 'ol', items: [] }

  const flushList = () => {
    if (currentList) {
      if (currentList.type === 'ul') {
        elements.push(
          <ul key={`ul-${elements.length}`} className="list-disc list-inside space-y-1 my-1.5 text-left text-gray-200">
            {currentList.items.map((item, idx) => (
              <li key={idx} className="break-words leading-relaxed pl-1">
                {parseInlineFormatting(item)}
              </li>
            ))}
          </ul>
        )
      } else {
        elements.push(
          <ol key={`ol-${elements.length}`} className="list-decimal list-inside space-y-1 my-1.5 text-left text-gray-200">
            {currentList.items.map((item, idx) => (
              <li key={idx} className="break-words leading-relaxed pl-1">
                {parseInlineFormatting(item)}
              </li>
            ))}
          </ol>
        )
      }
      currentList = null
    }
  }

  const parseInlineFormatting = (lineText) => {
    const regex = /(\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`)/g
    const parts = lineText.split(regex)

    return parts.map((part, pIdx) => {
      if (!part) return null

      if (part.startsWith('**') && part.endsWith('**') && part.length >= 4) {
        return (
          <strong key={pIdx} className="font-semibold text-white">
            {part.slice(2, -2)}
          </strong>
        )
      }
      if (part.startsWith('*') && part.endsWith('*') && part.length >= 2) {
        return (
          <em key={pIdx} className="italic text-gray-300">
            {part.slice(1, -1)}
          </em>
        )
      }
      if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) {
        return (
          <code key={pIdx} className="px-1.5 py-0.5 rounded bg-black/40 text-brand-purple font-mono text-[11px] border border-white/10">
            {part.slice(1, -1)}
          </code>
        )
      }
      return <span key={pIdx}>{part}</span>
    })
  }

  lines.forEach((line, idx) => {
    const trimmed = line.trim()

    // Bulleted list item (- or *)
    if (/^[-*]\s+/.test(trimmed)) {
      const itemContent = trimmed.replace(/^[-*]\s+/, '')
      if (!currentList || currentList.type !== 'ul') {
        flushList()
        currentList = { type: 'ul', items: [itemContent] }
      } else {
        currentList.items.push(itemContent)
      }
      return
    }

    // Numbered list item (e.g. 1. )
    if (/^\d+\.\s+/.test(trimmed)) {
      const itemContent = trimmed.replace(/^\d+\.\s+/, '')
      if (!currentList || currentList.type !== 'ol') {
        flushList()
        currentList = { type: 'ol', items: [itemContent] }
      } else {
        currentList.items.push(itemContent)
      }
      return
    }

    // Regular line: flush any pending list first
    flushList()

    if (!trimmed) {
      elements.push(<div key={`spacer-${idx}`} className="h-2" />)
    } else {
      elements.push(
        <p key={`p-${idx}`} className="leading-relaxed break-words">
          {parseInlineFormatting(line)}
        </p>
      )
    }
  })

  flushList()
  return elements
}

export default function AIAssistant() {
  const { user } = useAuth()
  const userName = user?.name || user?.full_name || (user?.email ? user.email.split('@')[0] : 'there')

  const buildInitialMessage = useCallback((name) => ({
    sender: 'bot',
    text: `Hello ${name}! I am your Meetly AI Assistant powered by Groq. How can I help you plan, summarize, or optimize your meetings today?`,
    timestamp: new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })
  }), [])

  const [messages, setMessages] = useState(() => [buildInitialMessage(userName)])
  const [input, setInput] = useState('')
  const [isLoading, setIsLoading] = useState(false)
  const [error, setError] = useState(null)
  const [lastQuery, setLastQuery] = useState('')

  const messagesEndRef = useRef(null)
  const inputRef = useRef(null)

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages, isLoading])

  const handleSend = async (textToSend) => {
    const query = (textToSend || input).trim()
    if (!query || isLoading) return

    setError(null)
    setLastQuery(query)

    const userMessage = {
      sender: 'user',
      text: query,
      timestamp: new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })
    }

    const updatedMessages = [...messages, userMessage]
    setMessages(updatedMessages)
    setInput('')
    setIsLoading(true)

    const token = typeof window !== 'undefined' ? sessionStorage.getItem('meetly_auth_token') : null
    const apiUrl = import.meta.env.VITE_API_URL || 'http://localhost:5000'

    try {
      const response = await fetch(`${apiUrl}/api/ai-assistant/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { 'Authorization': `Bearer ${token}` } : {})
        },
        credentials: 'include',
        body: JSON.stringify({
          question: query,
          messages: updatedMessages.map(m => ({
            sender: m.sender,
            text: m.text
          }))
        })
      })

      const data = await response.json()

      if (!response.ok || !data.success) {
        throw new Error(data.message || 'Failed to receive response from AI Assistant.')
      }

      const botMessage = {
        sender: 'bot',
        text: data.answer || 'I could not generate an answer at this moment.',
        timestamp: new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })
      }

      setMessages(prev => [...prev, botMessage])
    } catch (err) {
      console.error('[AI Assistant Client Error]:', err)
      setError(err.message || 'An error occurred while connecting to the AI service.')
    } finally {
      setIsLoading(false)
      inputRef.current?.focus()
    }
  }

  const handleRetry = () => {
    if (lastQuery) {
      handleSend(lastQuery)
    }
  }

  const handleClearChat = () => {
    setError(null)
    setLastQuery('')
    setInput('')
    setMessages([buildInitialMessage(userName)])
  }

  return (
    <div className="flex flex-col gap-6 w-full text-left h-full">
      {/* Title */}
      <div>
        <h1 className="text-2xl font-bold text-white tracking-wide mb-1">AI Meeting Assistant</h1>
        <p className="text-xs text-gray-400">
          Ask questions, plan agendas, and generate insights powered by Groq AI.
        </p>
      </div>

      {/* Main chat layout */}
      <div className="grid grid-cols-1 lg:grid-cols-4 gap-6 flex-1 h-[540px] items-stretch">

        {/* Left Suggestions Sidepane */}
        <div className="lg:col-span-1 bg-white/2 border border-white/5 rounded-2xl p-5 flex flex-col justify-between gap-4">
          <div className="flex flex-col gap-3.5">
            <span className="text-[10px] font-bold text-gray-400 uppercase tracking-widest pl-1 flex items-center gap-1.5">
              <HelpCircle size={13} className="text-brand-purple" />
              <span>Suggested Prompts</span>
            </span>

            <div className="flex flex-col gap-2.5">
              {SUGGESTIONS.map((sug, idx) => (
                <button
                  key={idx}
                  onClick={() => handleSend(sug)}
                  disabled={isLoading}
                  className="text-left p-3 bg-white/2 hover:bg-brand-purple/10 border border-white/5 hover:border-brand-purple/30 rounded-xl text-xs text-gray-300 hover:text-white transition-all duration-200 cursor-pointer font-medium leading-normal disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {sug}
                </button>
              ))}
            </div>
          </div>

          {/* Model info & Reset action */}
          <div className="pt-3 border-t border-white/5 flex flex-col gap-2.5">
            <div className="flex items-center justify-between text-[11px] text-gray-400 px-1">
              <span className="flex items-center gap-1.5">
                <Sparkles size={12} className="text-brand-purple" />
                <span className="font-semibold text-gray-300">Model:</span>
              </span>
              <span className="px-1.5 py-0.5 rounded bg-brand-purple/15 text-brand-purple text-[10px] font-mono font-medium border border-brand-purple/20">
                gpt-oss-120b
              </span>
            </div>

            <button
              onClick={handleClearChat}
              disabled={isLoading && messages.length <= 1}
              className="flex items-center justify-center gap-1.5 py-2 px-3 rounded-xl border border-white/5 bg-white/2 hover:bg-white/5 text-gray-400 hover:text-gray-200 text-xs transition-colors cursor-pointer disabled:opacity-50"
            >
              <Trash2 size={12} />
              <span>Clear Chat</span>
            </button>
          </div>
        </div>

        {/* Right Chat Panel */}
        <div className="lg:col-span-3 bg-white/2 border border-white/5 rounded-2xl p-5 flex flex-col justify-between items-stretch gap-4">

          {/* Header Status Bar */}
          <div className="flex items-center justify-between border-b border-white/5 pb-3">
            <div className="flex items-center gap-2">
              <div className="w-6 h-6 rounded-lg bg-brand-purple/15 border border-brand-purple/30 flex items-center justify-center text-brand-purple">
                <Bot size={13} />
              </div>
              <div>
                <h2 className="text-xs font-semibold text-white">Meetly AI Assistant</h2>
                <span className="text-[10px] text-gray-400">Always active & ready to assist</span>
              </div>
            </div>

            <div className="flex items-center gap-1.5">
              <span className={`w-2 h-2 rounded-full ${isLoading ? 'bg-amber-400 animate-pulse' : 'bg-emerald-400'}`} />
              <span className="text-[10px] font-medium text-gray-400">
                {isLoading ? 'Generating response...' : 'Connected'}
              </span>
            </div>
          </div>

          {/* Messages list */}
          <div className="flex-1 overflow-y-auto pr-2 flex flex-col gap-4">
            {messages.length === 0 ? (
              <div className="flex flex-col items-center justify-center h-full text-center py-12 gap-3 text-gray-400">
                <div className="w-12 h-12 rounded-2xl bg-brand-purple/10 border border-brand-purple/20 flex items-center justify-center text-brand-purple mb-1">
                  <Sparkles size={22} />
                </div>
                <h3 className="text-sm font-semibold text-white">How can I assist your meetings today?</h3>
                <p className="text-xs text-gray-400 max-w-sm">
                  Select one of the suggested prompts on the left, or type a custom question below.
                </p>
              </div>
            ) : (
              messages.map((msg, idx) => (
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
                    className={`p-3.5 rounded-2xl text-xs leading-relaxed flex flex-col gap-1.5 ${
                      msg.sender === 'user'
                        ? 'bg-brand-blue text-white rounded-tr-none'
                        : 'bg-white/3 text-gray-200 border border-white/5 rounded-tl-none'
                    }`}
                  >
                    <div className="whitespace-pre-line">
                      {msg.sender === 'bot' ? renderFormattedContent(msg.text) : msg.text}
                    </div>
                    {msg.timestamp && (
                      <span className={`text-[9px] self-end mt-0.5 opacity-60 ${msg.sender === 'user' ? 'text-white/80' : 'text-gray-400'}`}>
                        {msg.timestamp}
                      </span>
                    )}
                  </div>
                </div>
              ))
            )}

            {/* Active Loading State */}
            {isLoading && (
              <div className="flex gap-3 max-w-[85%] self-start animate-pulse">
                <div className="w-8 h-8 rounded-full flex items-center justify-center shrink-0 border bg-brand-purple/15 border-brand-purple/30 text-brand-purple">
                  <Bot size={14} />
                </div>
                <div className="p-3.5 rounded-2xl text-xs bg-white/3 text-gray-300 border border-white/5 rounded-tl-none flex items-center gap-2">
                  <Loader2 size={13} className="animate-spin text-brand-purple" />
                  <span>Meetly AI is thinking...</span>
                </div>
              </div>
            )}

            {/* Error Notification Banner */}
            {error && (
              <div className="flex items-center justify-between p-3 rounded-xl bg-red-500/10 border border-red-500/20 text-xs text-red-300 gap-3">
                <div className="flex items-center gap-2">
                  <AlertCircle size={14} className="text-red-400 shrink-0" />
                  <span>{error}</span>
                </div>
                {lastQuery && (
                  <button
                    onClick={handleRetry}
                    className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-red-500/20 hover:bg-red-500/30 text-white font-medium text-[11px] transition-colors cursor-pointer shrink-0"
                  >
                    <RefreshCw size={11} />
                    <span>Retry</span>
                  </button>
                )}
              </div>
            )}

            <div ref={messagesEndRef} />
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
              ref={inputRef}
              type="text"
              placeholder="Ask me anything about your meetings..."
              value={input}
              disabled={isLoading}
              onChange={(e) => setInput(e.target.value)}
              className="flex-1 bg-slate-900/40 border border-white/10 rounded-xl px-4 py-3 text-xs text-white placeholder-gray-500 focus:outline-none focus:border-brand-purple focus:ring-1 focus:ring-brand-purple transition-all duration-200 disabled:opacity-50"
            />

            <Button
              type="submit"
              disabled={isLoading || !input.trim()}
              className="px-4 py-3 shrink-0"
            >
              {isLoading ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />}
            </Button>
          </form>
        </div>
      </div>
    </div>
  )
}
