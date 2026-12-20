/**
 * The slash command a bot's message answers, across instances: messages.metadata.interaction
 * {id, name, user_id, followup?} here, `harmony:interaction` {id, name, actor, followup?} on the
 * Note. `actor` is the invoker's actor URL; a receiver stores the profile it holds for it, or no
 * user_id when it holds none (the app then reads "Someone used /name").
 */

import config from '../config/index.js';
import { getSupabaseClient } from '../config/supabase.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface InteractionMetadata {
  id: string;
  name: string;
  user_id?: string;
  followup?: true;
}

/** Sets `interaction_actor` on bot rows whose metadata names an invoker: that profile's actor URL. */
export async function withInteractionActors(supabase: any, rows: any[]): Promise<void> {
  const ids = [...new Set(rows
    .map((m) => m?.metadata?.interaction?.user_id)
    .filter((id): id is string => typeof id === 'string' && UUID.test(id)))];
  if (ids.length === 0) return;
  const { data } = await supabase.from('profiles').select('id, username, is_local, federated_id').in('id', ids.slice(0, 100));
  const actors = new Map<string, string>();
  for (const p of data ?? []) {
    const actor = p.is_local ? (p.username ? `https://${config.INSTANCE_DOMAIN}/users/${p.username}` : null) : p.federated_id;
    if (typeof actor === 'string') actors.set(p.id, actor);
  }
  for (const row of rows) {
    const actor = actors.get(row?.metadata?.interaction?.user_id);
    if (actor) row.interaction_actor = actor;
  }
}

/** `harmony:interaction` of a bot message, or undefined. */
export function harmonyInteraction(message: any): Record<string, unknown> | undefined {
  const interaction = message?.metadata?.interaction;
  if (!message?.bot_id || !interaction || typeof interaction.id !== 'string' || typeof interaction.name !== 'string') return undefined;
  return {
    id: interaction.id,
    name: interaction.name,
    ...(typeof message.interaction_actor === 'string' ? { actor: message.interaction_actor } : {}),
    ...(interaction.followup === true ? { followup: true } : {}),
  };
}

/** metadata.interaction for a received `harmony:interaction`, or null. */
export async function interactionMetadata(raw: unknown): Promise<InteractionMetadata | null> {
  const value = raw as Record<string, unknown> | null;
  const id = typeof value?.id === 'string' && UUID.test(value.id) ? value.id.toLowerCase() : null;
  const name = typeof value?.name === 'string' && value.name.length >= 1 && value.name.length <= 100 ? value.name : null;
  if (!id || !name) return null;
  const out: InteractionMetadata = { id, name, ...(value?.followup === true ? { followup: true as const } : {}) };
  const userId = typeof value?.actor === 'string' ? await profileOfActor(value.actor) : null;
  if (userId) out.user_id = userId;
  return out;
}

/** The profile here of an actor URL: an account of this instance, or a stored remote one. */
export async function profileOfActor(actor: string): Promise<string | null> {
  let url: URL;
  try {
    url = new URL(actor);
  } catch {
    return null;
  }
  const supabase = getSupabaseClient();
  if (url.host.toLowerCase() === config.INSTANCE_DOMAIN.toLowerCase()) {
    const username = url.pathname.match(/^\/users\/([A-Za-z0-9_]+)$/)?.[1];
    if (!username) return null;
    const { data } = await supabase.from('profiles').select('id').eq('is_local', true).eq('username', username).maybeSingle();
    return (data?.id as string | undefined) ?? null;
  }
  const { data } = await supabase.from('profiles').select('id').eq('federated_id', actor).eq('is_local', false).maybeSingle();
  return (data?.id as string | undefined) ?? null;
}
