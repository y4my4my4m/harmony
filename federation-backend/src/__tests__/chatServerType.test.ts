import { describe, it, expect } from 'vitest'
import { hasChatServerMarker, isChatServerObject, isChatServerTypeName } from '../activitypub/chatServerType.js'

// A chat server's actor is read as `Group` or as `Organization` with a Harmony chat marker. A
// Mastodon account typed Organization carries no marker and stays an account.

const ID = 'https://remote.test/servers/00000000-0000-4000-8000-000000000001'

describe('chat server type', () => {
  it('reads a Group, marked or not', () => {
    expect(isChatServerObject({ id: ID, type: 'Group' })).toBe(true)
    expect(isChatServerObject({ id: ID, type: 'Group', 'harmony:type': 'ChatServer' })).toBe(true)
  })

  it.each([
    ['the actor document', { 'harmony:type': 'ChatServer' }],
    ['the Update object', { 'harmony:ChatServer': true }],
    ['a document that lists channels', { 'harmony:channels': [] }],
  ])('reads an Organization that is %s', (_label, marker) => {
    expect(isChatServerObject({ id: ID, type: 'Organization', ...marker })).toBe(true)
    expect(hasChatServerMarker({ id: ID, type: 'Organization', ...marker })).toBe(true)
  })

  it('leaves an Organization account alone', () => {
    const account = { id: 'https://mastodon.test/users/acme', type: 'Organization', preferredUsername: 'acme', inbox: 'https://mastodon.test/users/acme/inbox' }
    expect(isChatServerObject(account)).toBe(false)
    expect(hasChatServerMarker(account)).toBe(false)
  })

  it('takes no other marker value or type', () => {
    expect(hasChatServerMarker({ 'harmony:type': 'harmony:GroupConversation' })).toBe(false)
    expect(hasChatServerMarker({ 'harmony:ChatServer': 'true' })).toBe(false)
    expect(hasChatServerMarker({ 'harmony:channels': 'https://remote.test/channels' })).toBe(false)
    expect(isChatServerObject({ id: ID, type: 'Person' })).toBe(false)
    expect(isChatServerObject(null)).toBe(false)
    expect(hasChatServerMarker('Group')).toBe(false)
  })

  it('names the types a directory item or WebFinger link may carry', () => {
    expect(isChatServerTypeName('Group')).toBe(true)
    expect(isChatServerTypeName('Organization')).toBe(true)
    expect(isChatServerTypeName('Person')).toBe(false)
    expect(isChatServerTypeName(undefined)).toBe(false)
  })
})
