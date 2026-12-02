/**
 * Accounts named by bot cards (utils/cardParts.ts), between row ids here and actor URLs on the
 * wire. A received card names only accounts already known here, as a mention does: nothing is
 * fetched or created for it.
 */

import { getSupabaseClient } from '../config/supabase.js';
import config from '../config/index.js';
import { actorUrl, cardActorUrls, cardUserIds, withCardActorUrls, withLocalCardUsers } from './cardParts.js';

/** Accounts of one message's cards: three cards of one media and 37 items each. */
const MAX_ACCOUNTS = 120;

const localUsername = (url: URL): string | null => {
  if (url.hostname.toLowerCase() !== String(config.INSTANCE_DOMAIN || '').toLowerCase()) return null;
  const name = url.pathname.match(/^\/users\/([^/]+)$/)?.[1];
  if (!name) return null;
  try {
    return decodeURIComponent(name).toLowerCase();
  } catch {
    return null;
  }
};

/** Received content with each card's actor URLs as local profile ids; unknown accounts left out. */
export async function withKnownCardUsers(content: any[]): Promise<any[]> {
  const urls = cardActorUrls(content).slice(0, MAX_ACCOUNTS);
  if (urls.length === 0) return content;

  const local = new Map<string, string>();
  const remote: string[] = [];
  for (const href of urls) {
    const name = localUsername(new URL(href));
    if (name) local.set(name, href);
    else remote.push(href);
  }

  const supabase = getSupabaseClient();
  const profiles = new Map<string, string>();
  if (local.size > 0) {
    const { data } = await supabase.from('profiles').select('id, username')
      .eq('is_local', true).in('username', [...local.keys()]);
    for (const p of data ?? []) {
      const href = local.get(String(p.username).toLowerCase());
      if (href) profiles.set(href, p.id);
    }
  }
  if (remote.length > 0) {
    const { data } = await supabase.from('profiles').select('id, federated_id')
      .eq('is_local', false).in('federated_id', remote);
    for (const p of data ?? []) {
      const href = actorUrl(p.federated_id);
      if (href) profiles.set(href, p.id);
    }
  }
  return withLocalCardUsers(content, profiles);
}

/**
 * Sets `card_actors` on rows whose cards name accounts: row id to actor URL, for
 * channelMessageActivity. One read for all rows.
 */
export async function withCardActors(supabase: any, rows: any[]): Promise<void> {
  const ids = [...new Set(rows.flatMap((m) => cardUserIds(m?.content).slice(0, MAX_ACCOUNTS)))];
  if (ids.length === 0) return;
  const found: any[] = [];
  for (let i = 0; i < ids.length; i += MAX_ACCOUNTS) {
    const { data } = await supabase.from('profiles').select('id, username, is_local, federated_id')
      .in('id', ids.slice(i, i + MAX_ACCOUNTS));
    found.push(...(data ?? []));
  }
  const actors = new Map<string, string>();
  for (const p of found) {
    const url = p.is_local
      ? actorUrl(`https://${config.INSTANCE_DOMAIN}/users/${encodeURIComponent(p.username)}`)
      : actorUrl(p.federated_id);
    if (url) actors.set(String(p.id).toLowerCase(), url);
  }
  for (const m of rows) {
    if (cardUserIds(m?.content).length > 0) m.card_actors = actors;
  }
}

/** Stored content as sent: card accounts as actor URLs (`message.card_actors`), others left out. */
export function contentWithCardActors(content: any, actors: Map<string, string> | undefined): any {
  return Array.isArray(content) ? withCardActorUrls(content, actors ?? new Map()) : content;
}
