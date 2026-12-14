/**
 * A file part another instance sent for its Drive link carries driveUrl. Its capability URL is
 * asked with HEAD after the picture failed to load, or when a file the page does not load is
 * opened; nothing is asked on render. A 403 or 404 draws the link in the file's place, a plain
 * link without preview, and drops the file when the message already holds that link. A file that
 * loads, a part without an https driveUrl, and a network failure keep the attachment; a failure
 * is asked again at the next error.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, shallowMount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { resetRemoteDriveFiles } from '@/services/drive/remoteDriveFiles'

vi.mock('vue-i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue-i18n')>()),
  useI18n: () => ({ t: (key: string) => key, locale: { value: 'en' } }),
}))
const { saveFile } = vi.hoisted(() => ({ saveFile: vi.fn(async () => undefined) }))
vi.mock('@/services/downloads', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/downloads')>()),
  saveFile,
}))

const MEDIA = 'https://far.example/media/message_media/channel-1/u1/photo.png?to=here.test&sig=abc'
const DOC = 'https://far.example/media/message_media/channel-1/u1/notes.pdf?to=here.test&sig=def'
const LINK = 'https://far.example/d/h5KAj-hPSm5hwCpMfeKM8aZl'
const image = (extra: Record<string, unknown> = {}) =>
  ({ type: 'file', fileType: 'image', url: MEDIA, fileName: 'photo.png', driveUrl: LINK, ...extra })
const document_ = (extra: Record<string, unknown> = {}) =>
  ({ type: 'file', fileType: 'file', url: DOC, fileName: 'notes.pdf', mimeType: 'application/pdf', driveUrl: LINK, ...extra })

const answer = (status: number, type: ResponseType = 'cors') => ({ status, type }) as Response
const fetchMock = vi.fn()
const mounted: Array<{ unmount: () => void }> = []

async function render(content: unknown[]) {
  setActivePinia(createPinia())
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} takeRecords() { return [] } })
  const { default: UnifiedMessageContent } = await import('@/components/UnifiedMessageContent.vue')
  const wrapper = shallowMount(UnifiedMessageContent, {
    props: { content, messageId: 'm1', editableContent: '' },
    global: { mocks: { $t: (key: string) => key } },
  })
  mounted.push(wrapper)
  await flushPromises()
  return wrapper
}

const links = (w: Awaited<ReturnType<typeof render>>) => w.findAll('a.url-link').map((a) => a.attributes('href'))

/** The picture's load failed, as the browser reports it: an error event that does not bubble. */
async function failLoad(w: Awaited<ReturnType<typeof render>>) {
  w.get('img.content-image').element.dispatchEvent(new Event('error'))
  await flushPromises()
}

beforeEach(() => {
  resetRemoteDriveFiles()
  fetchMock.mockReset()
  saveFile.mockClear()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  mounted.splice(0).forEach((w) => w.unmount())
  vi.unstubAllGlobals()
})

describe('a Drive file of another instance', () => {
  it.each([403, 404])('reads as its link once its url, asked after the picture failed, answers %i', async (status) => {
    fetchMock.mockResolvedValue(answer(status))
    const w = await render([image()])
    expect(fetchMock).not.toHaveBeenCalled()
    await failLoad(w)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith(MEDIA, expect.objectContaining({ method: 'HEAD', redirect: 'manual' }))
    expect(links(w)).toEqual([LINK])
    expect(w.findAll('img.content-image')).toHaveLength(0)
  })

  it('sets the link on a line of its own after text', async () => {
    fetchMock.mockResolvedValue(answer(403))
    const w = await render([{ type: 'text', text: 'unshared photo' }, image()])
    await failLoad(w)
    expect(links(w)).toEqual([LINK])
    expect(w.html()).toMatch(/unshared photo<br>/)
  })

  it('drops the file when the message already holds its link', async () => {
    fetchMock.mockResolvedValue(answer(403))
    const w = await render([{ type: 'text', text: 'see ' }, { type: 'url', url: LINK, preview: true }, image()])
    await failLoad(w)
    expect(links(w)).toEqual([LINK])
    expect(w.findAll('img.content-image')).toHaveLength(0)
  })

  it('keeps a file whose url loads, one without an https driveUrl, and one whose answer never came', async () => {
    fetchMock.mockResolvedValue(answer(0, 'opaqueredirect'))
    let w = await render([image()])
    await failLoad(w)
    expect(w.findAll('img.content-image')).toHaveLength(1)
    expect(links(w)).toEqual([])

    w.unmount()
    resetRemoteDriveFiles()
    fetchMock.mockClear()
    w = await render([image({ driveUrl: 'http://far.example/d/h5KAj-hPSm5hwCpMfeKM8aZl' })])
    await failLoad(w)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(w.findAll('img.content-image')).toHaveLength(1)

    w.unmount()
    resetRemoteDriveFiles()
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    w = await render([image()])
    await failLoad(w)
    expect(w.findAll('img.content-image')).toHaveLength(1)
  })

  it('asks a url again after a failure, and once for errors that overlap', async () => {
    fetchMock.mockResolvedValueOnce(answer(503))
    const w = await render([image()])
    await failLoad(w)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(links(w)).toEqual([])

    let respond!: (r: Response) => void
    fetchMock.mockReturnValueOnce(new Promise((r) => { respond = r }))
    const img = w.get('img.content-image').element
    img.dispatchEvent(new Event('error'))
    img.dispatchEvent(new Event('error'))
    respond(answer(403))
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(links(w)).toEqual([LINK])
  })

  it('asks nothing on render for a file the page does not load; opening it asks first', async () => {
    fetchMock.mockResolvedValue(answer(403))
    const w = await render([document_()])
    expect(fetchMock).not.toHaveBeenCalled()

    await w.get('[data-testid="file-attachment-link"]').trigger('click')
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith(DOC, expect.objectContaining({ method: 'HEAD' }))
    expect(saveFile).not.toHaveBeenCalled()
    expect(links(w)).toEqual([LINK])
    expect(w.findAll('[data-testid="file-attachment-link"]')).toHaveLength(0)
  })

  it('downloads a file that opens after its url answered', async () => {
    fetchMock.mockResolvedValue(answer(0, 'opaqueredirect'))
    const w = await render([document_()])
    await w.get('[data-testid="file-attachment-link"]').trigger('click')
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(saveFile).toHaveBeenCalledTimes(1)
    expect(links(w)).toEqual([])
  })
})
