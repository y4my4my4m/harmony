import { describe, expect, it } from 'vitest'
import { sidebarThreads } from '@/utils/threadSidebar'

const threads = [
  { id: 'joined', is_member: true },
  { id: 'not-joined', is_member: false },
  { id: 'unknown' },
  { id: 'left', is_member: false, left: true },
]

describe('sidebarThreads', () => {
  it('lists joined threads only', () => {
    expect(sidebarThreads(threads, null).map(t => t.id)).toEqual(['joined'])
  })

  it('lists the open thread whether or not it is joined, in the list order', () => {
    expect(sidebarThreads(threads, 'not-joined').map(t => t.id)).toEqual(['joined', 'not-joined'])
    expect(sidebarThreads(threads, 'unknown').map(t => t.id)).toEqual(['joined', 'unknown'])
    expect(sidebarThreads(threads, 'joined').map(t => t.id)).toEqual(['joined'])
  })

  it('lists nothing for an open thread that is not among them', () => {
    expect(sidebarThreads([{ id: 'a', is_member: false }], 'elsewhere')).toEqual([])
  })
})
