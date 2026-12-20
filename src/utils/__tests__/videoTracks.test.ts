import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  chapterAt,
  forgetChapterLoads,
  httpUrl,
  loadChapters,
  matchLanguage,
  parseChapters,
  saveCaptionLanguage,
  savedCaptionLanguage,
  storyboardTile,
  videoCaptions,
  videoChaptersUrl,
  videoStoryboard,
} from '../videoTracks'

// Storyboards as framatube.org serves them (read 2026-12-20): a 113 s video, 10 x 10 tiles of
// 1 s; an 89 min video, 11 x 11 tiles of 45 s.
const SHORT = { url: 'https://tube.test/s.jpg', width: 1920, height: 1080, tileWidth: 192, tileHeight: 108, tileDuration: 1 }
const LONG = { url: 'https://tube.test/l.jpg', width: 2112, height: 1188, tileWidth: 192, tileHeight: 108, tileDuration: 45 }

describe('stored rows', () => {
  it('keeps captions with an http(s) file and a language', () => {
    expect(videoCaptions({
      captions: [
        { lang: 'en', label: 'English', url: 'https://tube.test/en.vtt' },
        { lang: 'fr', label: 'French', url: 'https://tube.test/fr.vtt', auto: true },
        { lang: 'de', label: 'German', url: 'javascript:alert(1)' },
        { lang: '', label: 'None', url: 'https://tube.test/x.vtt' },
        { lang: 'es', url: 'https://tube.test/es.vtt' },
        null,
      ],
    })).toEqual([
      { lang: 'en', label: 'English', url: 'https://tube.test/en.vtt' },
      { lang: 'fr', label: 'French', url: 'https://tube.test/fr.vtt', auto: true },
      { lang: 'es', label: 'es', url: 'https://tube.test/es.vtt' },
    ])
    expect(videoCaptions({ captions: 'en' })).toEqual([])
    expect(videoCaptions(null)).toEqual([])
  })

  it('keeps a storyboard whose tile fits its image', () => {
    expect(videoStoryboard({ storyboard: SHORT })).toEqual(SHORT)
    expect(videoStoryboard({ storyboard: { ...SHORT, tileWidth: 4000 } })).toBeNull()
    expect(videoStoryboard({ storyboard: { ...SHORT, tileDuration: 0 } })).toBeNull()
    expect(videoStoryboard({ storyboard: { ...SHORT, url: 'data:image/png;base64,AA' } })).toBeNull()
    expect(videoStoryboard({})).toBeNull()
  })

  it('writes URLs as the URL parser does: a quote is escaped', () => {
    expect(httpUrl('https://tube.test/a"b.jpg')).toBe('https://tube.test/a%22b.jpg')
    expect(videoChaptersUrl({ chapters_url: 'https://tube.test/videos/watch/1/chapters' })).toBe('https://tube.test/videos/watch/1/chapters')
    expect(videoChaptersUrl({ chapters_url: 'ftp://tube.test/c' })).toBeNull()
  })
})

describe('storyboardTile', () => {
  it('walks rows left to right, a tile per tileDuration', () => {
    expect(storyboardTile(SHORT, 0)).toEqual({ x: 0, y: 0 })
    expect(storyboardTile(SHORT, 9.9)).toEqual({ x: 9 * 192, y: 0 })
    expect(storyboardTile(SHORT, 10)).toEqual({ x: 0, y: 108 })
    expect(storyboardTile(LONG, 45 * 12)).toEqual({ x: 192, y: 108 })
  })

  it('holds the last tile past the end and the first before the start', () => {
    expect(storyboardTile(SHORT, 113)).toEqual({ x: 9 * 192, y: 9 * 108 })
    expect(storyboardTile(LONG, 5373)).toEqual({ x: 9 * 192, y: 10 * 108 })
    expect(storyboardTile(LONG, 1e6)).toEqual({ x: 10 * 192, y: 10 * 108 })
    expect(storyboardTile(SHORT, -3)).toEqual({ x: 0, y: 0 })
  })
})

describe('chapters', () => {
  // framatube.org 1dc211eb, read 2026-12-20, first three of nine.
  const doc = {
    hasPart: [
      { name: '- Culture libre dans l’Etat - les origines', startOffset: 230, endOffset: 754 },
      { name: '- Introduction : L\'ambiance "À la French"', startOffset: 0, endOffset: 230 },
      { name: 'Same start', startOffset: 230, endOffset: 300 },
      { name: '', startOffset: 400, endOffset: 500 },
      { name: 'No start', endOffset: 500 },
      { name: '- Pourquoi l\'État devient-il éditeur ?', startOffset: 754, endOffset: 904 },
    ],
  }

  it('are read by start, one per start, named', () => {
    expect(parseChapters(doc)).toEqual([
      { start: 0, title: '- Introduction : L\'ambiance "À la French"' },
      { start: 230, title: '- Culture libre dans l’Etat - les origines' },
      { start: 754, title: '- Pourquoi l\'État devient-il éditeur ?' },
    ])
    expect(parseChapters({ hasPart: [] })).toEqual([])
    expect(parseChapters(null)).toEqual([])
  })

  it('name the time they cover', () => {
    const list = parseChapters(doc)
    expect(chapterAt(list, 0)?.start).toBe(0)
    expect(chapterAt(list, 229.9)?.start).toBe(0)
    expect(chapterAt(list, 230)?.start).toBe(230)
    expect(chapterAt(list, 5000)?.start).toBe(754)
    expect(chapterAt(parseChapters({ hasPart: [{ name: 'Late', startOffset: 60 }] }), 10)).toBeNull()
  })

  describe('loadChapters', () => {
    beforeEach(() => forgetChapterLoads())
    afterEach(() => vi.unstubAllGlobals())

    it('reads the collection once, without cookies or referrer', async () => {
      const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => doc })
      vi.stubGlobal('fetch', fetch)
      const url = 'https://tube.test/videos/watch/1/chapters'
      expect(await loadChapters(url)).toHaveLength(3)
      expect(await loadChapters(url)).toHaveLength(3)
      expect(fetch).toHaveBeenCalledTimes(1)
      expect(fetch).toHaveBeenCalledWith(url, {
        headers: { Accept: 'application/activity+json' },
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
      })
    })

    it('is empty when the collection cannot be read', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, json: async () => doc }))
      expect(await loadChapters('https://tube.test/a')).toEqual([])
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')))
      expect(await loadChapters('https://tube.test/b')).toEqual([])
    })
  })
})

describe('caption language', () => {
  beforeEach(() => localStorage.clear())

  it('is remembered, Off included', () => {
    expect(savedCaptionLanguage()).toBeUndefined()
    saveCaptionLanguage('fr')
    expect(savedCaptionLanguage()).toBe('fr')
    saveCaptionLanguage(null)
    expect(savedCaptionLanguage()).toBeNull()
  })

  it('matches the same tag, else the same primary subtag', () => {
    expect(matchLanguage(['en', 'pt', 'pt-BR'], 'pt-br')).toBe(2)
    expect(matchLanguage(['en', 'pt-PT'], 'pt-BR')).toBe(1)
    expect(matchLanguage(['zh', 'zh-Hant'], 'zh-Hant')).toBe(1)
    expect(matchLanguage(['en'], 'ja')).toBe(-1)
  })
})
