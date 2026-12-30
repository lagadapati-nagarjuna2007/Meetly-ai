import { BrowserRouter } from 'react-router-dom'
import { AuthProvider } from './context/AuthContext'
import { StreamVideoProvider } from './context/StreamVideoProvider'
import { MeetingProvider } from './context/MeetingContext'
import { ToastProvider } from './components/Toast'
import AppRoutes from './routes'
import './App.css'
import './Studio.css'

function App() {
  return (
    <BrowserRouter>
      <ToastProvider>
        <AuthProvider>
          <StreamVideoProvider>
            <MeetingProvider>
              <AppRoutes />
            </MeetingProvider>
          </StreamVideoProvider>
        </AuthProvider>
      </ToastProvider>
    </BrowserRouter>
  )
}

export default App
