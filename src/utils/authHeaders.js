/**
 * Shared authentication headers helper for Meetly AI API requests.
 * Supports both Bearer token (sessionStorage) and cookie-based auth (credentials: 'include').
 */
export const getAuthHeaders = () => {
  const token =
    typeof window !== 'undefined' && typeof window.sessionStorage !== 'undefined'
      ? window.sessionStorage.getItem('meetly_auth_token')
      : null

  const headers = { 'Content-Type': 'application/json' }
  if (token) {
    headers['Authorization'] = `Bearer ${token}`
  }
  return headers
}
