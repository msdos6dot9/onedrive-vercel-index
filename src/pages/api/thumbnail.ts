import type { NextApiRequest, NextApiResponse } from 'next'

// Backblaze B2 does not generate server-side thumbnails.
export default function handler(_req: NextApiRequest, res: NextApiResponse) {
  res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=86400')
  res.status(404).json({ error: 'Thumbnails are not supported with Backblaze B2 storage.' })
}
