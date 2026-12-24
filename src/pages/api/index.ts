import type { NextApiRequest, NextApiResponse } from 'next'

import apiConfig from '../../../config/api.config'
import siteConfig from '../../../config/site.config'
import { compareHashedToken } from '../../utils/protectedRouteHandler'
import {
  B2HttpError,
  buildCdnDownloadUrl,
  downloadB2TextFile,
  getMissingB2ConfigKeys,
  isB2Configured,
  isHiddenSystemFile,
  normalizeCleanPath,
  resolveB2Path,
} from '../../utils/b2Client'
import { runCorsMiddleware } from './raw'

/**
 * Match protected routes in site config (case-sensitive for Backblaze B2)
 * and return the path to the required .password file.
 */
export function getAuthTokenPath(cleanPath: string): string {
  const pathWithSlash = cleanPath === '/' ? '/' : `${cleanPath}/`
  const protectedRoutes = (siteConfig.protectedRoutes || []) as string[]

  for (const rawRoute of protectedRoutes) {
    if (typeof rawRoute !== 'string' || !rawRoute.trim()) continue
    const normalizedRoute = normalizeCleanPath(rawRoute)
    if (!normalizedRoute) continue

    const routeWithSlash = normalizedRoute === '/' ? '/' : `${normalizedRoute}/`
    if (pathWithSlash.startsWith(routeWithSlash)) {
      return normalizedRoute === '/' ? '/.password' : `${normalizedRoute}/.password`
    }
  }
  return ''
}

export function isProtectedPath(cleanPath: string): boolean {
  return getAuthTokenPath(cleanPath) !== ''
}

/**
 * Validate protected route access against the .password object stored in B2.
 */
export async function checkAuthRoute(
  cleanPath: string,
  odTokenHeader: string
): Promise<{ code: 200 | 401 | 404 | 500; message: string }> {
  const authTokenPath = getAuthTokenPath(cleanPath)
  if (authTokenPath === '') {
    return { code: 200, message: '' }
  }

  try {
    const dotPassword = await downloadB2TextFile(authTokenPath)
    if (!odTokenHeader || !compareHashedToken({ odTokenHeader, dotPassword })) {
      return { code: 401, message: 'Password required.' }
    }
  } catch (error: any) {
    const status = error?.response?.status ?? error?.status
    if (status === 404) {
      return { code: 404, message: "You didn't set a password." }
    }
    console.error('[checkAuthRoute] Failed to verify protected route:', error?.message || error)
    return { code: 500, message: 'Internal server error.' }
  }

  return { code: 200, message: 'Authenticated.' }
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD')
    res.status(405).json({ error: 'Method not allowed.' })
    return
  }

  if (!isB2Configured()) {
    res.status(503).json({
      error: `Backblaze B2 is not configured. Missing env vars: ${getMissingB2ConfigKeys().join(', ')}`,
    })
    return
  }

  const { path = '/', raw = false, next = '', sort = '' } = req.query
  res.setHeader('Cache-Control', apiConfig.cacheControlHeader)

  if (path === '[...path]') {
    res.status(400).json({ error: 'No path specified.' })
    return
  }
  if (typeof path !== 'string') {
    res.status(400).json({ error: 'Path query invalid.' })
    return
  }
  const cleanPath = normalizeCleanPath(path)
  if (!cleanPath) {
    res.status(400).json({ error: 'Path query invalid.' })
    return
  }
  if (isHiddenSystemFile(cleanPath)) {
    res.status(403).json({ error: 'Access denied.' })
    return
  }
  if (typeof sort !== 'string' || typeof next !== 'string') {
    res.status(400).json({ error: 'Query parameters invalid.' })
    return
  }

  const odTokenHeader = (req.headers['od-protected-token'] as string) || ''
  const { code, message } = await checkAuthRoute(cleanPath, odTokenHeader)
  if (code !== 200) {
    res.setHeader('Cache-Control', 'no-cache')
    res.status(code).json({ error: message })
    return
  }
  const isProtected = message !== ''
  if (isProtected) {
    res.setHeader('Cache-Control', 'no-store')
  }

  // Legacy ?raw=true compatibility: redirect to Cloudflare CDN URL.
  if (raw && raw !== 'false') {
    await runCorsMiddleware(req, res)
    res.setHeader('Cache-Control', isProtected || apiConfig.enableSignedCdnForPublic ? 'no-store' : 'no-cache')
    try {
      const { url } = buildCdnDownloadUrl(cleanPath, { isProtected })
      res.redirect(302, url)
    } catch (error: any) {
      const status = error instanceof B2HttpError ? error.status : error?.response?.status ?? 500
      res.status(status).json({ error: error?.message || 'Internal server error.' })
    }
    return
  }

  try {
    const result = await resolveB2Path(cleanPath, {
      next: next || undefined,
      sort,
      isProtectedPath,
    })
    res.status(200).json(result)
  } catch (error: any) {
    const status = error instanceof B2HttpError ? error.status : error?.response?.status ?? 500
    const payload = error instanceof B2HttpError ? error.data : error?.response?.data ?? 'Internal server error.'
    res.status(status).json({ error: payload })
  }
}
