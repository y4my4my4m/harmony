import { getSupabaseClient } from '../config/supabase.js';
import { SignatureService } from './SignatureService.js';
import { BlockedInstancesCache } from '../services/BlockedInstancesCache.js';
import { performanceMonitor } from '../services/PerformanceMonitor.js';
import { logger } from '../utils/logger.js';
import { validateExternalUrl, safeFetch } from '../utils/ssrfProtection.js';
import { isDeferredEngagement } from './deferredEngagement.js';
import { outboundAllows } from '../services/FederationSwitches.js';

type RequestSigner = (
  targetUrl: string,
  method: string,
  body: unknown,
) => Promise<{ headers: Record<string, string>; digest?: string }>;

/**
 * Whose key signs a delivery: a local profile id, or the Group actor of a local server for
 * an activity whose actor is that Group.
 */
export type DeliverySigner = string | { serverId: string };

function requestSigner(signer: DeliverySigner): RequestSigner {
  if (typeof signer === 'string') {
    return (url, method, body) => SignatureService.signRequest(url, method, body, signer);
  }
  return async (url, method, body) => {
    // Loaded on use: ServerActor reads config, which validates the environment on import.
    const { signAsServer } = await import('./ServerActor.js');
    return signAsServer(signer.serverId, url, method, body);
  };
}

/** federation_delivery_queue sender columns of a signer. */
function senderColumns(signer: DeliverySigner): Record<string, string> {
  return typeof signer === 'string' ? { sender_id: signer } : { sender_server_id: signer.serverId };
}

const MAX_CONCURRENT_DOMAINS = 10;

/**
 * Priority of a paced delivery (DeliveryQueue.pace), the lowest: every other delivery and its
 * retries are taken first.
 */
export const PACED_PRIORITY = 10;
/**
 * Paced deliveries due to one inbox per minute. Harmony before 1.9.10 answers 429 past 60
 * inbox activities a minute from one signer host (rateLimit.ts instanceInboxLimit); half of
 * that is left to live deliveries.
 */
const PACED_PER_MINUTE = 30;
/** Time between the due times of an inbox's paced rows. */
const PACED_STEP_MS = 60_000 / PACED_PER_MINUTE;
/** Instances whose rows of priority 1 to 9 one processQueue pass takes. */
const LIVE_PASS_INSTANCES = 50;
/** Paced rows one processQueue pass takes. */
const PACED_PASS_ROWS = 250;
/**
 * Deliveries to one instance (inbox URL host) per processQueue pass: PACED_PER_MINUTE at the
 * worker's one pass per 30 s. Its live rows go first and take at most this many; its paced rows
 * fill the rest.
 */
const DOMAIN_PASS_BUDGET = PACED_PER_MINUTE / 2;
/** Paced rows per insert. */
const PACED_INSERT_ROWS = 500;
/** Age past which a delivered or cancelled row is deleted (pruneFinished); nothing reads them. */
const FINISHED_KEEP_MS = 3 * 24 * 3600_000;
/** Ids per prune delete: 100 UUIDs keep its URL near 4 KB; Kong 3.9 answers 414 to 8.2 KB (210 ids). */
const PRUNE_BATCH = 100;
/** Deletes per pruneFinished run. */
const PRUNE_BATCHES = 50;

/**
 * Attempts per queued delivery: the immediate one and 16 retries, as Mastodon's
 * DeliveryWorker (retry: 16). With retryDelayMs they span about 4.9 days, inside the 7 days
 * after which update_endpoint_health marks a failing endpoint dead.
 */
export const DELIVERY_MAX_ATTEMPTS = 17;
/** Age of the failing-domain list past which a signed request reads it again (noteSignedRequest). */
export const FAILING_DOMAINS_READ_MS = 10_000;
const RETRY_BASE_MS = 5 * 60 * 1000;
const RETRY_CAP_MS = 12 * 60 * 60 * 1000;

/** Delay before the next attempt once `attempts` have failed: 5 minutes, doubling, at most 12 hours. */
export function retryDelayMs(attempts: number): number {
  return Math.min(RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1), RETRY_CAP_MS);
}

/**
 * HTTP statuses a redelivery cannot fix: 4xx except 401, 408 and 429.
 * Mirrors Mastodon DeliveryWorker#response_error_unsalvageable?.
 */
export function isUnsalvageableStatus(status?: number): boolean {
  return status !== undefined && status >= 400 && status < 500 && status !== 401 && status !== 408 && status !== 429;
}

/** Outcome of one immediate delivery attempt. */
export interface DirectDeliveryResult {
  delivered: boolean;
  /** False when queueing a retry is pointless (blocked, dead, unsafe, unsalvageable). */
  retry: boolean;
}

/**
 * A queued row's attempt. 'unreachable': the request got no answer (DNS, connect, timeout).
 * 'settled': a paced row refused by a block, outbound federation off or a dead endpoint, failed
 * or cancelled with the other paced rows of its inbox (settle).
 */
type QueuedOutcome = 'delivered' | 'failed' | 'unreachable' | 'settled';

function parseInboxDomain(inboxUrl: string): string | null {
  try {
    return new URL(inboxUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
}

async function runWithConcurrencyLimit<T>(
  tasks: (() => Promise<T>)[],
  limit: number
): Promise<PromiseSettledResult<T>[]> {
  if (tasks.length === 0) {
    return [];
  }

  const results: PromiseSettledResult<T>[] = [];
  let idx = 0;

  async function next(): Promise<void> {
    while (idx < tasks.length) {
      const i = idx++;
      try {
        const value = await tasks[i]();
        results[i] = { status: 'fulfilled', value };
      } catch (reason: any) {
        results[i] = { status: 'rejected', reason };
      }
    }
  }

  const workerCount = Math.max(1, Math.min(limit, tasks.length));
  const workers = Array.from({ length: workerCount }, () => next());
  await Promise.all(workers);
  return results;
}

interface QueueItem {
  id: string;
  activity_data: any;
  target_inbox_url: string;  // Database uses target_inbox_url (not target_inbox)
  sender_id: string | null;  // May be NULL for legacy items
  sender_server_id?: string | null;  // Group signer; sender_id is NULL
  actor_username: string | null;  // Fallback for resolving sender
  priority?: number | null;
  attempts: number;
  max_attempts: number;
  next_attempt_at: string;  // Database column name (not next_retry_at)
}

/**
 * The activity an attempt sends: a deferred engagement is built now (postEngagement.ts),
 * anything else is sent as queued. Null: nothing is left to send.
 */
async function resolvePayload(activityData: any): Promise<any | null> {
  if (!isDeferredEngagement(activityData)) return activityData;
  // Loaded on use: postEngagement imports this module.
  const { resolveDeferredEngagement } = await import('./postEngagement.js');
  return resolveDeferredEngagement(activityData);
}

export class DeliveryQueue {
  /**
   * Add an activity to the delivery queue and try to deliver immediately
   * For realtime federation - tries immediate delivery first, queues only if it fails
   */
  static async enqueue(
    activityData: any,
    targetInbox: string,
    signer: DeliverySigner,
    priority: number = 5
  ): Promise<void> {
    logger.info(`Attempting immediate delivery to ${targetInbox}`);
    
    // Try immediate delivery first (realtime!)
    try {
      const result = await this.deliverActivityDirect(
        activityData,
        targetInbox,
        signer
      );

      if (result.delivered) {
        logger.info(`Immediate delivery succeeded to ${targetInbox}`);
        return; // Success! No need to queue
      }
      if (!result.retry) {
        logger.info(`Not queueing a retry to ${targetInbox}`);
        return;
      }
    } catch (error) {
      logger.warn(`Immediate delivery failed, queuing for retry:`, error);
    }
    
    // Immediate delivery failed - queue it for retry
    const supabase = getSupabaseClient();

    const targetDomain = parseInboxDomain(targetInbox);
    if (!targetDomain) {
      logger.warn(`Invalid inbox URL, cannot queue for retry: ${targetInbox}`);
      return;
    }

    const { error } = await supabase.from('federation_delivery_queue').insert({
      activity_data: activityData,
      target_inbox_url: targetInbox,  // Database uses target_inbox_url
      target_domain: targetDomain,
      ...senderColumns(signer),
      priority,
      status: 'pending',
      attempts: 1, // Already tried once
      max_attempts: DELIVERY_MAX_ATTEMPTS,
      next_attempt_at: new Date(Date.now() + retryDelayMs(1)).toISOString(),
      last_attempt_at: new Date().toISOString(),
    });

    if (error) {
      logger.error('Failed to queue delivery for retry:', error);
      throw error;
    }

    logger.info(`Queued for retry: ${targetInbox} (will retry in ${retryDelayMs(1) / 60000} minutes)`);
  }

  /**
   * Queues `activities` for `targetInbox` with no immediate attempt, at PACED_PRIORITY, one due
   * every PACED_STEP_MS: after the inbox's last untried paced row outside a batch holding a row in
   * retry (federation_paced_after), or from now. The rows share created_at, the batch's key
   * (federation_paced_hold). Nothing is queued to a blocked instance or a dead endpoint. Throws
   * when a row is not stored.
   */
  static async pace(activities: any[], targetInbox: string, signer: DeliverySigner): Promise<void> {
    if (activities.length === 0) return;
    const targetDomain = parseInboxDomain(targetInbox);
    if (!targetDomain) {
      logger.warn(`Invalid inbox URL, nothing paced: ${targetInbox}`);
      return;
    }
    if (BlockedInstancesCache.isBlocked(targetDomain) || await this.isEndpointDead(targetInbox)) {
      logger.info(`Nothing paced to ${targetInbox}: blocked or dead`);
      return;
    }

    const supabase = getSupabaseClient();
    const { data: last, error: lastError } = await supabase.rpc('federation_paced_after', { p_inbox: targetInbox });
    if (lastError) logger.warn(`Last paced delivery to ${targetInbox} not read: ${lastError.message}`);
    const queuedAt = new Date().toISOString();
    const start = Math.max(Date.now(), (Date.parse(typeof last === 'string' ? last : '') || 0) + PACED_STEP_MS);

    for (let from = 0; from < activities.length; from += PACED_INSERT_ROWS) {
      const rows = activities.slice(from, from + PACED_INSERT_ROWS).map((activity, i) => ({
        activity_data: activity,
        target_inbox_url: targetInbox,
        target_domain: targetDomain,
        ...senderColumns(signer),
        priority: PACED_PRIORITY,
        status: 'pending',
        attempts: 0,
        max_attempts: DELIVERY_MAX_ATTEMPTS,
        created_at: queuedAt,
        next_attempt_at: new Date(start + (from + i) * PACED_STEP_MS).toISOString(),
      }));
      const { error } = await supabase.from('federation_delivery_queue').insert(rows);
      if (error) {
        logger.error(`Paced deliveries to ${targetInbox} not queued:`, error);
        throw error;
      }
    }
    logger.info(`Paced ${activities.length} deliveries to ${targetInbox} over ${Math.ceil(activities.length / PACED_PER_MINUTE)} min`);
  }

  /**
   * Deletes delivered and cancelled rows queued over FINISHED_KEEP_MS ago, PRUNE_BATCH at a
   * time, at most PRUNE_BATCHES times a run. Returns the rows deleted.
   */
  static async pruneFinished(now: number = Date.now()): Promise<number> {
    const supabase = getSupabaseClient();
    const before = new Date(now - FINISHED_KEEP_MS).toISOString();
    let deleted = 0;
    for (let i = 0; i < PRUNE_BATCHES; i++) {
      const { data, error } = await supabase
        .from('federation_delivery_queue')
        .select('id')
        .in('status', ['delivered', 'cancelled'])
        .lt('created_at', before)
        .limit(PRUNE_BATCH);
      if (error) {
        logger.warn(`Finished deliveries not read: ${error.message}`);
        break;
      }
      const ids = (data ?? []).map((row: { id: string }) => row.id);
      if (ids.length === 0) break;
      const { error: deleteError } = await supabase.from('federation_delivery_queue').delete().in('id', ids);
      if (deleteError) {
        logger.warn(`Finished deliveries not deleted: ${deleteError.message}`);
        break;
      }
      deleted += ids.length;
      if (ids.length < PRUNE_BATCH) break;
    }
    return deleted;
  }

  /** A processQueue pass is running in this process. */
  private static draining = false;

  /**
   * Delivers due rows of the queue, read by instance (federation_due_deliveries): rows of priority
   * 1 to 9 of up to LIVE_PASS_INSTANCES, other ones each pass when more are due, each instance's
   * by priority and age, up to DOMAIN_PASS_BUDGET, then paced rows (PACED_PRIORITY) by due time,
   * each instance's up to DOMAIN_PASS_BUDGET less its live rows of the pass. Instances (inbox URL
   * host) run concurrently (up to MAX_CONCURRENT_DOMAINS), each one's rows in sequence, live first.
   * An instance's lane stops at its first unreachable attempt, and its paced rows at their first
   * failed one. A call made while a pass runs returns at once: rows carry no claim, so two passes
   * would deliver them twice.
   */
  static async processQueue(): Promise<{
    processed: number;
    succeeded: number;
    failed: number;
  }> {
    if (this.draining) return { processed: 0, succeeded: 0, failed: 0 };
    this.draining = true;
    try {
      return await this.drainQueue();
    } finally {
      this.draining = false;
    }
  }

  private static async drainQueue(): Promise<{
    processed: number;
    succeeded: number;
    failed: number;
  }> {
    const supabase = getSupabaseClient();
    const { data: due, error } = await supabase.rpc('federation_due_deliveries', {
      p_now: new Date().toISOString(),
      p_live_rows: LIVE_PASS_INSTANCES * DOMAIN_PASS_BUDGET,
      p_paced_rows: PACED_PASS_ROWS,
      p_instance_rows: DOMAIN_PASS_BUDGET,
    });
    if (error) {
      logger.warn(`Queued deliveries not read: ${error.message}`);
      return { processed: 0, succeeded: 0, failed: 0 };
    }
    const rows = (Array.isArray(due) ? due : []) as QueueItem[];

    const domainOf = (item: QueueItem) => {
      try {
        return new URL(item.target_inbox_url).host.toLowerCase();
      } catch {
        return '__invalid__';
      }
    };
    const byDomain = new Map<string, { live: QueueItem[]; paced: QueueItem[] }>();
    const lanesOf = (domain: string) => {
      let lanes = byDomain.get(domain);
      if (!lanes) byDomain.set(domain, lanes = { live: [], paced: [] });
      return lanes;
    };
    for (const item of rows) {
      if (item.priority === PACED_PRIORITY) continue;
      const lanes = lanesOf(domainOf(item));
      if (lanes.live.length < DOMAIN_PASS_BUDGET) lanes.live.push(item);
    }
    for (const item of rows) {
      if (item.priority !== PACED_PRIORITY) continue;
      const lanes = lanesOf(domainOf(item));
      if (lanes.live.length + lanes.paced.length < DOMAIN_PASS_BUDGET) lanes.paced.push(item);
    }
    for (const [domain, lanes] of byDomain) {
      if (lanes.live.length === 0 && lanes.paced.length === 0) byDomain.delete(domain);
    }
    if (byDomain.size === 0) {
      return { processed: 0, succeeded: 0, failed: 0 };
    }

    let succeeded = 0;
    let failed = 0;
    let processed = 0;

    const domainEntries = Array.from(byDomain.entries());
    const domainTasks = domainEntries.map(
      ([_domain, lanes]) => async () => {
        let s = 0;
        let f = 0;
        for (const item of lanes.live) {
          const outcome = await this.deliverActivity(item);
          if (outcome === 'delivered') s++;
          else f++;
          if (outcome === 'unreachable') return { s, f };
        }
        const settled = new Set<string>();
        for (const item of lanes.paced) {
          if (settled.has(item.target_inbox_url)) continue;
          const outcome = await this.deliverActivity(item);
          if (outcome === 'delivered') {
            s++;
            continue;
          }
          f++;
          if (outcome !== 'settled') break;
          settled.add(item.target_inbox_url);
        }
        return { s, f };
      }
    );

    const results = await runWithConcurrencyLimit(domainTasks, MAX_CONCURRENT_DOMAINS);

    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      if (r.status === 'fulfilled') {
        succeeded += r.value.s;
        failed += r.value.f;
        processed += r.value.s + r.value.f;
      } else {
        const itemCount = domainEntries[i][1].live.length + domainEntries[i][1].paced.length;
        failed += itemCount;
        processed += itemCount;
        logger.error(`Domain delivery batch failed (${domainEntries[i][0]}):`, r.reason);
      }
    }

    logger.info(
      `Processed ${processed} deliveries across ${byDomain.size} domains: ` +
      `${succeeded} succeeded, ${failed} failed`
    );

    return { processed, succeeded, failed };
  }

  /**
   * Check if an endpoint is marked as dead
   * Returns false if no record exists (endpoint not yet tracked)
   */
  private static async isEndpointDead(endpointUrl: string): Promise<boolean> {
    try {
      const supabase = getSupabaseClient();
      const { data, error } = await supabase
        .from('federation_endpoint_health')
        .select('is_dead')
        .eq('endpoint_url', endpointUrl)
        .maybeSingle();
      
      if (error || !data) {
        return false;
      }
      
      return data.is_dead === true;
    } catch (error) {
      logger.warn(`Error checking endpoint health for ${endpointUrl}:`, error);
      return false;
    }
  }

  /**
   * Batch-check which endpoints are marked as dead.
   * Returns a Set of dead endpoint URLs.
   */
  private static async getDeadEndpoints(endpointUrls: string[]): Promise<Set<string>> {
    if (endpointUrls.length === 0) return new Set();
    try {
      const supabase = getSupabaseClient();
      const { data, error } = await supabase
        .from('federation_endpoint_health')
        .select('endpoint_url')
        .in('endpoint_url', endpointUrls)
        .eq('is_dead', true);

      if (error || !data) return new Set();
      return new Set(data.map((d: any) => d.endpoint_url));
    } catch (error) {
      logger.warn('Error batch-checking endpoint health:', error);
      return new Set();
    }
  }

  /**
   * Update endpoint health tracking
   */
  private static async updateEndpointHealth(
    endpointUrl: string,
    domain: string,
    success: boolean,
    httpStatus?: number,
    errorMessage?: string
  ): Promise<void> {
    const supabase = getSupabaseClient();
    const { error } = await supabase.rpc('update_endpoint_health', {
      p_endpoint_url: endpointUrl,
      p_domain: domain,
      p_success: success,
      p_http_status: httpStatus || null,
      p_error_message: errorMessage || null,
    });

    if (error) {
      logger.warn(`Failed to update endpoint health for ${endpointUrl}:`, error);
    }
  }

  /** Domains with a failing or dead endpoint, as last read. */
  private static failingDomains = new Set<string>();
  private static failingDomainsReadAt = Number.NEGATIVE_INFINITY;
  private static failingDomainsRead: Promise<void> | null = null;

  /**
   * A request signed by `signerUrl` arrived, so its domain answers: its failing and dead endpoints
   * are cleared (federation_domain_answered). Mirrors Mastodon's
   * DeliveryFailureTracker.track_inverse_success!, keyed on the signer's domain where Mastodon keys
   * on its inbox and shared inbox. Writes only for a domain read as failing.
   */
  static noteSignedRequest(signerUrl: string | null | undefined): void {
    const domain = signerUrl ? parseInboxDomain(signerUrl) : null;
    if (!domain) return;
    void this.domainAnswered(domain).catch((error) => {
      logger.warn(`Endpoint health of ${domain} not cleared: ${error instanceof Error ? error.message : error}`);
    });
  }

  /** Endpoints of `domain` cleared; 0 when the domain was not read as failing. */
  static async domainAnswered(domain: string): Promise<number> {
    await this.readFailingDomains();
    if (!this.failingDomains.delete(domain)) return 0;
    const { data, error } = await getSupabaseClient().rpc('federation_domain_answered', { p_domain: domain });
    if (error) {
      this.failingDomains.add(domain);
      throw new Error(error.message);
    }
    const cleared = typeof data === 'number' ? data : 0;
    if (cleared > 0) logger.info(`${domain} signed a request: ${cleared} failing endpoint(s) cleared`);
    return cleared;
  }

  /** At most one read per FAILING_DOMAINS_READ_MS, a failed one included. */
  private static readFailingDomains(): Promise<void> {
    if (this.failingDomainsRead) return this.failingDomainsRead;
    if (Date.now() - this.failingDomainsReadAt < FAILING_DOMAINS_READ_MS) return Promise.resolve();
    this.failingDomainsReadAt = Date.now();
    this.failingDomainsRead = (async () => {
      const { data, error } = await getSupabaseClient()
        .from('federation_endpoint_health')
        .select('domain')
        .or('is_dead.eq.true,first_failure_at.not.is.null');
      if (error) throw new Error(error.message);
      this.failingDomains = new Set((data ?? []).map((row: { domain: string }) => row.domain));
    })().finally(() => {
      this.failingDomainsRead = null;
    });
    return this.failingDomainsRead;
  }

  /**
   * Update federation_health (and last_seen via SQL) for instance-level tracking.
   */
  private static async updateFederationHealth(
    domain: string,
    success: boolean,
    latencyMs?: number,
    error?: string
  ): Promise<void> {
    const normalized = domain.toLowerCase();
    const supabase = getSupabaseClient();
    const { error: rpcError } = await supabase.rpc('update_federation_health', {
      p_instance_domain: normalized,
      p_success: success,
      p_latency_ms: latencyMs ?? null,
      p_error: error ?? null,
    });

    if (rpcError) {
      logger.warn(`Failed to update federation health for ${normalized}:`, rpcError);
    }
  }

  /**
   * Record delivery metrics and update federation_health (includes last_seen on success).
   */
  private static recordDeliveryOutcome(
    targetDomain: string,
    success: boolean,
    durationMs: number,
    activityData?: any,
    error?: string
  ): void {
    const activityType = typeof activityData?.type === 'string' ? activityData.type : undefined;
    performanceMonitor.recordMetric('federation_delivery', targetDomain, durationMs, 'ms', {
      labels: {
        target_domain: targetDomain,
        success,
        activity_type: activityType,
      },
    });
    void this.updateFederationHealth(targetDomain, success, durationMs, error);
  }

  /**
   * Deliver directly without queue management (for immediate delivery)
   */
  private static async deliverActivityDirect(
    activityData: any,
    targetInbox: string,
    signer: DeliverySigner
  ): Promise<DirectDeliveryResult> {
    return this.deliverSigned(activityData, targetInbox, requestSigner(signer));
  }

  /** One delivery signed by a local profile or Group. Nothing is queued; a retry is the caller's. */
  static async deliverOnce(
    activityData: any,
    targetInbox: string,
    signer: DeliverySigner
  ): Promise<DirectDeliveryResult> {
    try {
      return await this.deliverActivityDirect(activityData, targetInbox, signer);
    } catch (error) {
      logger.warn(`Delivery to ${targetInbox} failed:`, error);
      return { delivered: false, retry: false };
    }
  }

  /**
   * One delivery signed by the instance actor. Nothing is queued, since
   * federation_delivery_queue.sender_id names a profile; when `retry` is set the
   * retry is the caller's.
   */
  static async deliverAsInstanceActor(
    activityData: any,
    targetInbox: string
  ): Promise<DirectDeliveryResult> {
    // Loaded on use: InstanceActor reads config, which validates the environment on import.
    const { signAsInstanceActor } = await import('./InstanceActor.js');
    return this.deliverSigned(activityData, targetInbox, signAsInstanceActor);
  }

  private static async deliverSigned(
    activityData: any,
    targetInbox: string,
    sign: RequestSigner
  ): Promise<DirectDeliveryResult> {
    const targetDomain = parseInboxDomain(targetInbox);
    if (!targetDomain) {
      logger.warn(`Invalid inbox URL, skipping delivery: ${targetInbox}`);
      return { delivered: false, retry: false };
    }

    if (BlockedInstancesCache.isBlocked(targetDomain)) {
      logger.info(`Skipping delivery to blocked instance: ${targetDomain}`);
      return { delivered: false, retry: false };
    }

    if (!(await outboundAllows(activityData))) {
      logger.info(`Outbound federation is off: ${activityData?.type} ${activityData?.id} to ${targetDomain} dropped`);
      return { delivered: false, retry: false };
    }

    // Check if endpoint is dead before attempting delivery
    const isDead = await this.isEndpointDead(targetInbox);
    if (isDead) {
      logger.info(`Skipping delivery to dead endpoint: ${targetInbox}`);
      return { delivered: false, retry: false };
    }

    // SSRF protection: validate inbox URL before fetching
    try {
      validateExternalUrl(targetInbox);
    } catch (err: any) {
      logger.warn(`SSRF: Blocked delivery to unsafe inbox URL: ${targetInbox} - ${err.message}`);
      return { delivered: false, retry: false };
    }

    let payload: any;
    try {
      payload = await resolvePayload(activityData);
    } catch (error) {
      logger.warn(`Could not build the activity for ${targetInbox}:`, error);
      return { delivered: false, retry: true };
    }
    if (payload === null) {
      logger.info(`Nothing left to send to ${targetInbox}`);
      return { delivered: true, retry: false };
    }

    const startedAt = process.hrtime.bigint();

    try {
      const { headers } = await sign(targetInbox, 'POST', payload);

      headers['Content-Type'] = 'application/activity+json';

      // Send request. safeFetch additionally re-validates URL+DNS per
      // redirect hop and bounds the attempt with a timeout - the outer
      // `validateExternalUrl(targetInbox)` above is kept for the clearer
      // pre-flight log message but is now strictly defense-in-depth.
      const response = await safeFetch(targetInbox, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });

      if (response.ok || response.status === 202) {
        const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
        await this.updateEndpointHealth(targetInbox, targetDomain, true, response.status);
        this.recordDeliveryOutcome(targetDomain, true, durationMs, payload);
        logger.info(`Delivered to ${targetInbox} (${response.status})`);
        return { delivered: true, retry: false };
      } else {
        const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
        await this.updateEndpointHealth(
          targetInbox,
          targetDomain,
          false,
          response.status,
          `HTTP ${response.status}`
        );
        this.recordDeliveryOutcome(
          targetDomain,
          false,
          durationMs,
          payload,
          `HTTP ${response.status}`
        );
        logger.warn(`Failed to deliver to ${targetInbox}: ${response.status}`);
        return { delivered: false, retry: !isUnsalvageableStatus(response.status) };
      }
    } catch (error) {
      const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      await this.updateEndpointHealth(targetInbox, targetDomain, false, undefined, errorMessage);
      this.recordDeliveryOutcome(targetDomain, false, durationMs, payload, errorMessage);
      logger.error(`Delivery error to ${targetInbox}:`, error);
      return { delivered: false, retry: true };
    }
  }

  /**
   * Marks `item` failed or cancelled with `errorMessage`. A paced row takes the paced rows of its
   * inbox due by now with it: what refused it refuses them. `all`: every pending one, due or not.
   */
  private static async settle(
    item: QueueItem,
    status: 'failed' | 'cancelled',
    errorMessage: string,
    all = false,
  ): Promise<QueuedOutcome> {
    const supabase = getSupabaseClient();
    const now = new Date().toISOString();
    const update = supabase
      .from('federation_delivery_queue')
      .update({ status, last_attempt_at: now, error_message: errorMessage });
    if (item.priority !== PACED_PRIORITY) {
      await update.eq('id', item.id);
      return 'failed';
    }
    const paced = update
      .eq('target_inbox_url', item.target_inbox_url)
      .eq('status', 'pending')
      .eq('priority', PACED_PRIORITY);
    const { error } = await (all ? paced : paced.lte('next_attempt_at', now));
    if (error) logger.warn(`Paced deliveries to ${item.target_inbox_url} not settled: ${error.message}`);
    return 'settled';
  }

  /** One attempt of a queued row. */
  private static async deliverActivity(item: QueueItem): Promise<QueuedOutcome> {
    const supabase = getSupabaseClient();

    const targetDomain = parseInboxDomain(item.target_inbox_url);
    if (!targetDomain) {
      await supabase
        .from('federation_delivery_queue')
        .update({
          status: 'failed',
          last_attempt_at: new Date().toISOString(),
          error_message: 'Invalid target inbox URL',
        })
        .eq('id', item.id);
      return 'failed';
    }

    if (BlockedInstancesCache.isBlocked(targetDomain)) {
      logger.info(`Skipping delivery to blocked instance: ${targetDomain}`);
      return this.settle(item, 'failed', 'Instance is blocked');
    }

    if (!(await outboundAllows(item.activity_data))) {
      logger.info(`Outbound federation is off: queued ${item.activity_data?.type} to ${targetDomain} dropped`);
      return this.settle(item, 'cancelled', 'Outbound federation is off');
    }

    // Check if endpoint is dead before attempting delivery
    const isDead = await this.isEndpointDead(item.target_inbox_url);
    if (isDead) {
      logger.info(`Skipping delivery to dead endpoint: ${item.target_inbox_url}`);
      return this.settle(item, 'failed', 'Endpoint marked as dead', true);
    }

    try {
      // Resolve sender_id if missing (legacy items don't have it)
      let senderId = item.sender_id;
      if (!senderId && !item.sender_server_id && item.actor_username) {
        logger.info(`Resolving sender_id from actor_username: ${item.actor_username}`);
        const { data: profile } = await supabase
          .from('profiles')
          .select('id')
          .eq('username', item.actor_username)
          .eq('is_local', true)
          .single();
        
        if (profile) {
          senderId = profile.id;
          await supabase
            .from('federation_delivery_queue')
            .update({ sender_id: senderId })
            .eq('id', item.id);
          logger.info(`Resolved sender_id: ${senderId}`);
        }
      }

      const signer: DeliverySigner | null = senderId
        ? senderId
        : item.sender_server_id ? { serverId: item.sender_server_id } : null;
      if (!signer) {
        throw new Error(`Cannot resolve sender for delivery - no sender_id, sender_server_id or actor_username`);
      }

      // SSRF protection: validate inbox URL before fetching
      try {
        validateExternalUrl(item.target_inbox_url);
      } catch (ssrfErr: any) {
        logger.warn(`SSRF: Blocked queue delivery to unsafe inbox URL: ${item.target_inbox_url} - ${ssrfErr.message}`);
        await supabase
          .from('federation_delivery_queue')
          .update({ status: 'failed', error_message: `SSRF blocked: ${ssrfErr.message}`, last_attempt_at: new Date().toISOString() })
          .eq('id', item.id);
        return 'failed';
      }

      let payload: any;
      try {
        payload = await resolvePayload(item.activity_data);
      } catch (resolveErr: any) {
        await this.handleDeliveryFailure(item, `Could not build the activity: ${resolveErr?.message ?? resolveErr}`);
        return 'failed';
      }
      if (payload === null) {
        await supabase
          .from('federation_delivery_queue')
          .update({
            status: 'cancelled',
            last_attempt_at: new Date().toISOString(),
            error_message: 'Superseded: nothing left to send',
          })
          .eq('id', item.id);
        logger.info(`Nothing left to send to ${item.target_inbox_url}`);
        return 'delivered';
      }

      // Sign the request
      const startedAt = process.hrtime.bigint();
      const { headers } = await requestSigner(signer)(item.target_inbox_url, 'POST', payload);

      headers['Content-Type'] = 'application/activity+json';

      // Send request. See note in `deliver()` - `validateExternalUrl(item.target_inbox_url)`
      // above stays for explicit logging; safeFetch enforces SSRF guarantees.
      let response: Response;
      try {
        response = await safeFetch(item.target_inbox_url, {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
        });
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        await this.updateEndpointHealth(item.target_inbox_url, targetDomain, false, undefined, errorMessage);
        this.recordDeliveryOutcome(targetDomain, false, 0, item.activity_data, errorMessage);
        await this.handleDeliveryFailure(item, errorMessage);
        logger.error(`Delivery error to ${item.target_inbox_url}:`, error);
        return 'unreachable';
      }

      if (response.ok || response.status === 202) {
        // Success - mark as delivered and update health
        await supabase
          .from('federation_delivery_queue')
          .update({
            status: 'delivered',
            last_attempt_at: new Date().toISOString(),
            http_status_code: response.status,
          })
          .eq('id', item.id);

        await this.updateEndpointHealth(
          item.target_inbox_url,
          targetDomain,
          true,
          response.status
        );

        const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
        this.recordDeliveryOutcome(targetDomain, true, durationMs, item.activity_data);

        logger.info(`Delivered to ${item.target_inbox_url} (${response.status})`);
        return 'delivered';
      } else {
        // Failed - update health tracking and handle failure
        await this.updateEndpointHealth(
          item.target_inbox_url,
          targetDomain,
          false,
          response.status,
          `HTTP ${response.status}`
        );
        const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
        this.recordDeliveryOutcome(
          targetDomain,
          false,
          durationMs,
          item.activity_data,
          `HTTP ${response.status}`
        );
        await this.handleDeliveryFailure(item, `HTTP ${response.status}`, response.status);
        logger.warn(`Failed to deliver to ${item.target_inbox_url}: ${response.status}`);
        return 'failed';
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      await this.updateEndpointHealth(
        item.target_inbox_url,
        targetDomain,
        false,
        undefined,
        errorMessage
      );
      this.recordDeliveryOutcome(targetDomain, false, 0, item.activity_data, errorMessage);
      await this.handleDeliveryFailure(item, errorMessage);
      logger.error(`Delivery error to ${item.target_inbox_url}:`, error);
      return 'failed';
    }
  }

  /**
   * Handle delivery failure (retry with exponential backoff). A paced row that waits for its
   * next attempt holds the untried rows of its batch behind it (federation_paced_hold).
   */
  private static async handleDeliveryFailure(
    item: QueueItem,
    errorMessage: string,
    httpStatus?: number
  ): Promise<void> {
    const supabase = getSupabaseClient();
    const newAttempts = item.attempts + 1;

    if (newAttempts >= item.max_attempts || isUnsalvageableStatus(httpStatus)) {
      // Max attempts reached - mark as failed
      await supabase
        .from('federation_delivery_queue')
        .update({
          status: 'failed',
          last_attempt_at: new Date().toISOString(),
          attempts: newAttempts,
          error_message: errorMessage, // FIXED: was 'last_error'
          http_status_code: httpStatus,
        })
        .eq('id', item.id);

      logger.warn(`Max attempts reached for delivery to ${item.target_inbox_url}`);
    } else {
      const backoffMinutes = retryDelayMs(newAttempts) / 60000;
      const nextRetry = new Date(Date.now() + retryDelayMs(newAttempts));

      await supabase
        .from('federation_delivery_queue')
        .update({
          attempts: newAttempts,
          last_attempt_at: new Date().toISOString(),
          next_attempt_at: nextRetry.toISOString(),
          error_message: errorMessage, // FIXED: was 'last_error'
          http_status_code: httpStatus,
        })
        .eq('id', item.id);

      logger.info(`Scheduled retry for ${item.target_inbox_url} in ${backoffMinutes} minutes`);
      if (item.priority === PACED_PRIORITY) {
        const { error } = await supabase.rpc('federation_paced_hold', { p_id: item.id, p_step_ms: PACED_STEP_MS });
        if (error) logger.warn(`Paced deliveries after ${item.id} not held: ${error.message}`);
      }
    }
  }

  /**
   * Preferred inbox (shared over personal) of each remote follower of a user, one per
   * inbox, dead endpoints left out.
   */
  static async followerInboxes(userId: string): Promise<string[]> {
    const supabase = getSupabaseClient();

    // Use inner join syntax instead of foreign key hint to avoid ambiguity
    const { data: follows, error: followsError } = await supabase
      .from('follows')
      .select(`
        follower_id,
        follower:profiles!follower_id (
          inbox_url,
          shared_inbox_url,
          is_local,
          domain
        )
      `)
      .eq('following_id', userId)
      .eq('status', 'accepted');

    if (followsError) {
      logger.error('Error fetching followers:', followsError);
      return [];
    }

    const inboxes = new Set<string>();
    for (const follow of follows ?? []) {
      const follower = (follow as any).follower;

      if (!follower) {
        logger.warn(`Follower profile is null for follower_id: ${(follow as any).follower_id}`);
        continue;
      }

      if (follower.is_local) {
        continue;
      }

      const preferredInbox = follower.shared_inbox_url || follower.inbox_url;
      if (preferredInbox) {
        inboxes.add(preferredInbox);
      } else {
        logger.warn(`Follower from ${follower.domain} has no inbox URL configured`);
      }
    }

    const all = [...inboxes];
    const dead = await this.getDeadEndpoints(all);
    if (dead.size > 0) {
      logger.info(`${dead.size} dead follower endpoint(s) skipped`);
    }
    return all.filter((inbox) => !dead.has(inbox));
  }

  /**
   * Broadcast activity to all followers of a user, signed by that user.
   * Uses shared inbox when available to optimize delivery (one request per server)
   */
  static async broadcastToFollowers(
    userId: string,
    activityData: any
  ): Promise<void> {
    const inboxes = await this.followerInboxes(userId);

    if (inboxes.length === 0) {
      logger.info('No followers to broadcast to');
      return;
    }

    await this.deliverEach(inboxes.map((inbox) => ({ inbox, activity: activityData })), userId);
  }

  /**
   * Delivers each activity to its inbox, signed by `signer`, up to
   * MAX_CONCURRENT_DOMAINS at once. A failed attempt is queued for retry by enqueue.
   */
  static async deliverEach(
    items: Array<{ inbox: string; activity: any; priority?: number }>,
    signer: DeliverySigner,
  ): Promise<void> {
    if (items.length === 0) return;

    const results = await runWithConcurrencyLimit(
      items.map((item) => () => this.enqueue(item.activity, item.inbox, signer, item.priority ?? 5)),
      MAX_CONCURRENT_DOMAINS,
    );

    const failed = results.filter((r) => r.status === 'rejected').length;
    logger.info(`Delivered to ${items.length - failed} of ${items.length} inbox(es)`
      + (failed > 0 ? ` (${failed} not queued)` : ''));
  }

  /**
   * Send activity to a specific inbox
   */
  static async sendToInbox(
    inboxUrl: string,
    activityData: any,
    signer: DeliverySigner
  ): Promise<void> {
    await this.enqueue(activityData, inboxUrl, signer, 1); // High priority
  }

  /**
   * Get queue statistics
   */
  static async getStats(): Promise<{
    pending: number;
    delivered: number;
    failed: number;
  }> {
    const supabase = getSupabaseClient();

    const { count: pending } = await supabase
      .from('federation_delivery_queue')
      .select('*', { count: 'exact', head: true })
      .eq('status', 'pending');

    const { count: delivered } = await supabase
      .from('federation_delivery_queue')
      .select('*', { count: 'exact', head: true })
      .eq('status', 'delivered');

    const { count: failed } = await supabase
      .from('federation_delivery_queue')
      .select('*', { count: 'exact', head: true })
      .eq('status', 'failed');

    return {
      pending: pending || 0,
      delivered: delivered || 0,
      failed: failed || 0,
    };
  }
}

