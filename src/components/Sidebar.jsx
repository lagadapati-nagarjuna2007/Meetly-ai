import Brand from '../components/Brand'
import { NavLink, useLocation } from 'react-router-dom'
import { useAuth } from '../context/AuthContext'
import {
  Home,
  Menu, X, Sun,
  Clock,
  Sparkles,
  User,
  Settings,
  Moon,
  ChevronRight
} from 'lucide-react'
import { useState, useEffect } from 'react'

export default function Sidebar() {
  const { user } = useAuth()
  const { pathname } = useLocation()
  const [expanded, setExpanded] = useState(false)
  useEffect(() => { setExpanded(false) }, [pathname])
  const [darkMode, setDarkMode] = useState(() => {
    const saved = localStorage.getItem('darkMode')
    return saved !== 'false'
  })

  useEffect(() => {
    localStorage.setItem('darkMode', darkMode)
    if (darkMode) {
      document.documentElement.classList.add('dark')
      document.documentElement.classList.remove('light')
    } else {
      document.documentElement.classList.add('light')
      document.documentElement.classList.remove('dark')
    }
  }, [darkMode])

  const navItems = [
    { name: 'Home', path: '/', icon: Home },
    { name: 'History', path: '/history', icon: Clock },
    { name: 'AI Assistant', path: '/ai-assistant', icon: Sparkles },
    { name: 'Profile', path: '/profile', icon: User },
    { name: 'Settings', path: '/settings', icon: Settings },
  ]

  return (
    <aside className="rail" onKeyDown={e => { if (e.key === 'Escape') setExpanded(false) }}>
      <header>
        <Brand />
        <button aria-label="Navigation" aria-expanded={expanded} aria-controls="workspace-nav"
          onClick={() => setExpanded(!expanded)}>{expanded ? <X/> : <Menu/>}</button>
      </header>
      <div id="workspace-nav" className={expanded ? 'rail-body expanded' : 'rail-body'}>
        <nav>
          {navItems.map(({ name, path, icon: Icon }) => (
            <NavLink key={path} to={path} onClick={() => setExpanded(false)}>
              <Icon size={19}/>{name}
            </NavLink>
          ))}
        </nav>
        <button className="theme" onClick={() => setDarkMode(!darkMode)}>
          {darkMode ? <Sun size={18}/> : <Moon size={18}/>}
          {darkMode ? 'Use light mode' : 'Use dark mode'}
        </button>
        <NavLink className="account" to="/profile" onClick={() => setExpanded(false)}>
          {user.avatar ? <img src={user.avatar} alt=""/> : <b>{user.name?.[0]}</b>}
          <span className="truncate">{user.name}</span><ChevronRight size={16}/>
        </NavLink>
      </div>
    </aside>
  )
}
