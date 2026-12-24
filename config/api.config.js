/**
 * Server-side configuration for Backblaze B2 Native API and Cloudflare CDN delivery.
 * Keep all secrets in environment variables (Vercel Project Settings / .env.local),
 * never commit credentials to this file.
 */
module.exports = {
  // Backblaze B2 Native API authorization endpoint.
  b2AuthApi: process.env.B2_AUTH_API || 'https://api.backblazeb2.com/b2api/v2/b2_authorize_account',

  // Application key credentials (minimum scope: listFiles + readFiles on target bucket).
  b2ApplicationKeyId: process.env.B2_APPLICATION_KEY_ID || '',
  b2ApplicationKey: process.env.B2_APPLICATION_KEY || '',

  // Target private bucket ID (required by b2_list_file_names) and bucket name (required by download URL).
  b2BucketId: process.env.B2_BUCKET_ID || '',
  b2BucketName: process.env.B2_BUCKET_NAME || '',

  // Public Cloudflare CDN base URL fronting the private B2 bucket (e.g. https://cdn.example.com).
  // No trailing slash.
  b2CdnBaseUrl: (process.env.B2_CDN_BASE_URL || '').replace(/\/+$/, ''),

  // Whether the CDN URL should include the bucket name prefix (false when Worker pins BUCKET_NAME).
  b2CdnIncludeBucketName: process.env.B2_CDN_INCLUDE_BUCKET_NAME === 'true',

  // Shared HMAC-SHA256 secret between Vercel and the Cloudflare Worker.
  // Used to sign short-lived URLs for protectedRoutes (or all paths if enabled below).
  b2CdnSigningSecret: process.env.B2_CDN_SIGNING_SECRET || '',

  // Force HMAC signing on public paths as well (default false per plan 1.A).
  enableSignedCdnForPublic: process.env.B2_SIGN_PUBLIC_PATHS === 'true',

  // Lifetime in seconds for HMAC-signed CDN URLs.
  b2UrlTtlSeconds: parseInt(process.env.B2_SIGNED_URL_TTL_SECONDS || '3600', 10),

  // B2 authorization tokens expire after 24h; cache slightly below that (23h).
  b2AuthTokenTtlSeconds: parseInt(process.env.B2_AUTH_TOKEN_TTL_SECONDS || '82800', 10),

  // In-memory / optional Redis search index cache TTL and safety cap.
  searchIndexTtlSeconds: parseInt(process.env.SEARCH_INDEX_TTL_SECONDS || '300', 10),
  searchIndexMaxItems: parseInt(process.env.SEARCH_INDEX_MAX_ITEMS || '25000', 10),

  // Aggregate virtual folder size, latest modified time, and direct child count
  // by reusing the cached full bucket index.
  enableFolderStats: process.env.B2_ENABLE_FOLDER_STATS !== 'false',

  // Cache-Control header for non-protected API responses on Vercel Edge.
  // https://vercel.com/docs/concepts/edge-network/caching
  cacheControlHeader: 'max-age=0, s-maxage=60, stale-while-revalidate',
}
