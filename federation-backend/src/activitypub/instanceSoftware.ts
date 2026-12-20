/**
 * Receiving software of a remote instance, as the encoding family of favourites and emoji
 * reactions sent to it. See postEngagement.ts for what each family receives.
 *
 * federated_instances.software is shared by every process. A value without
 * metadata.software_source is an admin's and is the answer as is. A lookup reads NodeInfo
 * (/.well-known/nodeinfo, schema 2.0 or 2.1) once NODEINFO_TTL_MS has passed since its last
 * answer (metadata.nodeinfo_read_at) and NODEINFO_RETRY_MS since the last attempt
 * (metadata.software_checked_at), admin-set rows included; for a Harmony instance both are
 * HARMONY_NODEINFO_TTL_MS, as its version decides what it is sent (harmonyHostsSince). Each read
 * stores software.name, software.version, usage.users.total and usage.localPosts through
 * record_instance_nodeinfo. Without a NodeInfo answer the software comes from actor and
 * object documents (detectSoftwareFromDocument): those this process fetches, reported
 * through noteDocumentSoftware, and ap_actor_cache rows for the host, written through
 * record_instance_software. Each process caches an answer for CACHE_TTL_MS.
 */

import { getSupabaseClient } from '../config/supabase.js';
import { safeFetch } from '../utils/ssrfProtection.js';
import { SignatureService } from './SignatureService.js';
import { logger } from '../utils/logger.js';

export type EngagementFamily = 'mastodon' | 'misskey' | 'emojiReact';

/**
 * One favourite per account and status; any Undo Like removes it; no emoji reactions.
 * PeerTube: one like per account and video, and its inbox refuses EmojiReact as an unknown
 * activity type.
 */
const MASTODON_FAMILY = new Set(['mastodon', 'glitch-soc', 'hometown', 'gotosocial', 'peertube']);

/** One reaction per account and note; any Like replaces it, any Undo deletes it. */
const MISSKEY_FAMILY = new Set([
  'misskey', 'sharkey', 'firefish', 'calckey', 'foundkey', 'iceshrimp', 'cherrypick',
  'catodon', 'meisskey', 'magnetar',
]);

/** NodeInfo software.name, compared lowercased. Unknown software is FEP-c0e0 EmojiReact. */
export function engagementFamily(software: string | null | undefined): EngagementFamily {
  const name = (software ?? '').trim().toLowerCase();
  if (MASTODON_FAMILY.has(name)) return 'mastodon';
  if (MISSKEY_FAMILY.has(name)) return 'misskey';
  return 'emojiReact';
}

const CACHE_TTL_MS = 3600_000;
const NODEINFO_TTL_MS = 24 * 3600_000;
const NODEINFO_RETRY_MS = 6 * 3600_000;
const HARMONY_NODEINFO_TTL_MS = 3600_000;
const NODEINFO_TIMEOUT_MS = 5_000;
const CACHED_ACTORS_READ = 5;

const cache = new Map<string, { software: string | null; expires: number }>();
const inFlight = new Map<string, Promise<string | null>>();
const reported = new Map<string, { software: string; expires: number }>();

/** Drops the cached software of one host, or of all. */
export function forgetInstanceSoftware(host?: string): void {
  if (host) {
    cache.delete(host.toLowerCase());
    reported.delete(host.toLowerCase());
  } else {
    cache.clear();
    reported.clear();
  }
}

/** `_misskey_` keys Harmony and other software emit for compatibility; not evidence. */
const BORROWED_MISSKEY_KEYS = new Set(['_misskey_quote', '_misskey_reaction']);

/** Context terms and keys only Misskey and its forks write. */
const MISSKEY_MARKERS = ['isCat', '_misskey_content', '_misskey_summary', '_misskey_votes',
  '_misskey_followedMessage', '_misskey_requireSigninToViewContents', '_misskey_license'];

/** Harmony's extension namespace; the other two are its names before 1.8.12. */
const HARMONY_NAMESPACES = ['https://mony.lol/ns#', 'https://har.mony.lol/ns#', 'https://harmonyapp.dev/ns#'];

/**
 * Software named by an actor or object document's @context and keys, or null.
 *   Harmony           its extension namespace; checked first, since its Person borrows
 *                     joinmastodon.org/ns terms (indexable, featured)
 *   Pleroma, Akkoma   the litepub-0.1 context; Akkoma adds smithereen.software/ns or the
 *                     FEP-2c59 webfinger context (utils.ex make_json_ld_header)
 *   GoToSocial        gotosocial.org/ns
 *   Misskey family    isCat or a Misskey-only `_misskey_` term; joinsharkey.org/ns and
 *                     joinfirefish.org/ns name the fork (misc/contexts.ts)
 *   Mastodon          joinmastodon.org/ns with featuredTags, indexable, memorial,
 *                     attributionDomains or the ostatus namespace
 * `_misskey_quote` and `_misskey_reaction` are written by Harmony and others and decide
 * nothing.
 */
export function detectSoftwareFromDocument(doc: unknown): string | null {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null;
  const d = doc as Record<string, unknown>;
  let context: string;
  try {
    context = JSON.stringify(d['@context'] ?? '');
  } catch {
    return null;
  }
  const has = (s: string) => context.includes(s);
  const nested = d.object && typeof d.object === 'object' ? Object.keys(d.object as object) : [];
  const keys = [...Object.keys(d), ...nested];

  if (HARMONY_NAMESPACES.some((ns) => has(`"${ns}"`))) return 'harmony';
  if (has('litepub')) {
    return has('smithereen.software/ns') || has('purl.archive.org/socialweb/webfinger') ? 'akkoma' : 'pleroma';
  }
  if (has('gotosocial.org/ns')) return 'gotosocial';

  const misskeyKey = keys.some((k) => k === 'isCat' || (k.startsWith('_misskey_') && !BORROWED_MISSKEY_KEYS.has(k)));
  const misskeyTerm = has('misskey-hub.net/ns') && MISSKEY_MARKERS.some((m) => has(`"${m}"`));
  if (misskeyKey || misskeyTerm) {
    if (has('joinsharkey.org/ns')) return 'sharkey';
    if (has('joinfirefish.org/ns')) return 'firefish';
    return 'misskey';
  }

  if (has('joinmastodon.org/ns')
      && ['"featuredTags"', '"indexable"', '"memorial"', '"attributionDomains"', 'ostatus.org'].some(has)) {
    return 'mastodon';
  }
  return null;
}

function hostnameOf(host: string): string {
  try {
    return new URL(`https://${host}`).hostname;
  } catch {
    return host;
  }
}

async function recordSoftware(host: string, software: string): Promise<string | null | undefined> {
  const { data, error } = await getSupabaseClient().rpc('record_instance_software', {
    p_domain: host,
    p_software: software,
    p_version: null,
    p_source: 'document',
  });
  if (error) {
    logger.debug(`record_instance_software(${host}, document) failed: ${error.message}`);
    return undefined;
  }
  return typeof data === 'string' && data ? data : null;
}

/** What a NodeInfo 2.x document says of its instance. */
export interface NodeinfoFacts {
  /** software.name, lowercased. */
  software: string;
  version: string | null;
  /** usage.users.total; null when absent. */
  users: number | null;
  /** usage.localPosts; null when absent. */
  posts: number | null;
}

const INT_MAX = 2_147_483_647;

function usageCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.min(Math.floor(value), INT_MAX)
    : null;
}

/** Facts of a NodeInfo document, or null when it names no software (1..64 characters). */
export function nodeinfoFacts(doc: any): NodeinfoFacts | null {
  const name = typeof doc?.software?.name === 'string' ? doc.software.name.trim().toLowerCase() : '';
  if (!name || name.length > 64) return null;
  const version = typeof doc.software.version === 'string' ? doc.software.version : null;
  return { software: name, version, users: usageCount(doc.usage?.users?.total), posts: usageCount(doc.usage?.localPosts) };
}

/**
 * Stores one NodeInfo read of `host` through record_instance_nodeinfo; null `facts` is an
 * unanswered attempt. `create` adds a missing federated_instances row; without it a host
 * with no row is left alone. Returns the software in effect (null when unknown or without
 * a row), or undefined when the write failed.
 */
export async function recordInstanceNodeinfo(
  host: string,
  facts: NodeinfoFacts | null,
  create: boolean,
): Promise<string | null | undefined> {
  const key = host.toLowerCase();
  let data: unknown;
  try {
    const answer = await getSupabaseClient().rpc('record_instance_nodeinfo', {
      p_domain: key,
      p_software: facts?.software ?? null,
      p_version: facts?.version ?? null,
      p_user_count: facts?.users ?? null,
      p_status_count: facts?.posts ?? null,
      p_create: create,
    });
    if (answer.error) throw new Error(answer.error.message);
    data = answer.data;
  } catch (err) {
    logger.debug(`record_instance_nodeinfo(${key}) failed: ${(err as Error)?.message ?? err}`);
    return undefined;
  }
  const software = typeof data === 'string' && data ? data : null;
  if (software) cache.set(key, { software, expires: Date.now() + CACHE_TTL_MS });
  return software;
}

/**
 * Reports a document served from `url`, or pushed by the actor `url` names. Only the first
 * sighting of a software per host per CACHE_TTL_MS is written.
 */
export function noteDocumentSoftware(url: string, doc: unknown): void {
  let software: string | null;
  let key: string;
  try {
    software = detectSoftwareFromDocument(doc);
    key = new URL(url).host.toLowerCase();
  } catch {
    return;
  }
  if (!software || !key) return;
  const now = Date.now();
  const seen = reported.get(key);
  if (seen && seen.software === software && seen.expires > now) return;
  reported.set(key, { software, expires: now + CACHE_TTL_MS });

  recordSoftware(key, software)
    .then((stored) => {
      if (stored !== undefined) cache.set(key, { software: stored, expires: Date.now() + CACHE_TTL_MS });
    })
    .catch((err) => logger.debug(`Recording the software of ${key} failed: ${(err as Error)?.message ?? err}`));
}

async function fetchNodeinfo(host: string): Promise<NodeinfoFacts | null> {
  try {
    const wellKnown = await safeFetch(`https://${host}/.well-known/nodeinfo`, {
      headers: { Accept: 'application/json' },
      timeoutMs: NODEINFO_TIMEOUT_MS,
    });
    if (!wellKnown.ok) return null;
    const links = (await wellKnown.json())?.links;
    if (!Array.isArray(links)) return null;
    const href = links.find((l: any) =>
      typeof l?.rel === 'string' && /nodeinfo\.diaspora\.software\/ns\/schema\/2\.[01]$/.test(l.rel))?.href;
    if (typeof href !== 'string') return null;

    // The href is remote input; safeFetch validates every hop. Signed: an
    // instance in authorized fetch mode may refuse unsigned NodeInfo reads.
    const nodeinfo = await SignatureService.signedApFetch(href, {
      headers: { Accept: 'application/json' },
      timeoutMs: NODEINFO_TIMEOUT_MS,
    });
    if (!nodeinfo.ok) return null;
    return nodeinfoFacts(await nodeinfo.json());
  } catch (err) {
    logger.debug(`NodeInfo lookup failed for ${host}: ${(err as Error)?.message ?? err}`);
    return null;
  }
}

/** Software named by the newest cached actor documents of the host. */
async function softwareFromCachedActors(host: string): Promise<string | null> {
  const { data } = await getSupabaseClient()
    .from('ap_actor_cache')
    .select('actor_data')
    .eq('domain', hostnameOf(host))
    .order('last_fetched_at', { ascending: false })
    .limit(CACHED_ACTORS_READ);
  for (const row of data ?? []) {
    const software = detectSoftwareFromDocument(row?.actor_data);
    if (software) return software;
  }
  return null;
}

/**
 * True when NodeInfo is to be read: NODEINFO_TTL_MS after its last answer and
 * NODEINFO_RETRY_MS after the last attempt, HARMONY_NODEINFO_TTL_MS after both for a Harmony
 * instance. A row written before nodeinfo_read_at existed counts its last attempt as answered
 * when NodeInfo named its software.
 */
function nodeinfoDue(meta: Record<string, any>, answeredBefore: boolean, now: number, harmony: boolean): boolean {
  const checkedAt = Date.parse(meta.software_checked_at ?? '') || 0;
  const readAt = Date.parse(meta.nodeinfo_read_at ?? '') || (answeredBefore ? checkedAt : 0);
  if (harmony) return now - readAt > HARMONY_NODEINFO_TTL_MS && now - checkedAt > HARMONY_NODEINFO_TTL_MS;
  return now - readAt > NODEINFO_TTL_MS && now - checkedAt > NODEINFO_RETRY_MS;
}

async function lookupSoftware(host: string): Promise<string | null> {
  const supabase = getSupabaseClient();
  const { data: row } = await supabase
    .from('federated_instances')
    .select('software, metadata')
    .eq('domain', host)
    .maybeSingle();

  const meta = row?.metadata && typeof row.metadata === 'object' ? row.metadata : {};
  const raw = typeof row?.software === 'string' ? row.software.trim().toLowerCase() : '';
  const stored = raw && raw !== 'unknown' ? raw : null;
  const source = typeof meta.software_source === 'string' ? meta.software_source : null;
  const adminSet = !!stored && !source;

  let current = stored;
  if (nodeinfoDue(meta, source === 'nodeinfo' && !!stored, Date.now(), stored === 'harmony')) {
    const facts = await fetchNodeinfo(host);
    const recorded = await recordInstanceNodeinfo(host, facts, true);
    if (recorded !== undefined) current = recorded;
    else if (facts && !adminSet) current = facts.software;
    if (facts) return current;
  }
  if (adminSet || (current && source === 'nodeinfo')) return current;

  const detected = await softwareFromCachedActors(host);
  if (detected && detected !== current) {
    const recorded = await recordSoftware(host, detected);
    return recorded === undefined ? detected : recorded;
  }
  return current;
}

/**
 * Software name of `host` (URL host, lowercased), or null when unknown. `fresh` skips this
 * process's cache: the stored row is read, and NodeInfo where it is due.
 */
export async function instanceSoftware(host: string, fresh = false): Promise<string | null> {
  const key = host.toLowerCase();
  const hit = cache.get(key);
  if (!fresh && hit && hit.expires > Date.now()) return hit.software;

  let pending = inFlight.get(key);
  if (!pending) {
    pending = lookupSoftware(key)
      .catch((err) => {
        logger.debug(`Software lookup failed for ${key}: ${(err as Error)?.message ?? err}`);
        return null;
      })
      .then((software) => {
        cache.set(key, { software, expires: Date.now() + CACHE_TTL_MS });
        inFlight.delete(key);
        return software;
      });
    inFlight.set(key, pending);
  }
  return pending;
}

export async function instanceEngagementFamily(host: string): Promise<EngagementFamily> {
  return engagementFamily(await instanceSoftware(host));
}

/**
 * `version` is `since` or later: major.minor.patch compared as numbers; a leading `v` and
 * anything after the patch number are ignored. Anything else is older.
 */
export function versionAtLeast(version: unknown, since: readonly number[]): boolean {
  const parts = typeof version === 'string' ? /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim()) : null;
  if (!parts) return false;
  for (let i = 0; i < since.length; i++) {
    const n = Number(parts[i + 1]);
    if (n !== since[i]) return n > since[i];
  }
  return true;
}

/**
 * Hosts among `hosts` whose last NodeInfo read answered Harmony `since` or later. Each host is
 * looked up first as instanceSoftware(host, true) does, so a Harmony instance's NodeInfo is at
 * most HARMONY_NODEINFO_TTL_MS old: a rollback is seen within that. A last read left unanswered
 * (software_checked_at after nodeinfo_read_at), other or unknown software, and a failed read of
 * the rows count as older.
 */
export async function harmonyHostsSince(hosts: string[], since: readonly number[]): Promise<Set<string>> {
  const keys = [...new Set(hosts.map((h) => h.toLowerCase()))];
  if (keys.length === 0) return new Set();
  await Promise.all(keys.map((h) => instanceSoftware(h, true).catch(() => null)));
  const { data, error } = await getSupabaseClient()
    .from('federated_instances')
    .select('domain, software, version, metadata')
    .in('domain', keys);
  if (error) {
    logger.warn(`Versions of ${keys.join(', ')} not read: ${error.message}`);
    return new Set();
  }
  return new Set((data ?? [])
    .filter((row: any) => {
      const meta = row.metadata && typeof row.metadata === 'object' ? row.metadata : {};
      const readAt = Date.parse(meta.nodeinfo_read_at ?? '') || 0;
      const checkedAt = Date.parse(meta.software_checked_at ?? '') || 0;
      return String(row.software ?? '').toLowerCase() === 'harmony' && readAt > 0 && readAt >= checkedAt
        && versionAtLeast(row.version, since);
    })
    .map((row: any) => String(row.domain).toLowerCase()));
}
