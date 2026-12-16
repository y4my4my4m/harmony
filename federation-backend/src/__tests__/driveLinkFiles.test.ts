import { describe, it, expect, vi, beforeEach } from 'vitest'

// A Drive link of this instance in an outgoing message carries its file while the room reads it
// (20261213100001 federation_drive_link_files): a file part with the object's path, which leaves
// as the audience's capability URL in harmony:rawContent and in the attachments.

const cfg = vi.hoisted(() => ({
  INSTANCE_DOMAIN: 'harmony.test',
  APP_URL: 'https://app.harmony.test',
  PUBLIC_SUPABASE_URL: 'https://db.harmony.test',
  SUPABASE_URL: 'http://kong:8000',
  MEDIA_PUBLIC_BASE_URL: '',
  FEDERATION_MEDIA_SECRET: 'test-secret',
  SUPABASE_SERVICE_ROLE_KEY: 'test-secret',
}))
vi.mock('../config/index.js', () => ({ default: cfg, config: cfg }))
vi.mock('../utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))
// Hosts whose NodeInfo names Harmony 1.9.10 or later.
const current = vi.hoisted(() => new Set<string>())
const harmonyHostsSince = vi.hoisted(() => vi.fn(async (hosts: string[]) => new Set(hosts.filter((h) => current.has(h)))))
vi.mock('../activitypub/instanceSoftware.js', () => ({ harmonyHostsSince }))

const { driveLinkRef, withDriveLinkFiles, contentWithDriveFiles, hostTakesDriveFiles } = await import('../activitypub/driveLinkFiles.js')
const { channelMessageActivity } = await import('../activitypub/channelMessageActivity.js')
const { inboundRawContent } = await import('../utils/inboundContent.js')

const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWx'
const FILE_ID = '00000000-0000-4000-8000-0000000000f1'
const CHANNEL = '00000000-0000-4000-8000-000000000002'
const S = '00000000-0000-4000-8000-000000000001'
const PATH = 'u/00000000-0000-4000-8000-0000000000a1/cat.png'
const link = `https://harmony.test/d/${TOKEN}`

const fileRow = { link_token: TOKEN, file_id: FILE_ID, path: PATH, name: 'cat.png', mime_type: 'image/png', size_bytes: 70 }

function fakeSupabase(rows: any[] | null, error: { message: string } | null = null) {
  const rpc = vi.fn(async (_fn: string, _args: any) => ({ data: rows, error }))
  return { rpc }
}

beforeEach(() => vi.clearAllMocks())

describe('driveLinkRef', () => {
  it('names a /d/ token or a /drive/file/ id on this instance\'s domain or app origin', () => {
    expect(driveLinkRef(link)).toEqual({ kind: 'token', token: TOKEN })
    expect(driveLinkRef(`https://app.harmony.test/d/${TOKEN}?x=1#y`)).toEqual({ kind: 'token', token: TOKEN })
    expect(driveLinkRef(`https://harmony.test/drive/file/${FILE_ID.toUpperCase()}`)).toEqual({ kind: 'file', id: FILE_ID })
  })

  it('names nothing on another host, on another path, or in a malformed URL', () => {
    expect(driveLinkRef(`https://elsewhere.test/d/${TOKEN}`)).toBeNull()
    expect(driveLinkRef('https://harmony.test/d/short')).toBeNull()
    expect(driveLinkRef(`https://harmony.test/x/d/${TOKEN}`)).toBeNull()
    expect(driveLinkRef('not a url')).toBeNull()
    expect(driveLinkRef(`ftp://harmony.test/d/${TOKEN}`)).toBeNull()
  })
})

describe('withDriveLinkFiles', () => {
  it('asks once for the room\'s files and sets the part of each it answers', async () => {
    const supabase = fakeSupabase([fileRow])
    const row: any = { id: 'm1', channel_id: CHANNEL, content: [{ type: 'url', url: link }] }
    await withDriveLinkFiles(supabase, [row])
    expect(supabase.rpc).toHaveBeenCalledTimes(1)
    expect(supabase.rpc).toHaveBeenCalledWith('federation_drive_link_files', {
      p_channel_id: CHANNEL, p_conversation_id: null, p_tokens: [TOKEN], p_file_ids: [],
    })
    expect(row.drive_link_files).toEqual([{
      url: link,
      part: {
        type: 'file', url: '', path: PATH, fileType: 'image', fileName: 'cat.png', mimeType: 'image/png', fileSize: 70,
        driveUrl: link,
      },
    }])
  })

  it('reads nothing for a message without Drive links, nor for a link whose preview is off', async () => {
    const supabase = fakeSupabase([fileRow])
    const rows: any[] = [
      { id: 'm1', channel_id: CHANNEL, content: [{ type: 'text', text: 'hi' }, { type: 'url', url: 'https://elsewhere.test/a' }] },
      { id: 'm2', channel_id: CHANNEL, content: [{ type: 'url', url: link, preview: false }] },
    ]
    await withDriveLinkFiles(supabase, rows)
    expect(supabase.rpc).not.toHaveBeenCalled()
    expect(rows.map((r) => r.drive_link_files)).toEqual([undefined, undefined])
  })

  it('a file the room does not read, or a failed read, leaves the row without files', async () => {
    const none: any = { id: 'm1', channel_id: CHANNEL, content: [{ type: 'url', url: link }] }
    await withDriveLinkFiles(fakeSupabase([]), [none])
    expect(none.drive_link_files).toBeUndefined()
    const failed: any = { id: 'm2', channel_id: CHANNEL, content: [{ type: 'url', url: link }] }
    await withDriveLinkFiles(fakeSupabase(null, { message: 'boom' }), [failed])
    expect(failed.drive_link_files).toBeUndefined()
  })

  it('a conversation\'s message asks with the conversation', async () => {
    const supabase = fakeSupabase([])
    await withDriveLinkFiles(supabase, [{ id: 'm1', channel_id: null, conversation_id: 'c1', content: [{ type: 'url', url: link }] }])
    expect(supabase.rpc.mock.calls[0][1]).toMatchObject({ p_channel_id: null, p_conversation_id: 'c1' })
  })
})

describe('contentWithDriveFiles', () => {
  const part = { type: 'file', url: '', path: PATH, fileType: 'image', fileName: 'cat.png' }
  const files = [{ url: link, part }]

  it('a link that is the whole message gives way to its file', () => {
    expect(contentWithDriveFiles([{ type: 'url', url: link }], files)).toEqual([part])
    expect(contentWithDriveFiles([{ type: 'text', text: '  ' }, { type: 'url', url: link }], files)).toEqual([part])
  })

  it('a link among other content keeps its text, and its file follows once', () => {
    const content = [{ type: 'text', text: 'look ' }, { type: 'url', url: link }, { type: 'text', text: ' and ' }, { type: 'url', url: link }]
    expect(contentWithDriveFiles(content, files)).toEqual([...content, part])
  })

  it('adds nothing already attached under the same path, and leaves content without files alone', () => {
    const content = [{ type: 'text', text: 'x' }, { type: 'url', url: link }, { ...part }]
    expect(contentWithDriveFiles(content, files)).toEqual(content)
    const plain = [{ type: 'url', url: link }]
    expect(contentWithDriveFiles(plain, undefined)).toBe(plain)
  })
})

describe('channelMessageActivity with drive_link_files', () => {
  const message = (extra: Record<string, unknown> = {}) => ({
    id: 'row-1', author: { username: 'ann', federated_id: 'https://harmony.test/users/ann' },
    content: [{ type: 'url', url: link }], created_at: '2026-12-13T00:00:00Z', updated_at: '2026-12-13T00:00:00Z',
    metadata: {}, ...extra,
  })
  const hosted = { id: S, name: 'S', ap_id: null, is_local_server: true }

  it('sends the file as the audience\'s capability URL, in harmony:rawContent and as an attachment', () => {
    const files = [{ url: link, part: { type: 'file', url: '', path: PATH, fileType: 'image', fileName: 'cat.png', mimeType: 'image/png' } }]
    const { object } = channelMessageActivity(message({ drive_link_files: files }), hosted, CHANNEL, 'general', 'Create', 'peer.test')
    const raw = object['harmony:rawContent']
    expect(raw).toHaveLength(1)
    expect(raw[0]).toMatchObject({ type: 'file', fileType: 'image', fileName: 'cat.png' })
    expect(raw[0].path).toBeUndefined()
    expect(raw[0].url).toMatch(new RegExp(`^https://harmony\\.test/api/federation/media/u/[^?]+/cat\\.png\\?to=peer\\.test&sig=`))
    const attachment = object.attachment.find((a: any) => a.type === 'Document')
    expect(attachment).toMatchObject({ mediaType: 'image/png', url: raw[0].url, name: 'cat.png' })
    // Other software reads the link in the HTML.
    expect(String(object.content)).toContain(link)
  })

  it('without files the link leaves as a link and nothing is attached', () => {
    const { object } = channelMessageActivity(message(), hosted, CHANNEL, 'general', 'Create', 'peer.test')
    expect(object['harmony:rawContent']).toEqual([{ type: 'url', url: link }])
    expect((object.attachment ?? []).filter((a: any) => a.type === 'Document')).toEqual([])
  })
})

describe('the author, spellings, audiences and driveUrl of a linked file', () => {
  const hosted = { id: S, name: 'S', ap_id: null, is_local_server: true }

  it('asks for the room\'s files whoever wrote the message: a Drive link needs no Attach Files', async () => {
    const supabase = fakeSupabase([])
    await withDriveLinkFiles(supabase, [{ id: 'm1', channel_id: CHANNEL, user_id: 'ann', content: [{ type: 'url', url: link }] }])
    expect(supabase.rpc.mock.calls[0][1]).not.toHaveProperty('p_author')
  })

  it('a server hosted elsewhere takes the files only when its Group says it counts them as links and its host runs 1.9.10 or later', async () => {
    const copy = (meta: unknown, host = 'new.test') => ({ is_local_server: false, ap_id: `https://${host}/servers/${S}`, federation_metadata: meta })
    current.clear()
    current.add('new.test')
    expect(await hostTakesDriveFiles({ is_local_server: true })).toBe(true)
    expect(await hostTakesDriveFiles(copy({ drive_links: true }))).toBe(true)
    expect(harmonyHostsSince).toHaveBeenLastCalledWith(['new.test'], [1, 9, 10])
    expect(await hostTakesDriveFiles(copy({ drive_links: true }, 'rolledback.test'))).toBe(false)
    expect(await hostTakesDriveFiles(copy({ message_polls: true }))).toBe(false)
    expect(await hostTakesDriveFiles(copy(null))).toBe(false)
  })

  it('a file linked under several spellings leaves once', async () => {
    const supabase = fakeSupabase([fileRow])
    const spellings = [
      link, `${link}/`, `http://harmony.test/d/${TOKEN}`, `https://app.harmony.test/d/${TOKEN}`,
      `https://harmony.test/drive/file/${FILE_ID}`,
    ]
    const row: any = {
      id: 'm1', channel_id: CHANNEL, user_id: 'ann',
      content: [{ type: 'text', text: 'see ' }, ...spellings.map((url) => ({ type: 'url', url }))],
    }
    await withDriveLinkFiles(supabase, [row])
    const sent = contentWithDriveFiles(row.content, row.drive_link_files, 'peer.test') as any[]
    expect(sent.filter((p) => p.type === 'file')).toHaveLength(1)
    expect(sent.filter((p) => p.type === 'url')).toHaveLength(spellings.length)
  })

  it('carries driveUrl, the https link on this instance\'s domain, however the link was written', async () => {
    const supabase = fakeSupabase([fileRow])
    const row: any = { id: 'm1', channel_id: CHANNEL, content: [{ type: 'url', url: `http://app.harmony.test/drive/file/${FILE_ID}/` }] }
    await withDriveLinkFiles(supabase, [row])
    expect(row.drive_link_files[0].part.driveUrl).toBe(`https://harmony.test/drive/file/${FILE_ID}`)
    const { object } = channelMessageActivity({
      id: 'row-1', author: { username: 'ann', federated_id: 'https://harmony.test/users/ann' }, content: row.content,
      drive_link_files: row.drive_link_files, created_at: '2026-12-13T00:00:00Z', updated_at: '2026-12-13T00:00:00Z', metadata: {},
    }, hosted, CHANNEL, 'general', 'Create', 'peer.test')
    expect(object['harmony:rawContent'][0]).toMatchObject({ type: 'file', driveUrl: `https://harmony.test/drive/file/${FILE_ID}` })
  })

  it('a file a server share alone admits is not attached for the public audience; its link stays', async () => {
    const supabase = fakeSupabase([{ ...fileRow, server_share: true }])
    const row: any = { id: 'm1', channel_id: CHANNEL, content: [{ type: 'url', url: link }] }
    await withDriveLinkFiles(supabase, [row])
    expect(contentWithDriveFiles(row.content, row.drive_link_files, '*')).toEqual([{ type: 'url', url: link }])
    expect((contentWithDriveFiles(row.content, row.drive_link_files, 'peer.test') as any[])[0]).toMatchObject({ type: 'file', path: PATH })

    const open: any = { id: 'm2', channel_id: CHANNEL, content: [{ type: 'url', url: link }] }
    await withDriveLinkFiles(fakeSupabase([{ ...fileRow, server_share: false }]), [open])
    expect((contentWithDriveFiles(open.content, open.drive_link_files, '*') as any[])[0]).toMatchObject({ type: 'file' })
  })

  it('arriving, a file part keeps driveUrl only as a Drive link of its sender over https', () => {
    const part = (driveUrl: unknown) => ({ type: 'file', url: 'https://peer.test/api/federation/media/x?sig=1', driveUrl })
    const kept = (driveUrl: unknown) => 'driveUrl' in inboundRawContent([part(driveUrl)], 'peer.test')[0]
    expect(kept(`https://peer.test/d/${TOKEN}`)).toBe(true)
    expect(kept(`https://peer.test/drive/file/${FILE_ID}`)).toBe(true)
    expect(kept(`https://elsewhere.test/d/${TOKEN}`)).toBe(false)
    expect(kept(`http://peer.test/d/${TOKEN}`)).toBe(false)
    expect(kept('https://peer.test/admin')).toBe(false)
    expect(kept(`https://peer.test/d/${TOKEN}?next=/x`)).toBe(false)
    expect(kept(42)).toBe(false)
    expect('driveUrl' in inboundRawContent([part(`https://peer.test/d/${TOKEN}`)], null)[0]).toBe(false)
  })
})
