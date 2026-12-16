/**
 * Federation Queue Worker
 *
 * Runs BullMQ queue workers, LISTEN/NOTIFY instant job bridging,
 * and the DeliveryQueue retry processor.  No HTTP server.
 *
 * Usage:
 *   FEDERATION_MODE=worker npm start
 *   npm run start:worker
 */

import config from './config/index.js';
import { logger } from './utils/logger.js';
import { bullmqManager } from './queue/BullMQManager.js';
import { NotificationListener } from './queue/NotificationListener.js';
import { startDatabaseListener } from './listeners/DatabaseListener.js';
import { startPushNotificationListener } from './listeners/PushNotificationHandler.js';
import { DeliveryQueue } from './activitypub/DeliveryQueue.js';
import { BlockedInstancesCache } from './services/BlockedInstancesCache.js';
import { redis } from './services/RedisService.js';
import { startVoiceParticipantSweep, stopVoiceParticipantSweep } from './services/voiceParticipantSweep.js';
import { startVoicePresenceRefresh, stopVoicePresenceRefresh } from './services/voicePresenceRefresh.js';

let deliveryRetryIntervalId: ReturnType<typeof setInterval> | null = null;
let deliveryPruneIntervalId: ReturnType<typeof setInterval> | null = null;
let notificationListener: NotificationListener | null = null;

export async function startWorker(): Promise<void> {
  logger.info('Harmony Federation Worker starting...');
  logger.info(`Environment: ${config.NODE_ENV}`);
  logger.info(`Instance: ${config.INSTANCE_NAME} (${config.INSTANCE_DOMAIN})`);

  await redis.connect();
  logger.info(`Redis: ${redis.ready ? 'connected' : 'unavailable (fallback mode)'}`);

  await BlockedInstancesCache.initialize().catch((error) => {
    logger.error('Failed to initialize blocked instances cache:', error);
  });

  if (config.USE_BULLMQ_QUEUE) {
    logger.info('Starting BullMQ workers...');
    await bullmqManager.start();

    // LISTEN/NOTIFY bridge for instant (sub-second) job pickup. This needs a
    // direct, session-mode Postgres connection (LISTEN cannot go through
    // PostgREST/poolers). An optimization, not a hard requirement.
    // FEDERATION_LISTENER_URL is preferred (the least-privilege
    // `harmony_listener` role, created by self-host/bootstrap.sh),
    // with DATABASE_URL accepted for backward compatibility.
    //
    // Without a listener connection the 60s periodic sweep and 30s
    // delivery-queue retry below still pick jobs up, at higher latency.
    // Absence is not fatal.
    const connectionString =
      process.env.FEDERATION_LISTENER_URL || process.env.DATABASE_URL;

    if (connectionString) {
      notificationListener = new NotificationListener(
        connectionString,
        (jobName) => bullmqManager.getQueue(jobName),
      );
      await notificationListener.start();
      logger.info('NotificationListener bridging pg_notify -> BullMQ (instant pickup)');
    } else {
      logger.warn(
        'No listener DB connection set (FEDERATION_LISTENER_URL/DATABASE_URL). ' +
        'Federation jobs will be processed by the periodic sweep (60s) and ' +
        'delivery retry (30s) instead of instantly. Configure a least-privilege ' +
        'listener connection for low-latency federation.',
      );
    }

    bullmqManager.startPeriodicSweep();

    try {
      const { PushNotificationService } = await import('./services/PushNotificationService.js');
      if (PushNotificationService.initialize()) {
        logger.info('Push notification service initialized');
      } else {
        logger.warn('Web Push and UnifiedPush not available (VAPID not configured)');
      }
      PushNotificationService.getFcmSender();
    } catch (error) {
      logger.error('Failed to initialize push notification service:', error);
    }
  } else {
    // supabase_realtime publishes no table since 20261021100001.
    logger.warn(
      'USE_BULLMQ_QUEUE=false: the legacy DatabaseListener subscribes to postgres_changes, ' +
      'but the supabase_realtime publication carries no table, so it receives no events and ' +
      'nothing federates. Set USE_BULLMQ_QUEUE=true.',
    );
    await startDatabaseListener();
    await startPushNotificationListener();
  }

  deliveryRetryIntervalId = setInterval(async () => {
    try {
      await DeliveryQueue.processQueue();
    } catch (error) {
      logger.error('Failed to process delivery queue:', error);
    }
  }, 30000);

  logger.info('Delivery queue retry processor started (30s interval)');

  deliveryPruneIntervalId = setInterval(async () => {
    try {
      const pruned = await DeliveryQueue.pruneFinished();
      if (pruned > 0) logger.info(`Delivery queue: ${pruned} finished deliveries pruned`);
    } catch (error) {
      logger.error('Failed to prune the delivery queue:', error);
    }
  }, 5 * 60_000);

  startVoiceParticipantSweep();
  startVoicePresenceRefresh();
  logger.info('Harmony Federation Worker is ready');
}

export async function stopWorker(): Promise<void> {
  logger.info('Stopping Federation Worker...');

  if (deliveryRetryIntervalId) {
    clearInterval(deliveryRetryIntervalId);
    deliveryRetryIntervalId = null;
  }
  if (deliveryPruneIntervalId) {
    clearInterval(deliveryPruneIntervalId);
    deliveryPruneIntervalId = null;
  }
  stopVoiceParticipantSweep();
  stopVoicePresenceRefresh();

  if (notificationListener) {
    await notificationListener.stop();
    notificationListener = null;
  }

  if (config.USE_BULLMQ_QUEUE) {
    await bullmqManager.stop();
  }

  await redis.disconnect();
  logger.info('Federation Worker stopped');
}
