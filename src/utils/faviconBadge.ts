const BADGE_SIZE_RATIO = 0.45
const BADGE_FONT_RATIO = 0.55
const BADGE_COLOR = '#ED4245'
const BADGE_TEXT_COLOR = '#FFFFFF'

let originalFaviconHref: string | null = null
// eslint-disable-next-line unused-imports/no-unused-vars
let originalFaviconElement: HTMLLinkElement | null = null
let cachedImage: HTMLImageElement | null = null
let currentCount = 0
let latestCount = 0
let badgeUrl: string | null = null
// Bumped on every request and on a base change; a render with an older token is dropped.
let renderToken = 0

function getMainFavicon(): HTMLLinkElement | null {
  return document.querySelector('link[rel="icon"][sizes="32x32"]')
    || document.querySelector('link[rel="icon"]')
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = () => resolve(img)
    img.onerror = reject
    img.src = src
  })
}

function releaseBadgeUrl(): void {
  if (badgeUrl) URL.revokeObjectURL(badgeUrl)
  badgeUrl = null
}

/**
 * Draws the unread badge over the base image. Returns an object URL, or null without a 2d
 * context or a blob.
 * willReadFrequently keeps the canvas in CPU memory. toBlob of a GPU canvas, like toDataURL,
 * blocks the main thread until the GPU has finished its queue: 73 ms behind 78 ms of WebGL work,
 * against 0.2 ms (Chrome 156, RTX 4090).
 */
function drawBadge(img: HTMLImageElement, count: number): Promise<string | null> {
  const size = 32
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) return Promise.resolve(null)

  ctx.drawImage(img, 0, 0, size, size)

  const badgeRadius = (size * BADGE_SIZE_RATIO) / 2
  const label = count > 99 ? '99+' : String(count)
  const fontSize = Math.round(badgeRadius * BADGE_FONT_RATIO * 2)
  const isWide = label.length > 2

  const pillWidth = isWide ? badgeRadius * 2.4 : badgeRadius * 2
  const pillHeight = badgeRadius * 2
  const cx = size - (pillWidth / 2) - 1
  const cy = pillHeight / 2 + 1

  ctx.beginPath()
  if (isWide) {
    const r = pillHeight / 2
    ctx.moveTo(cx - pillWidth / 2 + r, cy - r)
    ctx.arcTo(cx + pillWidth / 2, cy - r, cx + pillWidth / 2, cy + r, r)
    ctx.arcTo(cx + pillWidth / 2, cy + r, cx - pillWidth / 2, cy + r, r)
    ctx.arcTo(cx - pillWidth / 2, cy + r, cx - pillWidth / 2, cy - r, r)
    ctx.arcTo(cx - pillWidth / 2, cy - r, cx + pillWidth / 2, cy - r, r)
  } else {
    ctx.arc(cx, cy, badgeRadius, 0, 2 * Math.PI)
  }
  ctx.fillStyle = BADGE_COLOR
  ctx.fill()

  ctx.fillStyle = BADGE_TEXT_COLOR
  ctx.font = `bold ${fontSize}px sans-serif`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText(label, cx, cy + 1)

  return new Promise(resolve => {
    canvas.toBlob(blob => resolve(blob ? URL.createObjectURL(blob) : null), 'image/png')
  })
}

/**
 * Set the base favicon (e.g. from instance branding). Updates the main favicon
 * link, makes the badge renderer use this image as its base going forward, and redraws the
 * badge of the latest count. The href already set changes nothing.
 */
export function setBaseFavicon(href: string): void {
  if (typeof document === 'undefined' || !href) return
  const favicon = getMainFavicon()
  if (!favicon || href === originalFaviconHref) return
  favicon.href = href
  originalFaviconHref = href
  originalFaviconElement = favicon
  cachedImage = null
  releaseBadgeUrl()
  // Drops a render started against the old base.
  renderToken++
  currentCount = -1
  if (latestCount > 0) void updateFaviconBadge(latestCount)
}

export async function updateFaviconBadge(count: number): Promise<void> {
  if (typeof document === 'undefined') return
  latestCount = count
  const token = ++renderToken
  if (count === currentCount) return

  try {
    const favicon = getMainFavicon()
    if (!favicon) return

    if (!originalFaviconHref) {
      originalFaviconHref = favicon.href
      originalFaviconElement = favicon
    }

    if (count <= 0) {
      releaseBadgeUrl()
      favicon.href = originalFaviconHref
      cachedImage = null
      currentCount = count
      return
    }

    let img = cachedImage
    if (!img) {
      img = await loadImage(originalFaviconHref)
      // A base change during the load must not cache the old base's image.
      if (token !== renderToken) return
      cachedImage = img
    }

    const url = await drawBadge(img, count)
    if (token !== renderToken) {
      if (url) URL.revokeObjectURL(url)
      return
    }
    if (!url) return

    releaseBadgeUrl()
    badgeUrl = url
    favicon.href = url
    // Only mark this count applied on success, so a failed render retries.
    currentCount = count
  } catch {
    // Silently fail - favicon badge is non-critical
  }
}
