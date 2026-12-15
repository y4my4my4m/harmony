import { bridgedProfilePlatform } from '@/services/bridgedChannelUsersService'

/**
 * Whether a direct message can start with `user`: a local account, or a remote one while this
 * instance federates outbound. A bridged person has no profile row to hold a conversation.
 */
export function canStartDirectMessage(
  user: { id?: string; bridge_source?: string } | null | undefined,
  remote: boolean,
  outboundFederation: boolean,
): boolean {
  if (!user?.id || bridgedProfilePlatform(user)) return false
  return !remote || outboundFederation
}
