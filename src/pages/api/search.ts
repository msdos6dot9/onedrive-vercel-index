import type { NextApiRequest, NextApiResponse } from 'next'

import apiConfig from '../../../config/api.config'
import { B2HttpError, getMissingB2ConfigKeys, isB2Configured, searchB2Items } from '../../utils/b2Client'
import { isProtectedPath } from '.'

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (!isB2Configured()) {
    res.status(503).json({
      error: `Backblaze B2 is not configured. Missing env vars: ${getMissingB2ConfigKeys().join(', ')}`,
    })
    return
  }

  const { q: searchQuery = '' } = req.query
  res.setHeader('Cache-Control', apiConfig.cacheControlHeader)

  if (typeof searchQuery !== 'string' || !searchQuery.trim()) {
    res.status(200).json([])
    return
  }

  try {
    // Filter out any item under protectedRoutes so unauthenticated search never leaks private names.
    const results = await searchB2Items(searchQuery, isProtectedPath)
    res.status(200).json(results)
  } catch (error: any) {
    const status = error instanceof B2HttpError ? error.status : error?.response?.status ?? 500
    const payload = error instanceof B2HttpError ? error.data : error?.response?.data ?? 'Internal server error.'
    res.status(status).json({ error: payload })
  }
}
