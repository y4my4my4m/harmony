/**
 * Features a bot may rely on, sent in READY and in GET /users/@me. A gateway that predates a
 * feature omits its name (and predates this list); its routes answer 404.
 */
export const GATEWAY_CAPABILITIES = [
  'bridge_sound_sync',
  'bridge_emoji_sync',
  'bridge_sticker_sync',
  'bridge_history_import',
  'bridge_privacy',
  'matrix_bridge_v2',
  'matrix_bridge_check',
  'cards',
  // Forum reads and tag writes, PATCH /threads/:id, THREAD_UPDATE and FORUM_UPDATE (Harmony 1.9.10).
  'bridge_forums',
  // content_raw on the REST message reads, thread_id on GET /channels/:id/messages (Harmony 1.9.10).
  'message_parts',
] as const
