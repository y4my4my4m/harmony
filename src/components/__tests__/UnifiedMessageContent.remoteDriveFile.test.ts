/**
 * A file part another instance sent for its Drive link carries driveUrl. Its capability URL is
 * asked once with HEAD; a 403 or 404 draws the link in the file's place, a plain link without
 * preview, and drops the file when the message already holds that link. A file that loads, a
 * part without an https driveUrl, and a network failure keep the attachment.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, shallowMount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { resetRemoteDriveFiles } from '@/services/drive/remoteDriveFiles'

vi.mock('vue-i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue-i18n')>()),
  useI18n: () => ({ t: (key: string) => key, locale: { value: 'en' } }),
}))

const MEDIA = 'https://far.example/media/message_media/channel-1/u1/photo.png?to=here.test&sig=abc'
const LINK = 'https://far.example/d/h5KAj-hPSm5hwCpMfeKM8aZl'
const image = (extra: Record<string, unknown> = {}) =>
  ({ type: 'file', fileType: 'image', url: MEDIA, fileName: 'photo.png', driveUrl: LINK, ...extra })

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

beforeEach(() => {
  resetRemoteDriveFiles()
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  mounted.splice(0).forEach((w) => w.unmount())
  vi.unstubAllGlobals()
})

describe('a Drive file of another instance', () => {
  it.each([403, 404])('reads as its link once its url answers %i', async (status) => {
    fetchMock.mockResolvedValue(answer(status))
    const w = await render([image()])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith(MEDIA, expect.objectContaining({ method: 'HEAD', redirect: 'manual' }))
    expect(links(w)).toEqual([LINK])
    expect(w.findAll('img.content-image')).toHaveLength(0)
  })

  it('sets the link on a line of its own after text', async () => {
    fetchMock.mockResolvedValue(answer(403))
    const w = await render([{ type: 'text', text: 'unshared photo' }, image()])
    expect(links(w)).toEqual([LINK])
    expect(w.html()).toMatch(/unshared photo<br>/)
  })

  it('drops the file when the message already holds its link', async () => {
    fetchMock.mockResolvedValue(answer(403))
    const w = await render([{ type: 'text', text: 'see ' }, { type: 'url', url: LINK, preview: true }, image()])
    expect(links(w)).toEqual([LINK])
    expect(w.findAll('img.content-image')).toHaveLength(0)
  })

  it('keeps a file that loads, one without an https driveUrl, and one whose answer never came', async () => {
    fetchMock.mockResolvedValue(answer(0, 'opaqueredirect'))
    let w = await render([image()])
    expect(w.findAll('img.content-image')).toHaveLength(1)
    expect(links(w)).toEqual([])

    w.unmount()
    resetRemoteDriveFiles()
    fetchMock.mockClear()
    w = await render([image({ driveUrl: 'http://far.example/d/h5KAj-hPSm5hwCpMfeKM8aZl' })])
    expect(fetchMock).not.toHaveBeenCalled()
    expect(w.findAll('img.content-image')).toHaveLength(1)

    w.unmount()
    resetRemoteDriveFiles()
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    w = await render([image()])
    expect(w.findAll('img.content-image')).toHaveLength(1)
  })

  it('asks each url once', async () => {
    fetchMock.mockResolvedValue(answer(403))
    await render([image()])
    await render([image()])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
