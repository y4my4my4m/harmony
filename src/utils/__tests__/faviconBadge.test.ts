import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Async canvas/Image doubles: the test decides when the base image loads and when
 * the PNG blob lands, so ordering between two badge requests is controllable.
 */
type BadgeModule = typeof import('@/utils/faviconBadge')

let pendingImages: FakeImage[]
let pendingBlobs: Array<(blob: Blob | null) => void>
let toBlob: ReturnType<typeof vi.fn>
let toDataURL: ReturnType<typeof vi.fn>
let hasContext: boolean
const created: string[] = []
const revoked: string[] = []

class FakeImage {
  onload: (() => void) | null = null
  onerror: ((e: unknown) => void) | null = null
  crossOrigin = ''
  src = ''
  constructor() { pendingImages.push(this) }
}

const originalToBlob = HTMLCanvasElement.prototype.toBlob
const originalToDataURL = HTMLCanvasElement.prototype.toDataURL

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

const favicon = () => document.querySelector('link[rel="icon"]') as HTMLLinkElement

async function loadModule(): Promise<BadgeModule> {
  vi.resetModules()
  return import('@/utils/faviconBadge')
}

/** Start a badge render and run it up to its pending toBlob callback. */
async function render(
  mod: BadgeModule,
  count: number,
): Promise<{ done: Promise<void>; blob: (b: Blob | null) => void }> {
  const blobsBefore = pendingBlobs.length
  const done = mod.updateFaviconBadge(count)
  await flush()
  while (pendingBlobs.length === blobsBefore && pendingImages.length > 0) {
    pendingImages.shift()!.onload!()
    await flush()
  }
  return { done, blob: pendingBlobs[pendingBlobs.length - 1] }
}

beforeEach(() => {
  pendingImages = []
  pendingBlobs = []
  created.length = 0
  revoked.length = 0
  hasContext = true
  document.head.innerHTML = '<link rel="icon" sizes="32x32" href="/base.png">'

  const ctx = new Proxy({} as Record<string, unknown>, {
    get: (target, key) => (key in target ? target[key as string] : vi.fn()),
    set: (target, key, value) => { target[key as string] = value; return true },
  })
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
    () => (hasContext ? ctx as unknown as CanvasRenderingContext2D : null),
  )
  toBlob = vi.fn((cb: (b: Blob | null) => void) => { pendingBlobs.push(cb) })
  HTMLCanvasElement.prototype.toBlob = toBlob as unknown as HTMLCanvasElement['toBlob']
  toDataURL = vi.fn(() => 'data:image/png;base64,STALE')
  HTMLCanvasElement.prototype.toDataURL = toDataURL as unknown as HTMLCanvasElement['toDataURL']

  vi.stubGlobal('Image', FakeImage)
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
    const url = `blob:badge-${created.length + 1}`
    created.push(url)
    return url
  })
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url: string) => { revoked.push(url) })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  HTMLCanvasElement.prototype.toBlob = originalToBlob
  HTMLCanvasElement.prototype.toDataURL = originalToDataURL
  document.head.innerHTML = ''
})

describe('updateFaviconBadge', () => {
  it('renders a positive badge with async toBlob, never toDataURL', async () => {
    const mod = await loadModule()
    const { done, blob } = await render(mod, 3)

    expect(toBlob).toHaveBeenCalledWith(expect.any(Function), 'image/png')
    expect(toDataURL).not.toHaveBeenCalled()

    blob(new Blob(['x'], { type: 'image/png' }))
    await done

    expect(toDataURL).not.toHaveBeenCalled()
    expect(favicon().href).toBe('blob:badge-1')
    expect(created).toEqual(['blob:badge-1'])
  })

  it('restores the branded base and frees the badge URL at zero', async () => {
    const mod = await loadModule()
    const base = favicon().href
    const { done, blob } = await render(mod, 3)
    blob(new Blob(['x']))
    await done
    expect(favicon().href).toBe('blob:badge-1')

    await mod.updateFaviconBadge(0)

    expect(favicon().href).toBe(base)
    expect(revoked).toEqual(['blob:badge-1'])
    // Repeating zero is a no-op, not another render.
    expect(toBlob).toHaveBeenCalledTimes(1)
  })

  it('does not let an older count overwrite a newer one', async () => {
    const mod = await loadModule()
    const older = await render(mod, 3)
    const newer = await render(mod, 5)

    // Newer render lands first...
    newer.blob(new Blob(['new']))
    await newer.done
    expect(favicon().href).toBe('blob:badge-1')

    // ...then the delayed older one must be dropped and its URL released.
    older.blob(new Blob(['old']))
    await older.done

    expect(favicon().href).toBe('blob:badge-1')
    expect(revoked).toEqual(['blob:badge-2'])
  })

  it('cancels a pending render when the latest count returns to the displayed count', async () => {
    const mod = await loadModule()
    const base = favicon().href
    const pending = await render(mod, 3)

    await mod.updateFaviconBadge(0)
    pending.blob(new Blob(['stale']))
    await pending.done

    expect(favicon().href).toBe(base)
    expect(revoked).toEqual(['blob:badge-1'])
  })

  it('does not let a pending badge overwrite a new base', async () => {
    const mod = await loadModule()
    const pending = await render(mod, 4)
    mod.setBaseFavicon('/new-base.png')
    const newBase = new URL('/new-base.png', location.href).href
    expect(favicon().href).toBe(newBase)

    pending.blob(new Blob(['old-base']))
    await pending.done

    expect(favicon().href).toBe(newBase)
    expect(revoked).toEqual(['blob:badge-1'])
  })

  it('redraws the badge over a new base', async () => {
    const mod = await loadModule()
    const first = await render(mod, 4)
    first.blob(new Blob(['old-base']))
    await first.done

    mod.setBaseFavicon('/new-base.png')
    expect(favicon().href).toBe(new URL('/new-base.png', location.href).href)
    await flush()
    expect(pendingImages.map(image => image.src)).toEqual(['/new-base.png'])
    pendingImages.shift()!.onload!()
    await flush()
    pendingBlobs[pendingBlobs.length - 1](new Blob(['new-base']))
    await flush()

    expect(favicon().href).toBe('blob:badge-2')
    expect(revoked).toEqual(['blob:badge-1'])
  })

  it('keeps the badge when the same base is set again', async () => {
    const mod = await loadModule()
    mod.setBaseFavicon('/brand.png')
    const { done, blob } = await render(mod, 4)
    blob(new Blob(['x']))
    await done

    mod.setBaseFavicon('/brand.png')

    expect(favicon().href).toBe('blob:badge-1')
    expect(revoked).toEqual([])
    expect(toBlob).toHaveBeenCalledTimes(1)
  })

  it('draws nothing for a new base without unread notifications', async () => {
    const mod = await loadModule()
    await mod.updateFaviconBadge(0)
    mod.setBaseFavicon('/brand.png')
    await flush()

    expect(favicon().href).toBe(new URL('/brand.png', location.href).href)
    expect(pendingImages).toEqual([])
  })

  it('draws on a canvas in CPU memory', async () => {
    const mod = await loadModule()
    await render(mod, 1)
    expect(HTMLCanvasElement.prototype.getContext).toHaveBeenCalledWith('2d', { willReadFrequently: true })
  })

  it('revokes the replaced badge URL', async () => {
    const mod = await loadModule()
    const first = await render(mod, 1)
    first.blob(new Blob(['1']))
    await first.done
    const second = await render(mod, 2)
    second.blob(new Blob(['2']))
    await second.done

    expect(favicon().href).toBe('blob:badge-2')
    expect(revoked).toEqual(['blob:badge-1'])
  })

  it('is non-fatal when the context or the blob is unavailable, and retries the count', async () => {
    const mod = await loadModule()
    const base = favicon().href

    hasContext = false
    const noContext = mod.updateFaviconBadge(2)
    await flush()
    pendingImages.shift()!.onload!()
    await noContext
    expect(favicon().href).toBe(base)
    expect(toBlob).not.toHaveBeenCalled()

    hasContext = true
    const nullBlob = await render(mod, 2)
    nullBlob.blob(null)
    await nullBlob.done
    expect(favicon().href).toBe(base)

    const retried = await render(mod, 2)
    retried.blob(new Blob(['ok']))
    await retried.done
    expect(favicon().href).toBe('blob:badge-1')
  })
})
