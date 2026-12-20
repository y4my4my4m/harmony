// A Video and its actors as PeerTube 7 serves them (framatube.org, read 2026-12-11),
// trimmed: an HLS-only instance, files of three heights. Used by the unit tests and by
// e2e/federation/cases/peertube.ts.

export const AS_PUBLIC = 'https://www.w3.org/ns/activitystreams#Public'

export interface PeerTubeFixture {
  base: string
  uuid: string
  shortId: string
  /** The Video's id. */
  videoUrl: string
  /** The page a person opens: /w/<shortUUID>. */
  watchUrl: string
  accountUrl: string
  channelUrl: string
  sharedInbox: string
  playlistUrl: string
  fragmentUrl: (height: number) => string
  thumbnailUrl: string
}

export function peertubeFixture(base: string, uuid = '9c9de5e8-0a1e-484a-b099-e80766180a6d', shortId = 'kkGMgK9ZtnKfYAgnEtQxbv'): PeerTubeFixture {
  const hls = `${base}/static/streaming-playlists/hls/${uuid}`
  return {
    base,
    uuid,
    shortId,
    videoUrl: `${base}/videos/watch/${uuid}`,
    watchUrl: `${base}/w/${shortId}`,
    accountUrl: `${base}/accounts/framasoft`,
    channelUrl: `${base}/video-channels/joinpeertube`,
    sharedInbox: `${base}/inbox`,
    playlistUrl: `${hls}/c28d0633-master.m3u8`,
    fragmentUrl: (height) => `${hls}/${uuid}-${height}-fragmented.mp4`,
    thumbnailUrl: `${base}/lazy-static/thumbnails/294e3020.jpg`,
  }
}

const HEIGHTS: Array<[number, number]> = [[1080, 1920], [720, 1280], [480, 852]]

/** The `tag` entries of one file of the playlist. `kinds`: its ffprobe_codec_type values; null before PeerTube 6.3. */
export function fragmentTags(f: PeerTubeFixture, height: number, width: number, kinds: string[] | null = ['audio', 'video']): any[] {
  return [
    {
      type: 'Link', mediaType: 'video/mp4', href: f.fragmentUrl(height), height, width, size: 10017104, fps: 24,
      ...(kinds ? {
        attachment: [
          ...kinds.map((value) => ({ type: 'PropertyValue', name: 'ffprobe_codec_type', value })),
          { type: 'PropertyValue', name: 'peertube_format_flag', value: 'fragmented' },
        ],
      } : {}),
    },
    { type: 'Link', rel: ['metadata', 'video/mp4'], mediaType: 'application/json', href: `${f.base}/api/v1/videos/${f.uuid}/metadata/${height}`, height, width, fps: 24 },
    { type: 'Link', mediaType: 'application/x-bittorrent', href: `${f.base}/lazy-static/torrents/${height}-hls.torrent`, height, width, fps: 24 },
    { type: 'Link', mediaType: 'application/x-bittorrent;x-scheme-handler/magnet', href: `magnet:?xt=urn:btih:${height}`, height, width, fps: 24 },
  ]
}

export function peertubeVideo(f: PeerTubeFixture, extra: Record<string, unknown> = {}): any {
  return {
    '@context': ['https://www.w3.org/ns/activitystreams', 'https://w3id.org/security/v1', { pt: 'https://joinpeertube.org/ns#', sc: 'http://schema.org/' }],
    id: f.videoUrl,
    type: 'Video',
    name: 'What is PeerTube?',
    duration: 'PT113S',
    uuid: f.uuid,
    mediaType: 'text/markdown',
    content: '**Take back the control of your videos!**\r\n*A decentralized video hosting network*',
    summary: null,
    sensitive: false,
    isLiveBroadcast: false,
    commentsPolicy: 1,
    published: '2018-10-01T10:52:46.396Z',
    updated: '2025-03-04T09:00:00.000Z',
    to: [AS_PUBLIC, f.channelUrl],
    cc: [`${f.accountUrl}/followers`],
    attributedTo: [{ type: 'Person', id: f.accountUrl }, { type: 'Group', id: f.channelUrl }],
    audience: f.channelUrl,
    likes: `${f.videoUrl}/likes`,
    dislikes: `${f.videoUrl}/dislikes`,
    shares: `${f.videoUrl}/announces`,
    comments: `${f.videoUrl}/comments`,
    embedUrl: `${f.base}/videos/embed/${f.shortId}`,
    views: 149528,
    language: { identifier: 'en', name: 'English' },
    tag: [{ type: 'Hashtag', name: 'framasoft' }, { type: 'Hashtag', name: 'peertube' }],
    icon: [
      { type: 'Image', url: f.thumbnailUrl, mediaType: 'image/jpeg', width: 1920, height: 1080 },
      { type: 'Image', url: `${f.base}/lazy-static/thumbnails/a95516e9.jpg`, mediaType: 'image/jpeg', width: 1280, height: 720 },
      { type: 'Image', url: `${f.base}/lazy-static/thumbnails/7d9ce872.jpg`, mediaType: 'image/jpeg', width: 280, height: 157 },
    ],
    url: [
      { type: 'Link', mediaType: 'text/html', href: f.watchUrl },
      { type: 'Link', mediaType: 'text/html', href: f.videoUrl },
      {
        type: 'Link', mediaType: 'application/x-mpegURL', href: f.playlistUrl,
        tag: [
          { type: 'Infohash', name: 'OaFT66GE3R028QDy6d3W' },
          { type: 'Link', name: 'sha256', mediaType: 'application/json', href: `${f.base}/static/streaming-playlists/hls/${f.uuid}/segments-sha256.json` },
          ...HEIGHTS.flatMap(([height, width]) => fragmentTags(f, height, width)),
        ],
      },
      { type: 'Link', name: 'tracker-http', rel: ['tracker', 'http'], href: `${f.base}/tracker/announce` },
      { type: 'Link', name: 'tracker-websocket', rel: ['tracker', 'websocket'], href: `${f.base.replace(/^http/, 'ws')}/tracker/socket` },
    ],
    ...extra,
  }
}

export const captionUrl = (f: PeerTubeFixture, lang: string) => `${f.base}/lazy-static/video-captions/af1b1456-${lang}.vtt`
export const storyboardUrl = (f: PeerTubeFixture) => `${f.base}/lazy-static/storyboards/5a374941.jpg`
export const chaptersUrl = (f: PeerTubeFixture) => `${f.videoUrl}/chapters`

/**
 * `subtitleLanguage`, the storyboard `preview` and `hasParts` as PeerTube 7 serves them
 * (framatube.org, read 2026-12-20), two of 34 languages kept. Each caption lists its WebVTT
 * file and an HLS rendition whose href is null outside HLS.
 */
export function peertubeTracks(f: PeerTubeFixture): Record<string, unknown> {
  const caption = (identifier: string, name: string, automaticallyGenerated: boolean) => ({
    identifier,
    name,
    automaticallyGenerated,
    url: [
      { type: 'Link', mediaType: 'text/vtt', href: captionUrl(f, identifier) },
      { type: 'Link', mediaType: 'application/x-mpegURL', href: null },
    ],
  })
  return {
    subtitleLanguage: [caption('en', 'English', false), caption('fr', 'French', true)],
    preview: [{
      type: 'Image',
      rel: ['storyboard'],
      url: [{
        mediaType: 'image/jpeg', href: storyboardUrl(f),
        width: 1920, height: 1080, tileWidth: 192, tileHeight: 108, tileDuration: 'PT1S',
      }],
    }],
    hasParts: chaptersUrl(f),
  }
}

/** The `hasParts` collection: `startOffset` and `endOffset` in seconds (framatube.org, read 2026-12-20). */
export function peertubeChapters(f: PeerTubeFixture, parts: Array<[string, number, number]>): any {
  return {
    '@context': [
      'https://www.w3.org/ns/activitystreams',
      { pt: 'https://joinpeertube.org/ns#', sc: 'http://schema.org/', hasPart: 'sc:hasPart', endOffset: 'sc:endOffset', startOffset: 'sc:startOffset' },
    ],
    id: chaptersUrl(f),
    hasPart: parts.map(([name, startOffset, endOffset]) => ({ name, startOffset, endOffset })),
  }
}

/** The account (Person) or channel (Group) actor. `icon` lists two sizes, `url` several pages. */
export function peertubeActor(f: PeerTubeFixture, kind: 'account' | 'channel', publicKeyPem: string): any {
  const id = kind === 'account' ? f.accountUrl : f.channelUrl
  const name = id.split('/').pop()!
  return {
    '@context': ['https://www.w3.org/ns/activitystreams', 'https://w3id.org/security/v1'],
    id,
    type: kind === 'account' ? 'Person' : 'Group',
    preferredUsername: name,
    name: kind === 'account' ? 'Framasoft' : 'A propos de PeerTube',
    url: [{ type: 'Link', mediaType: 'text/html', href: `${f.base}/${kind === 'account' ? 'a' : 'c'}/${name}` }],
    inbox: `${id}/inbox`,
    outbox: `${id}/outbox`,
    followers: `${id}/followers`,
    following: `${id}/following`,
    endpoints: { sharedInbox: f.sharedInbox },
    publicKey: { id: `${id}#main-key`, owner: id, publicKeyPem },
    icon: [
      { type: 'Image', mediaType: 'image/png', height: 120, width: 120, url: `${f.base}/lazy-static/avatars/${name}-120.png` },
      { type: 'Image', mediaType: 'image/png', height: 1500, width: 1500, url: `${f.base}/lazy-static/avatars/${name}-1500.png` },
    ],
    ...(kind === 'channel' ? { attributedTo: [f.accountUrl] } : {}),
  }
}
