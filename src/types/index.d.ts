// API response object for /api/?path=<path_to_file_or_folder>, this may return either a file or a folder.
// Pagination is also declared here with the 'next' parameter.
export type OdAPIResponse = { file?: OdFileObject; folder?: OdFolderObject; next?: string }

export type FileHashes = {
  quickXorHash?: string
  sha1Hash?: string
  sha256Hash?: string
  md5Hash?: string
  sha1Status?: 'verified' | 'unverified' | 'none'
}

// A folder object mapped from Backblaze B2 b2_list_file_names (compatible with existing UI components).
export type OdFolderObject = {
  '@odata.count'?: number
  '@odata.context'?: string
  '@odata.nextLink'?: string
  value: Array<{
    id: string
    name: string
    size?: number
    lastModifiedDateTime?: string
    file?: { mimeType: string; hashes: FileHashes }
    folder?: { childCount?: number }
    image?: OdImageFile
    video?: OdVideoFile
  }>
}

export type OdFolderChildren = OdFolderObject['value'][number]

// A file object mapped from Backblaze B2 metadata.
export type OdFileObject = {
  '@odata.context'?: string
  name: string
  size: number
  id: string
  lastModifiedDateTime?: string
  file: { mimeType: string; hashes: FileHashes }
  image?: OdImageFile
  video?: OdVideoFile
}

export type OdImageFile = {
  width?: number
  height?: number
}

export type OdVideoFile = {
  width: number
  height: number
  duration: number
  bitrate: number
  frameRate: number
  audioBitsPerSample: number
  audioChannels: number
  audioFormat: string
  audioSamplesPerSecond: number
}

// API response object for /api/search/?q=<query>.
export type OdSearchResult = Array<{
  id: string
  name: string
  file?: { mimeType: string; hashes?: FileHashes }
  folder?: { childCount?: number }
  path: string
  size?: number
  lastModifiedDateTime?: string
  parentReference?: { id?: string; name?: string; path?: string }
}>
