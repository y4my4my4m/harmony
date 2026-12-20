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

export interface VideoFile {
  url: string
  mediaType?: string | null
}

/** The first HLS playlist among a video's files. */
export function hlsPlaylist(files: readonly VideoFile[] | null | undefined): string | null {
  return files?.find((file) => file.url && isHlsFile(file.url, file.mediaType))?.url ?? null
}

/**
 * HLS plays through Media Source Extensions (hls.js, hlsDirective): HLS is not native and
 * MediaSource or ManagedMediaSource (iOS 17.1) exists.
 *
 * Chromium plays a file given by URL through FFmpeg's MP4 reader, which reads a fragmented MP4
 * (a PeerTube HLS file: a sidx pair, moof and mdat per segment) to its end before the first
 * frame; Framatube's 52-minute 720p file is 207 MB. hls.js fetches the init segment and the
 * segments it plays by byte range.
 */
export function hlsByScript(): boolean {
  if (typeof window === 'undefined' || nativeHls()) return false
  const scope = window as unknown as Record<string, unknown>
  return typeof scope.MediaSource === 'function' || typeof scope.ManagedMediaSource === 'function'
}
