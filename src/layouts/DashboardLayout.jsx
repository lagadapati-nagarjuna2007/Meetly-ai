import { useAuth } from '../context/AuthContext'
import { Navigate, Outlet } from 'react-router-dom'
import Sidebar from '../components/Sidebar'


export default function DashboardLayout() {
  const { user, isLoading } = useAuth()

  if (isLoading) {
    return (
      <div className="w-full h-screen bg-[#05060c] flex items-center justify-center">
        <div className="flex flex-col items-center gap-3">
          <div className="w-7 h-7 rounded-full border border-white/10 border-t-purple-500 animate-spin" />
          <span className="text-[10px] text-gray-500 font-bold uppercase tracking-widest">Restoring Session...</span>
        </div>
      </div>
    )
  }

  if (!user) {
    return <Navigate to="/login" replace />
  }

  return (
    <div className="workspace">
      {/* Sidebar Navigation */}
      <Sidebar />

      {/* Main Content Area */}
      <main className="desk">
        <div className="desk-content">
          <Outlet />
        </div>
      </main>
    </div>
  )
}
