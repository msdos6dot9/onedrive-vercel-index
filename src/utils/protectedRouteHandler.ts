import sha256 from 'crypto-js/sha256'
import siteConfig from '../../config/site.config'

// Hash password token with SHA256
function encryptToken(token: string): string {
  return sha256(token).toString()
}

// Fetch stored token from localStorage and encrypt with SHA256
export function getStoredToken(path: string): string | null {
  const matched = matchProtectedRoute(path)
  if (!matched) return null
  const storedToken = typeof window !== 'undefined' ? JSON.parse(localStorage.getItem(matched) as string) : ''
  return storedToken ? encryptToken(storedToken) : null
}

/**
 * Compares the hash of .password and od-protected-token header
 * @param odTokenHeader od-protected-token header (sha256 hashed token)
 * @param dotPassword non-hashed .password file
 * @returns whether the two hashes are the same
 */
export function compareHashedToken({
  odTokenHeader,
  dotPassword,
}: {
  odTokenHeader: string
  dotPassword: string
}): boolean {
  return encryptToken(dotPassword.trim()) === odTokenHeader
}

function encodeRouteForCompare(route: string): string {
  const clean = route.split(/[?#]/)[0].replace(/\/+$/, '')
  if (!clean || clean === '/') return '/'
  return clean
    .split('/')
    .map(p => {
      try {
        return encodeURIComponent(decodeURIComponent(p))
      } catch {
        return encodeURIComponent(p)
      }
    })
    .join('/')
}

/**
 * Match the specified route against predefined protected routes (case-sensitive with slash boundary).
 * @param route directory or file path
 * @returns matched protected route string, or empty string
 */
export function matchProtectedRoute(route: string): string {
  const protectedRoutes: string[] = siteConfig.protectedRoutes || []
  const routeEncoded = encodeRouteForCompare(route)
  const routeWithSlash = routeEncoded === '/' ? '/' : `${routeEncoded}/`

  for (const r of protectedRoutes) {
    if (!r || !r.trim()) continue
    const targetEncoded = encodeRouteForCompare(r)
    const targetWithSlash = targetEncoded === '/' ? '/' : `${targetEncoded}/`
    if (routeWithSlash.startsWith(targetWithSlash)) {
      return r
    }
  }
  return ''
}
