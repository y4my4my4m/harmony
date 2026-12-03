/** channels.type of a forum (Discord's GUILD_FORUM). */
export const FORUM_CHANNEL_TYPE = 15

export function isForumChannel(channel: { type?: number | string | null } | null | undefined): boolean {
  return Number(channel?.type) === FORUM_CHANNEL_TYPE
}
