/**
 * Type of a chat server's actor: `Group` (Harmony through 1.9.x) or `Organization` (Shoot's guild
 * type). Mastodon also types accounts `Organization`, so an Organization is a chat server only
 * with a Harmony chat marker. Harmony emits `Group`.
 */

/**
 * True when `object` carries a Harmony chat marker: `harmony:type: "ChatServer"` (actor
 * document, join stub), `harmony:ChatServer: true` (Update object) or a `harmony:channels` list.
 */
export function hasChatServerMarker(object: any): boolean {
  if (!object || typeof object !== 'object') return false;
  return object['harmony:type'] === 'ChatServer'
    || object['harmony:ChatServer'] === true
    || Array.isArray(object['harmony:channels']);
}

/** True for a chat server's actor document or the object of its Update. */
export function isChatServerObject(object: any): boolean {
  if (!object || typeof object !== 'object') return false;
  return object.type === 'Group' || hasChatServerMarker(object);
}

/** True for a type a server directory item or a WebFinger self link may carry. */
export function isChatServerTypeName(type: unknown): boolean {
  return type === 'Group' || type === 'Organization';
}
