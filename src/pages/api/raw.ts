import type { NextApiRequest, NextApiResponse } from 'next'
import Cors from 'cors'

import apiConfig from '../../../config/api.config'
import {
  B2HttpError,
  buildCdnDownloadUrl,
  downloadB2File,
  getB2FileMetadata,
  getMissingB2ConfigKeys,
  isB2Configured,
  isHiddenSystemFile,
  normalizeCleanPath,
} from '../../utils/b2Client'
import { checkAuthRoute } from '.'

// CORS middleware for raw links: https://nextjs.org/docs/api-routes/api-middlewares
export function runCorsMiddleware(req: NextApiRequest, res: NextApiResponse) {
  const cors = Cors({ methods: ['GET', 'HEAD'] })
  return new Promise((resolve, reject) => {
    cors(req, res, result => {
      if (result instanceof Error) {
        return reject(result)
      }
      return resolve(result)
    })
  })
}

const MAX_PROXY_BYTES = 4 * 1024 * 1024

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (!isB2Configured()) {
    res.status(503).json({
      error: `Backblaze B2 is not configured. Missing env vars: ${getMissingB2ConfigKeys().join(', ')}`,
    })
    return
  }

  const { path = '/', odpt = '', proxy = false } = req.query

  if (path === '[...path]') {
    res.status(400).json({ error: 'No path specified.' })
    return
  }
  if (typeof path !== 'string') {
    res.status(400).json({ error: 'Path query invalid.' })
    return
  }
  const cleanPath = normalizeCleanPath(path)
  if (!cleanPath || cleanPath === '/') {
    res.status(400).json({ error: 'Path query invalid.' })
    return
  }
  if (isHiddenSystemFile(cleanPath)) {
    res.status(403).json({ error: 'Access denied.' })
    return
  }

  const odTokenHeader = (req.headers['od-protected-token'] as string) || (typeof odpt === 'string' ? odpt : '')
  const { code, message } = await checkAuthRoute(cleanPath, odTokenHeader)
  if (code !== 200) {
    res.setHeader('Cache-Control', 'no-store')
    res.status(code).json({ error: message })
    return
  }
  const isProtected = message !== ''
  const useProxy = Boolean(proxy && proxy !== 'false')

  await runCorsMiddleware(req, res)

  try {
    // Only proxy raw content directly through Vercel for files smaller than 4 MB (Vercel body limit is 4.5 MB).
    if (useProxy) {
      const meta = await getB2FileMetadata(cleanPath)
      if (meta.size < MAX_PROXY_BYTES) {
        const upstream = await downloadB2File(cleanPath, 'stream')
        const safeHeaders: Record<string, string> = {
          'Cache-Control': isProtected ? 'no-store' : apiConfig.cacheControlHeader,
          'Content-Type': String(upstream.headers['content-type'] || meta.file.mimeType || 'application/octet-stream'),
        }
        if (upstream.headers['content-length']) {
          safeHeaders['Content-Length'] = String(upstream.headers['content-length'])
        }
        if (upstream.headers['x-bz-content-sha1']) {
          safeHeaders['X-Bz-Content-Sha1'] = String(upstream.headers['x-bz-content-sha1'])
        }
        if (upstream.headers['accept-ranges']) {
          safeHeaders['Accept-Ranges'] = String(upstream.headers['accept-ranges'])
        }
        res.writeHead(200, safeHeaders)
        upstream.data.pipe(res)
        return
      }
    }

    const { url, signed } = buildCdnDownloadUrl(cleanPath, { isProtected })
    // Never cache redirects containing short-lived signatures.
    res.setHeader('Cache-Control', signed ? 'no-store' : apiConfig.cacheControlHeader)
    res.redirect(302, url)
  } catch (error: any) {
    const status = error instanceof B2HttpError ? error.status : error?.response?.status ?? 500
    const payload = error instanceof B2HttpError ? error.data : error?.response?.data ?? 'Internal server error.'
    res.status(status).json({ error: payload })
  }
}
