import crypto from 'crypto'
import { posix as pathPosix } from 'path'
import axios, { AxiosResponse } from 'axios'

import apiConfig from '../../config/api.config'
import siteConfig from '../../config/site.config'
import type { FileHashes, OdFileObject, OdFolderChildren, OdFolderObject, OdSearchResult } from '../types'
import { cacheDel, cacheGetJson, cacheSetJson } from './b2Cache'

interface B2AuthSession {
  authorizationToken: string
  apiUrl: string
  downloadUrl: string
  fetchedAt: number
}

interface B2FileItem {
  action: 'upload' | 'folder' | 'start' | 'hide'
  fileId?: string
  fileName: string
  contentLength?: number
  contentType?: string
  contentSha1?: string
  uploadTimestamp?: number
  fileInfo?: Record<string, string>
}

interface B2ListFilesResponse {
  files: B2FileItem[]
  nextFileName: string | null
}

interface CachedSearchEntry {
  id: string
  name: string
  path: string
  isFolder: boolean
  size?: number
  lastModifiedDateTime?: string
  mimeType?: string
}

interface FolderStat {
  size: number
  lastModifiedMillis: number
  childCount: number
}

interface CachedBucketIndex {
  entries: CachedSearchEntry[]
  folderStats: Record<string, FolderStat>
  truncated: boolean
}

const AUTH_CACHE_KEY = `${siteConfig.kvPrefix}b2_auth_session`
const BUCKET_INDEX_CACHE_PREFIX = `${siteConfig.kvPrefix}b2_bucket_index_v2:`

let inFlightAuth: Promise<B2AuthSession> | null = null
const inFlightBucketIndex = new Map<string, Promise<CachedBucketIndex | null>>()

export class B2HttpError extends Error {
  status: number
  data: any

  constructor(status: number, message: string, data?: any) {
    super(message)
    this.name = 'B2HttpError'
    this.status = status
    this.data = data ?? { error: message }
  }
}

export function isB2Configured(): boolean {
  return Boolean(
    apiConfig.b2ApplicationKeyId &&
      apiConfig.b2ApplicationKey &&
      apiConfig.b2BucketId &&
      apiConfig.b2BucketName &&
      apiConfig.b2CdnBaseUrl
  )
}

export function getMissingB2ConfigKeys(): string[] {
  const missing: string[] = []
  if (!apiConfig.b2ApplicationKeyId) missing.push('B2_APPLICATION_KEY_ID')
  if (!apiConfig.b2ApplicationKey) missing.push('B2_APPLICATION_KEY')
  if (!apiConfig.b2BucketId) missing.push('B2_BUCKET_ID')
  if (!apiConfig.b2BucketName) missing.push('B2_BUCKET_NAME')
  if (!apiConfig.b2CdnBaseUrl) missing.push('B2_CDN_BASE_URL')
  return missing
}

/**
 * RFC 3986 percent-encoding (also encodes ! ' ( ) * which encodeURIComponent leaves unescaped).
 */
export function encodeRFC3986(segment: string): string {
  return encodeURIComponent(segment).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
}

export function encodeObjectKey(objectKey: string): string {
  return objectKey
    .split('/')
    .filter(seg => seg.length > 0)
    .map(encodeRFC3986)
    .join('/')
}

/**
 * Validate and normalize a user-supplied path into a clean POSIX path starting with '/'
 * without trailing slash (except root '/'). Rejects null bytes and traversal segments.
 */
export function normalizeCleanPath(rawPath: string): string | null {
  if (typeof rawPath !== 'string' || rawPath.includes('\0') || rawPath.includes('\\')) {
    return null
  }
  const rawSegments = rawPath.split('/')
  if (rawSegments.some(seg => seg === '..')) {
    return null
  }
  const normalized = pathPosix.resolve('/', pathPosix.normalize(rawPath)).replace(/\/+$/, '')
  return normalized === '' ? '/' : normalized
}

/**
 * Block direct exposure of system/control files such as .password and .bzEmpty.
 */
export function isHiddenSystemFile(cleanPath: string): boolean {
  return cleanPath.split('/').some(seg => seg.toLowerCase() === '.password' || seg === '.bzEmpty')
}

export function getBasePrefix(): string {
  const normalized = pathPosix.resolve('/', siteConfig.baseDirectory).replace(/^\/+|\/+$/g, '')
  return normalized
}

export function toObjectKey(cleanPath: string): string {
  const basePrefix = getBasePrefix()
  const rel = cleanPath.replace(/^\/+|\/+$/g, '')
  if (!basePrefix) return rel
  if (!rel) return basePrefix
  return `${basePrefix}/${rel}`
}

export function toFolderPrefix(cleanPath: string): string {
  const key = toObjectKey(cleanPath)
  return key ? `${key}/` : ''
}

export function toRelativePath(objectKey: string): string {
  const basePrefix = getBasePrefix()
  const cleanKey = objectKey.replace(/\/+$/, '')
  let rel = cleanKey
  if (basePrefix) {
    if (cleanKey === basePrefix) {
      return '/'
    }
    const prefixWithSlash = `${basePrefix}/`
    if (cleanKey.startsWith(prefixWithSlash)) {
      rel = cleanKey.slice(prefixWithSlash.length)
    }
  }
  return rel ? `/${rel}` : '/'
}

function encodeRelativePathForUrl(relPath: string): string {
  return relPath
    .split('/')
    .map(seg => encodeURIComponent(seg))
    .join('/')
}

export function parseModifiedDateTime(item: B2FileItem): string | undefined {
  const srcMillisRaw = item.fileInfo?.src_last_modified_millis
  if (srcMillisRaw !== undefined) {
    const srcMillis = Number(srcMillisRaw)
    if (Number.isFinite(srcMillis) && srcMillis > 0) {
      return new Date(srcMillis).toISOString()
    }
  }
  if (typeof item.uploadTimestamp === 'number' && Number.isFinite(item.uploadTimestamp) && item.uploadTimestamp > 0) {
    return new Date(item.uploadTimestamp).toISOString()
  }
  return undefined
}

export function parseB2Hashes(item: B2FileItem): FileHashes {
  const hashes: FileHashes = {}
  const rawSha1 = item.contentSha1
  if (!rawSha1 || rawSha1 === 'none') {
    hashes.sha1Status = 'none'
  } else if (rawSha1.startsWith('unverified:')) {
    hashes.sha1Hash = rawSha1.slice('unverified:'.length)
    hashes.sha1Status = 'unverified'
  } else {
    hashes.sha1Hash = rawSha1
    hashes.sha1Status = 'verified'
  }

  const sha256 = item.fileInfo?.src_sha256 || item.fileInfo?.sha256
  if (sha256) {
    hashes.sha256Hash = sha256
  }
  const md5 = item.fileInfo?.src_md5 || item.fileInfo?.md5
  if (md5) {
    hashes.md5Hash = md5
  }
  return hashes
}

function mapFileItem(item: B2FileItem): OdFileObject {
  const cleanKey = item.fileName.replace(/\/+$/, '')
  const relPath = toRelativePath(cleanKey)
  return {
    id: relPath,
    name: pathPosix.basename(cleanKey),
    size: item.contentLength ?? 0,
    lastModifiedDateTime: parseModifiedDateTime(item),
    file: {
      mimeType: item.contentType || 'application/octet-stream',
      hashes: parseB2Hashes(item),
    },
  }
}

function mapFolderEntry(item: B2FileItem): OdFolderChildren {
  if (item.action === 'folder') {
    const cleanKey = item.fileName.replace(/\/+$/, '')
    const relPath = toRelativePath(cleanKey)
    return {
      id: relPath,
      name: pathPosix.basename(cleanKey),
      folder: {},
    }
  }
  return mapFileItem(item)
}

function sortChildren(items: OdFolderChildren[], sortParam: string): OdFolderChildren[] {
  if (!sortParam) return items
  const parts = sortParam.trim().split(/\s+/)
  const field = parts[0]
  const desc = parts[1]?.toLowerCase() === 'desc'
  const factor = desc ? -1 : 1

  return [...items].sort((a, b) => {
    const aIsFolder = Boolean(a.folder)
    const bIsFolder = Boolean(b.folder)
    if (aIsFolder !== bIsFolder) return aIsFolder ? -1 : 1

    switch (field) {
      case 'size':
        return ((a.size ?? 0) - (b.size ?? 0)) * factor
      case 'lastModifiedDateTime':
        return (a.lastModifiedDateTime ?? '').localeCompare(b.lastModifiedDateTime ?? '') * factor
      case 'name':
      default:
        return a.name.localeCompare(b.name) * factor
    }
  })
}

async function authorizeB2(forceRefresh = false): Promise<B2AuthSession> {
  if (!forceRefresh) {
    const cached = await cacheGetJson<B2AuthSession>(AUTH_CACHE_KEY)
    if (cached && cached.authorizationToken && cached.apiUrl && cached.downloadUrl) {
      return cached
    }
  }

  if (inFlightAuth && !forceRefresh) {
    return inFlightAuth
  }

  inFlightAuth = (async () => {
    const basic = Buffer.from(`${apiConfig.b2ApplicationKeyId}:${apiConfig.b2ApplicationKey}`).toString('base64')
    const resp = await axios.get(apiConfig.b2AuthApi, {
      headers: { Authorization: `Basic ${basic}` },
      timeout: 10000,
    })

    const { authorizationToken, apiUrl, downloadUrl } = resp.data || {}
    if (!authorizationToken || !apiUrl || !downloadUrl) {
      throw new B2HttpError(500, 'Invalid response from B2 authorization API.')
    }

    const session: B2AuthSession = {
      authorizationToken,
      apiUrl: String(apiUrl).replace(/\/+$/, ''),
      downloadUrl: String(downloadUrl).replace(/\/+$/, ''),
      fetchedAt: Date.now(),
    }
    await cacheSetJson(AUTH_CACHE_KEY, session, apiConfig.b2AuthTokenTtlSeconds)
    return session
  })()

  try {
    return await inFlightAuth
  } finally {
    inFlightAuth = null
  }
}

async function withB2AuthRetry<T>(fn: (session: B2AuthSession) => Promise<T>): Promise<T> {
  const session = await authorizeB2(false)
  try {
    return await fn(session)
  } catch (err: any) {
    const status = err?.response?.status ?? err?.status
    if (status === 401) {
      await cacheDel(AUTH_CACHE_KEY)
      const freshSession = await authorizeB2(true)
      return await fn(freshSession)
    }
    throw err
  }
}

async function b2ListFileNames(params: {
  prefix: string
  delimiter?: string
  startFileName?: string
  maxFileCount: number
}): Promise<B2ListFilesResponse> {
  const maxFileCount = Math.max(1, Math.min(1000, params.maxFileCount))
  return withB2AuthRetry(async session => {
    const body: Record<string, any> = {
      bucketId: apiConfig.b2BucketId,
      prefix: params.prefix,
      maxFileCount,
    }
    if (params.delimiter) body.delimiter = params.delimiter
    if (params.startFileName) body.startFileName = params.startFileName

    const { data } = await axios.post<B2ListFilesResponse>(`${session.apiUrl}/b2api/v2/b2_list_file_names`, body, {
      headers: { Authorization: session.authorizationToken },
      timeout: 15000,
    })
    return data
  })
}

async function listFolderPage(
  prefix: string,
  startFileName: string | undefined,
  maxItems: number,
  sort: string,
  isProtectedPath?: (cleanPath: string) => boolean
): Promise<{ folder: OdFolderObject; next?: string; rawCount: number }> {
  const [data, bucketIndex] = await Promise.all([
    b2ListFileNames({
      prefix,
      delimiter: '/',
      startFileName: startFileName || undefined,
      maxFileCount: maxItems,
    }),
    apiConfig.enableFolderStats ? fetchAndCacheBucketIndex() : Promise.resolve(null),
  ])

  const rawFiles = data.files ?? []
  const visibleItems: OdFolderChildren[] = []

  for (const item of rawFiles) {
    if (item.action !== 'upload' && item.action !== 'folder') continue
    const baseName = pathPosix.basename(item.fileName.replace(/\/+$/, ''))
    if (baseName.toLowerCase() === '.password' || baseName === '.bzEmpty') continue
    const entry = mapFolderEntry(item)
    if (item.action === 'folder' && bucketIndex && !bucketIndex.truncated) {
      const cleanKey = item.fileName.replace(/\/+$/, '')
      const relPath = toRelativePath(cleanKey)
      if (!isProtectedPath || !isProtectedPath(relPath)) {
        const stat = bucketIndex.folderStats[relPath]
        if (stat) {
          entry.size = stat.size
          entry.lastModifiedDateTime =
            stat.lastModifiedMillis > 0 ? new Date(stat.lastModifiedMillis).toISOString() : undefined
          entry.folder = { childCount: stat.childCount }
        }
      }
    }
    visibleItems.push(entry)
  }

  const sorted = sortChildren(visibleItems, sort)
  const folder: OdFolderObject = {
    value: sorted,
  }

  return {
    folder,
    next: data.nextFileName || undefined,
    rawCount: rawFiles.length,
  }
}

export async function resolveB2Path(
  cleanPath: string,
  options: { next?: string; sort?: string; isProtectedPath?: (cleanPath: string) => boolean } = {}
): Promise<{ file?: OdFileObject; folder?: OdFolderObject; next?: string }> {
  const maxItems = Math.max(1, Math.min(1000, siteConfig.maxItems || 200))
  const sort = options.sort || ''

  if (cleanPath === '/') {
    const result = await listFolderPage(toFolderPrefix('/'), options.next, maxItems, sort, options.isProtectedPath)
    return result.next ? { folder: result.folder, next: result.next } : { folder: result.folder }
  }

  if (options.next) {
    const result = await listFolderPage(
      toFolderPrefix(cleanPath),
      options.next,
      maxItems,
      sort,
      options.isProtectedPath
    )
    return result.next ? { folder: result.folder, next: result.next } : { folder: result.folder }
  }

  const objectKey = toObjectKey(cleanPath)

  // Check exact file match first to avoid prefix collision (e.g. "foo" vs "foo-bar" vs "foo/").
  const exactRes = await b2ListFileNames({
    prefix: objectKey,
    maxFileCount: 1,
  })
  const first = exactRes.files?.[0]
  if (first && first.action === 'upload' && first.fileName === objectKey) {
    return { file: mapFileItem(first) }
  }

  // Otherwise probe virtual folder prefix ending with '/'.
  const folderRes = await listFolderPage(
    `${objectKey}/`,
    undefined,
    maxItems,
    sort,
    options.isProtectedPath
  )
  if (folderRes.rawCount === 0) {
    throw new B2HttpError(404, 'File or folder not found.')
  }
  return folderRes.next ? { folder: folderRes.folder, next: folderRes.next } : { folder: folderRes.folder }
}

export async function getB2FileMetadata(cleanPath: string): Promise<OdFileObject> {
  const objectKey = toObjectKey(cleanPath)
  const exactRes = await b2ListFileNames({
    prefix: objectKey,
    maxFileCount: 1,
  })
  const first = exactRes.files?.[0]
  if (!first || first.action !== 'upload' || first.fileName !== objectKey) {
    throw new B2HttpError(404, 'File not found.')
  }
  return mapFileItem(first)
}

export async function downloadB2File(
  cleanPath: string,
  responseType: 'text' | 'stream'
): Promise<AxiosResponse<any>> {
  const objectKey = toObjectKey(cleanPath)
  return withB2AuthRetry(async session => {
    const url = `${session.downloadUrl}/file/${encodeRFC3986(apiConfig.b2BucketName)}/${encodeObjectKey(objectKey)}`
    return axios.get(url, {
      headers: { Authorization: session.authorizationToken },
      responseType,
      timeout: 30000,
      // Prevent axios from auto-parsing numeric or JSON .password files into non-string values.
      ...(responseType === 'text' ? { transformResponse: [data => data] } : {}),
    })
  })
}

export async function downloadB2TextFile(cleanPath: string): Promise<string> {
  const resp = await downloadB2File(cleanPath, 'text')
  return typeof resp.data === 'string' ? resp.data : String(resp.data ?? '')
}

function buildCanonicalCdnPath(cleanPath: string): string {
  const objectKey = toObjectKey(cleanPath)
  const encodedKey = encodeObjectKey(objectKey)
  if (apiConfig.b2CdnIncludeBucketName) {
    return `/${encodeRFC3986(apiConfig.b2BucketName)}/${encodedKey}`
  }
  return `/${encodedKey}`
}

function toBase64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function signCdnPath(canonicalPath: string, exp: number, secret: string): string {
  const payload = `${canonicalPath}\n${exp}`
  const digest = crypto.createHmac('sha256', secret).update(payload).digest()
  return toBase64Url(digest)
}

export function buildCdnDownloadUrl(
  cleanPath: string,
  options: { isProtected: boolean; nowSeconds?: number }
): { url: string; signed: boolean } {
  const canonicalPath = buildCanonicalCdnPath(cleanPath)
  const shouldSign = options.isProtected || apiConfig.enableSignedCdnForPublic

  if (!shouldSign) {
    return { url: `${apiConfig.b2CdnBaseUrl}${canonicalPath}`, signed: false }
  }

  if (!apiConfig.b2CdnSigningSecret) {
    throw new B2HttpError(500, 'B2_CDN_SIGNING_SECRET is required to serve signed CDN URLs.')
  }

  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000)
  const exp = now + Math.max(10, apiConfig.b2UrlTtlSeconds)
  const sig = signCdnPath(canonicalPath, exp, apiConfig.b2CdnSigningSecret)
  return {
    url: `${apiConfig.b2CdnBaseUrl}${canonicalPath}?exp=${exp}&sig=${sig}`,
    signed: true,
  }
}

export function aggregateBucketIndexFromFiles(items: B2FileItem[]): CachedBucketIndex {
  const entries: CachedSearchEntry[] = []
  const folderStats: Record<string, FolderStat> = {}
  const directChildren = new Map<string, Set<string>>()
  const seenFolders = new Set<string>()

  const ensureFolderStat = (folderPath: string) => {
    if (!folderStats[folderPath]) {
      folderStats[folderPath] = { size: 0, lastModifiedMillis: 0, childCount: 0 }
    }
  }

  const addDirectChild = (parentPath: string, childName: string) => {
    let children = directChildren.get(parentPath)
    if (!children) {
      children = new Set<string>()
      directChildren.set(parentPath, children)
    }
    children.add(childName)
  }

  for (const item of items) {
    if (item.action !== 'upload') continue
    const relPath = toRelativePath(item.fileName)
    if (isHiddenSystemFile(relPath)) continue

    const segments = relPath.split('/').filter(Boolean)
    const modifiedMillis = parseModifiedMillis(item)
    const size = Number.isFinite(item.contentLength) ? Math.max(0, item.contentLength ?? 0) : 0

    for (let i = 0; i < segments.length; i++) {
      const parentPath = i === 0 ? '/' : `/${segments.slice(0, i).join('/')}`
      addDirectChild(parentPath, segments[i])

      if (i > 0) {
        const folderPath = `/${segments.slice(0, i).join('/')}`
        ensureFolderStat(folderPath)
        const stat = folderStats[folderPath]
        stat.size += size
        stat.lastModifiedMillis = Math.max(stat.lastModifiedMillis, modifiedMillis)
      }
    }

    let current = ''
    for (let i = 0; i < segments.length - 1; i++) {
      current += `/${segments[i]}`
      if (!seenFolders.has(current)) {
        seenFolders.add(current)
        entries.push({
          id: current,
          name: segments[i],
          path: current,
          isFolder: true,
        })
      }
    }

    entries.push({
      id: relPath,
      name: pathPosix.basename(item.fileName),
      path: relPath,
      isFolder: false,
      size,
      lastModifiedDateTime: parseModifiedDateTime(item),
      mimeType: item.contentType || 'application/octet-stream',
    })
  }

  for (const [parentPath, children] of directChildren) {
    ensureFolderStat(parentPath)
    folderStats[parentPath].childCount = children.size
  }

  return { entries, folderStats, truncated: false }
}

function parseModifiedMillis(item: B2FileItem): number {
  const srcMillisRaw = item.fileInfo?.src_last_modified_millis
  if (srcMillisRaw !== undefined) {
    const srcMillis = Number(srcMillisRaw)
    if (Number.isFinite(srcMillis) && srcMillis > 0) return srcMillis
  }
  return typeof item.uploadTimestamp === 'number' &&
    Number.isFinite(item.uploadTimestamp) &&
    item.uploadTimestamp > 0
    ? item.uploadTimestamp
    : 0
}

async function fetchAndCacheBucketIndex(): Promise<CachedBucketIndex | null> {
  const basePrefix = getBasePrefix()
  const prefix = basePrefix ? `${basePrefix}/` : ''
  const cacheKey = `${BUCKET_INDEX_CACHE_PREFIX}${prefix || 'root'}`

  const cached = await cacheGetJson<CachedBucketIndex>(cacheKey)
  if (cached) {
    return cached
  }

  const existing = inFlightBucketIndex.get(cacheKey)
  if (existing) {
    return existing
  }

  const task = (async () => {
    const items: B2FileItem[] = []
    let startFileName: string | undefined
    const maxItems = Math.max(1000, apiConfig.searchIndexMaxItems || 25000)
    let truncated = false

    try {
      while (items.length < maxItems) {
        const page = await b2ListFileNames({
          prefix,
          startFileName,
          maxFileCount: 1000,
        })

        for (const item of page.files ?? []) {
          if (item.action !== 'upload') continue
          const relPath = toRelativePath(item.fileName)
          if (isHiddenSystemFile(relPath)) continue
          items.push(item)
          if (items.length >= maxItems) break
        }

        if (!page.nextFileName) break
        if (items.length >= maxItems) {
          truncated = true
          break
        }
        startFileName = page.nextFileName
      }

      const index = aggregateBucketIndexFromFiles(items)
      index.truncated = truncated
      if (!truncated) {
        await cacheSetJson(cacheKey, index, apiConfig.searchIndexTtlSeconds)
      }
      return index
    } catch (error: any) {
      console.warn('[b2Client] Failed to build folder index; continuing without folder stats:', error?.message || error)
      return null
    }
  })()

  inFlightBucketIndex.set(cacheKey, task)
  try {
    return await task
  } finally {
    inFlightBucketIndex.delete(cacheKey)
  }
}

export async function searchB2Items(
  rawQuery: string,
  isProtectedPath: (cleanPath: string) => boolean
): Promise<OdSearchResult> {
  const query = rawQuery.trim().toLowerCase()
  if (!query) return []

  const index = await fetchAndCacheBucketIndex()
  if (!index) return []
  const limit = Math.max(1, siteConfig.maxItems || 200)
  const matches: OdSearchResult = []

  for (const entry of index.entries) {
    if (!entry.name.toLowerCase().includes(query)) continue
    if (isProtectedPath(entry.path)) continue

    matches.push({
      id: entry.id,
      name: entry.name,
      path: encodeRelativePathForUrl(entry.path),
      size: entry.size,
      lastModifiedDateTime: entry.lastModifiedDateTime,
      ...(entry.isFolder ? { folder: {} } : { file: { mimeType: entry.mimeType || 'application/octet-stream' } }),
    })

    if (matches.length >= limit) break
  }

  return matches
}
