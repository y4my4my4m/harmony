/** Media type a <video> is asked to play an HLS playlist as. */
const HLS_TYPE = 'application/vnd.apple.mpegurl'

/** Media types of an HLS playlist: PeerTube's, and the registered one. */
const HLS_MEDIA_TYPES = new Set(['application/x-mpegurl', 'application/vnd.apple.mpegurl'])

/**
 * HLS plays natively: WebKit. Chromium answers canPlayType 'maybe' for HLS and Chrome 155
 * fails the playlist (error 4); Firefox answers ''.
 */
export function nativeHls(): boolean {
  if (typeof document === 'undefined' || typeof navigator === 'undefined') return false
  if (/Chrom(e|ium)\/\d/.test(navigator.userAgent)) return false
  return document.createElement('video').canPlayType(HLS_TYPE) !== ''
}

/** An HLS playlist: by its media type, else by a .m3u8 path. */
export function isHlsFile(url: string, mediaType?: string | null): boolean {
  if (mediaType && HLS_MEDIA_TYPES.has(mediaType.toLowerCase())) return true
  return /\.m3u8(?:[?#]|$)/i.test(url)
}
