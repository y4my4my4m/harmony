import { describe, it, expect, vi } from 'vitest'
import { fragmentTags, peertubeActor, peertubeFixture, peertubeVideo } from './helpers/peertubeVideo.js'

// A PeerTube Video as a post: the files a <video> plays, the one Video attachment and its
// media_attachments row, and the account's avatar from a list of sizes.

vi.mock('../config/index.js', () => ({
  default: { INSTANCE_DOMAIN: 'harmony.test' },
  config: { INSTANCE_DOMAIN: 'harmony.test' },
}))
vi.mock('../utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))

const {
  actorImageUrl, actorToProfile, asNoteObject, durationSeconds, extractMediaAttachments, noteToContent,
  videoObjectSources,
} = await import('../activitypub/converters/fromActivityPub.js')

const F = peertubeFixture('https://tube.test')
const HLS = 'application/x-mpegURL'
const textOf = (parts: any[]) => parts.filter((p) => p.type === 'text').map((p) => p.text).join('\n')
/** A web video file. `kinds`: its ffprobe_codec_type values; none before PeerTube 6.3. */
const webVideo = (height: number, width: number, kinds: string[] = []) => ({
  type: 'Link', mediaType: 'video/mp4', href: `https://tube.test/static/web-videos/${F.uuid}-${height}.mp4`, height, width,
  ...(kinds.length ? { attachment: kinds.map((value) => ({ type: 'PropertyValue', name: 'ffprobe_codec_type', value })) } : {}),
})
/** The fixture with the playlist's files replaced. */
function withFragments(tags: any[], extra: Record<string, unknown> = {}): any {
  const video = peertubeVideo(F, extra)
  const playlist = video.url.find((link: any) => link.mediaType === HLS)
  playlist.tag = tags
  return video
}

describe('videoObjectSources', () => {
  it('lists the 720p fragmented file, then the playlist, of an HLS-only video', () => {
    expect(videoObjectSources(peertubeVideo(F))).toEqual([
      { url: F.fragmentUrl(720), mediaType: 'video/mp4', width: 1280, height: 720 },
      { url: F.playlistUrl, mediaType: HLS },
    ])
  })

  it('prefers a web video to a fragmented file', () => {
    const video = peertubeVideo(F)
    video.url.push(webVideo(1080, 1920), webVideo(720, 1280), webVideo(480, 852))
    expect(videoObjectSources(video).map((s: any) => s.url)).toEqual([
      `https://tube.test/static/web-videos/${F.uuid}-720.mp4`,
      F.playlistUrl,
    ])
  })

  it('takes the shortest file when every file is taller than 720', () => {
    const video = withFragments([...fragmentTags(F, 2160, 3840), ...fragmentTags(F, 1080, 1920)])
    expect(videoObjectSources(video)[0]).toMatchObject({ url: F.fragmentUrl(1080), height: 1080 })
  })

  it('lists only the playlist when sound and picture are separate files', () => {
    const video = withFragments([
      ...fragmentTags(F, 720, 1280, ['video']),
      ...fragmentTags(F, 0, 0, ['audio']),
    ])
    expect(videoObjectSources(video)).toEqual([{ url: F.playlistUrl, mediaType: HLS }])
  })

  it('takes a fragmented file over an audio-only web video (framatube.org, read 2026-12-20)', () => {
    const video = withFragments([
      ...fragmentTags(F, 720, 1280), ...fragmentTags(F, 480, 852), ...fragmentTags(F, 0, 0, ['audio']),
    ])
    video.url.push(webVideo(0, 0, ['audio']))
    expect(videoObjectSources(video)).toEqual([
      { url: F.fragmentUrl(720), mediaType: 'video/mp4', width: 1280, height: 720 },
      { url: F.playlistUrl, mediaType: HLS },
    ])
  })

  it('takes a web video over its audio-only sibling', () => {
    const video = peertubeVideo(F)
    video.url.push(webVideo(0, 0, ['audio']), webVideo(480, 852, ['audio', 'video']))
    expect(videoObjectSources(video)[0].url).toBe(`https://tube.test/static/web-videos/${F.uuid}-480.mp4`)
  })

  it('takes the audio-only file of a video without a picture', () => {
    const video = withFragments(fragmentTags(F, 0, 0, ['audio']))
    video.url.push(webVideo(0, 0, ['audio']))
    expect(videoObjectSources(video).map((s: any) => s.url)).toEqual([
      `https://tube.test/static/web-videos/${F.uuid}-0.mp4`,
      F.playlistUrl,
    ])
  })

  it('passes over a 0-height file without track kinds (PeerTube before 6.3)', () => {
    const video = withFragments([...fragmentTags(F, 0, 0, null), ...fragmentTags(F, 480, 852, null)])
    video.url.push(webVideo(0, 0))
    expect(videoObjectSources(video)[0].url).toBe(F.fragmentUrl(480))
  })

  it('takes a video-only file of a video without sound', () => {
    const video = withFragments(fragmentTags(F, 720, 1280, ['video']))
    expect(videoObjectSources(video)[0].url).toBe(F.fragmentUrl(720))
  })

  it('takes a file without track kinds (PeerTube before 6.3)', () => {
    const video = withFragments(fragmentTags(F, 480, 852, null))
    expect(videoObjectSources(video)[0].url).toBe(F.fragmentUrl(480))
  })

  it('has no source for a live broadcast, or without an http(s) file', () => {
    expect(videoObjectSources(peertubeVideo(F, { isLiveBroadcast: true }))).toEqual([])
    expect(videoObjectSources({ type: 'Video', url: [{ type: 'Link', mediaType: 'video/mp4', href: 'javascript:alert(1)' }] })).toEqual([])
    expect(videoObjectSources({ type: 'Video', url: 'https://tube.test/w/1' })).toEqual([])
  })
})

describe('a Video as a post', () => {
  const note = asNoteObject(peertubeVideo(F))

  it('is one Video attachment: its files as Links, the largest thumbnail as icon', () => {
    expect(note.attachment).toEqual([{
      type: 'Video',
      mediaType: 'video/mp4',
      url: [
        { type: 'Link', href: F.fragmentUrl(720), mediaType: 'video/mp4' },
        { type: 'Link', href: F.playlistUrl, mediaType: HLS },
      ],
      width: 1280,
      height: 720,
      duration: 113,
      icon: { type: 'Image', mediaType: 'image/jpeg', url: F.thumbnailUrl, width: 1920, height: 1080 },
    }])
  })

  it('stores the row a player reads: first file as url, every file as sources, poster, length', () => {
    expect(extractMediaAttachments(note.attachment)).toEqual([{
      type: 'Video',
      mediaType: 'video/mp4',
      url: F.fragmentUrl(720),
      description: null,
      width: 1280,
      height: 720,
      blurhash: null,
      focalPoint: null,
      preview_url: F.thumbnailUrl,
      sources: [
        { url: F.fragmentUrl(720), mediaType: 'video/mp4' },
        { url: F.playlistUrl, mediaType: HLS },
      ],
      duration: 113,
    }])
  })

  it('has the title and the description as text, the file as a video part, and no page link', () => {
    const parts = noteToContent(note)
    expect(textOf(parts)).toContain('What is PeerTube?')
    expect(textOf(parts)).toContain('**Take back the control of your videos!**')
    expect(parts.filter((p: any) => p.type === 'file')).toEqual([
      expect.objectContaining({ url: F.fragmentUrl(720), fileType: 'video', mimeType: 'video/mp4' }),
    ])
    expect(parts.some((p: any) => p.type === 'url')).toBe(false)
  })

  it('keeps one source without a sources list: a playlist alone is a video part', () => {
    const split = asNoteObject(withFragments([...fragmentTags(F, 720, 1280, ['video']), ...fragmentTags(F, 0, 0, ['audio'])]))
    const [row] = extractMediaAttachments(split.attachment)
    expect(row).toMatchObject({ type: 'Video', mediaType: HLS, url: F.playlistUrl, preview_url: F.thumbnailUrl })
    expect(row.sources).toBeUndefined()
    expect(noteToContent(split).find((p: any) => p.type === 'file')).toMatchObject({ url: F.playlistUrl, fileType: 'video' })
  })

  it('without a playable file is its thumbnail and its page link', () => {
    const live = asNoteObject(peertubeVideo(F, { isLiveBroadcast: true }))
    expect(extractMediaAttachments(live.attachment)).toMatchObject([
      { type: 'Image', url: F.thumbnailUrl, description: 'What is PeerTube?', width: 1920 },
    ])
    expect(noteToContent(live).some((p: any) => p.type === 'url' && p.url === F.watchUrl)).toBe(true)
  })

  it('caps the stored sources of an attachment at four', () => {
    const links = Array.from({ length: 6 }, (_, i) => ({ type: 'Link', mediaType: 'video/mp4', href: `https://files.test/${i}.mp4` }))
    const [row] = extractMediaAttachments([{ type: 'Video', mediaType: 'video/mp4', url: links }])
    expect(row.url).toBe('https://files.test/0.mp4')
    expect(row.sources).toHaveLength(4)
  })

  it('reads an attachment icon as the preview (Mastodon video thumbnail)', () => {
    const [row] = extractMediaAttachments([{
      type: 'Document', mediaType: 'video/mp4', url: 'https://files.test/v.mp4',
      icon: { type: 'Image', mediaType: 'image/png', url: 'https://files.test/v.png' },
    }])
    expect(row.preview_url).toBe('https://files.test/v.png')
    expect(row.sources).toBeUndefined()
  })
})

describe('durationSeconds', () => {
  it('reads PeerTube seconds and hour, minute, second forms', () => {
    expect(durationSeconds('PT113S')).toBe(113)
    expect(durationSeconds('PT1H2M3S')).toBe(3723)
    expect(durationSeconds('PT90M')).toBe(5400)
  })

  it('is null for anything else', () => {
    for (const value of ['PT', 'PT0S', '113', 'P1D', '', null, 113, undefined]) {
      expect(durationSeconds(value)).toBeNull()
    }
  })
})

describe('actor images', () => {
  const account = peertubeActor(F, 'account', 'PEM')

  it('takes the narrowest avatar at least 96 px wide from a list of sizes', () => {
    expect(actorImageUrl(account.icon, 96)).toBe('https://tube.test/lazy-static/avatars/framasoft-120.png')
    expect(actorToProfile(account).avatar).toBe('https://tube.test/lazy-static/avatars/framasoft-120.png')
  })

  it('takes the widest when none is wide enough, and the widest banner', () => {
    const small = [{ type: 'Image', url: 'https://t.test/a48.png', width: 48 }, { type: 'Image', url: 'https://t.test/a64.png', width: 64 }]
    expect(actorImageUrl(small, 96)).toBe('https://t.test/a64.png')
    expect(actorImageUrl(account.icon, Infinity)).toBe('https://tube.test/lazy-static/avatars/framasoft-1500.png')
  })

  it('reads a string and a single Image as before', () => {
    expect(actorImageUrl('https://t.test/a.png', 96)).toBe('https://t.test/a.png')
    expect(actorImageUrl({ type: 'Image', url: 'https://t.test/b.png' }, 96)).toBe('https://t.test/b.png')
    expect(actorImageUrl(null, 96)).toBeNull()
    expect(actorImageUrl([], 96)).toBeNull()
  })
})
