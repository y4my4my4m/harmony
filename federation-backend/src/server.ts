/**
 * Federation HTTP Server
 *
 * Express-only entry point that handles incoming ActivityPub requests,
 * WebFinger, NodeInfo, health checks, and API routes.
 * No queue processing -- run worker.ts separately for that.
 *
 * Usage:
 *   FEDERATION_MODE=server npm start
 *   npm run start:server
 */

import express, { Application } from 'express';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { isIP } from 'node:net';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import config from './config/index.js';
import { corsOrigins } from './config/nativeOrigins.js';
import { logger } from './utils/logger.js';
import { errorHandler, notFound } from './middleware/errorHandler.js';
import { linkPreviewLimiter, pushLimiter, gifLimiter, mediaLimiter, embedMediaLimiter } from './middleware/rateLimit.js';

import healthRouter from './routes/health.js';
import linkPreviewRouter from './routes/linkPreview.js';
import gifsRouter from './routes/gifs.js';
import pushRouter from './routes/push.js';
import livekitRouter from './routes/livekit.js';
import voiceRouter from './routes/voice.js';
import realtimeRouter from './routes/realtime.js';
import kofiWebhookRouter from './routes/webhooks/kofi.js';
import stripeWebhookRouter from './routes/webhooks/stripe.js';
import channelWebhookRouter from './routes/webhooks/channelWebhooks.js';
import mediaRouter from './routes/media.js';
import embedMediaRouter from './routes/embedMedia.js';
import driveLinkRouter from './routes/driveLink.js';
import accountMigrationRouter from './routes/accountMigration.js';
import adminInvitesRouter from './routes/adminInvites.js';
import adminEmojisRouter from './routes/adminEmojis.js';
import { createAuthProviderConfigWriter } from './services/authProviderConfigStart.js';

import webFingerRouter from './activitypub/WebFingerService.js';
import actorRouter from './activitypub/ActorService.js';
import nodeInfoRouter from './activitypub/NodeInfoService.js';
import inboxRouter from './activitypub/InboxHandler.js';
import outboxRouter from './activitypub/OutboxHandler.js';
import groupRouter from './activitypub/GroupService.js';
import threadRouter from './activitypub/threadRoutes.js';
import instanceActorRouter from './activitypub/InstanceActor.js';
import serverDirectoryRouter from './activitypub/serverDirectory.js';

import serverDiscoveryRouter from './services/ServerDiscoveryService.js';
import instanceProbeRouter from './routes/instanceProbe.js';
import directoryRouter from './routes/directory.js';
import remoteInviteRouter from './routes/remoteInvite.js';
import instanceInfoRouter from './routes/instanceInfo.js';
import invitePageRouter from './routes/invitePage.js';
import inviteWidgetRouter from './routes/inviteWidget.js';
import driveLinkPageRouter from './routes/driveLinkPage.js';
import publicPagesRouter from './publicPages/routes.js';
import pushRelayRouter from './routes/pushRelay.js';
import activityFrameRouter, { assetOrigin } from './activities/frame.js';
import { adminActivitiesRouter, packageFilesRouter } from './activities/packageRoutes.js';
import activityFederationRouter from './activities/federationRoutes.js';
import botCommandsFederationRouter from './botCommands/federationRoutes.js';
import { ActivityRelay, isRelayUpgrade } from './activities/relay.js';
import { reapActivitySessions, supabaseRelayDeps } from './activities/relayDeps.js';
import { sendDueActivityNotices } from './activities/notices.js';
import { documentCache, subscribeDocumentInvalidation } from './middleware/documentCache.js';
import { BlockedInstancesCache } from './services/BlockedInstancesCache.js';
import { refuseInboxWhenInboundOff } from './middleware/inboundFederation.js';
import { PushNotificationService } from './services/PushNotificationService.js';
import { redis } from './services/RedisService.js';

export function createApp(): Application {
  const app: Application = express();

  // Only a proxy peer may name the client (rateLimit.clientIp); a hop count
  // trusts whatever connects, and with it a client-supplied X-Forwarded-For.
  app.set('trust proxy', config.TRUST_PROXY.split(',').map((v) => v.trim()).filter(Boolean));

  app.use(helmet());
  app.use(cors({
    origin: corsOrigins(config.CORS_ORIGIN),
    credentials: true,
  }));

  // Channel webhooks parse their own bodies at their own limits, and their paths hold a
  // secret token: mounted ahead of the app-wide parsers and the request log.
  app.use('/webhooks/channels', channelWebhookRouter);
  app.use('/api/webhooks/channels', channelWebhookRouter);

  // ActivityPub inboxes get a tight body limit: real AP payloads are a few KB,
  // and a large limit invites storage/bandwidth amplification via redeliveries.
  // Must be mounted before the general parser - once a body is parsed the
  // later parser skips the request.
  const jsonVerify = (req: express.Request, _res: express.Response, buf: Buffer) => {
    (req as any).rawBody = buf;
  };
  const jsonTypes = ['application/json', 'application/activity+json', 'application/ld+json'];
  const inboxPaths = ['/inbox', '/users/:username/inbox', '/servers/:serverId/inbox'];
  app.use(inboxPaths, (req, res, next) => {
    refuseInboxWhenInboundOff(req, res, next).catch(next);
  });
  app.use(inboxPaths, express.json({ limit: '1mb', type: jsonTypes, verify: jsonVerify }));
  app.use(express.json({ limit: '10mb', type: jsonTypes, verify: jsonVerify }));
  app.use(express.urlencoded({ extended: true, limit: '10mb' }));

  app.use(compression());

  const QUIET_PATHS = new Set(['/health', '/realtime/heartbeat', '/realtime/offline']);
  app.use((req, _res, next) => {
    if (!QUIET_PATHS.has(req.path)) {
      logger.info(`${req.method} ${req.path}`);
    }
    next();
  });

  app.use('/health', healthRouter);

  // Push, link-preview, livekit, voice, realtime: mount BEFORE catch-all '/' routes.
  // Otherwise these requests hit discoveryLimiter (30/min) and wrongly get "Too many discovery requests".
  const pushWithLimiter = (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const p = (req.originalUrl || req.path || '').split('?')[0];
    if (req.method === 'GET') {
      if (p.endsWith('/vapid-key') || p.endsWith('/status') || p.endsWith('/subscriptions')) return next();
    }
    if (req.method === 'POST' && p.endsWith('/test')) return next();
    return pushLimiter(req, res, next);
  };
  // Before /push: the relay has its own limits and reads a raw body.
  app.use('/push/relay', pushRelayRouter);
  app.use('/api/federation/push/relay', pushRelayRouter);
  app.use('/push', pushWithLimiter, pushRouter);
  app.use('/api/federation/push', pushWithLimiter, pushRouter);
  app.use('/link-preview', linkPreviewLimiter, linkPreviewRouter);
  // GIF proxy (Klipy). Frontend calls /api/federation/gifs/* which nginx
  // rewrites to /gifs/*. Limiter scoped to this mount to avoid cascade bleed.
  app.use('/gifs', gifLimiter, gifsRouter);
  app.use('/api/livekit', livekitRouter);
  app.use('/voice', voiceRouter);
  app.use('/api/federation/voice', voiceRouter);
  app.use('/instance-info', instanceInfoRouter);
  app.use('/api/federation/instance-info', instanceInfoRouter);
  app.use('/realtime', realtimeRouter);
  app.use('/api/federation/realtime', realtimeRouter);
  app.use('/media', mediaLimiter, mediaRouter);
  app.use('/api/federation/media', mediaLimiter, mediaRouter);
  app.use('/embed-media', embedMediaLimiter, embedMediaRouter);
  app.use('/api/federation/embed-media', embedMediaLimiter, embedMediaRouter);
  app.use('/drive', mediaLimiter, driveLinkRouter);
  app.use('/api/federation/drive', mediaLimiter, driveLinkRouter);
  app.use('/account', accountMigrationRouter);
  app.use('/api/federation/account', accountMigrationRouter);
  app.use('/admin/invites', adminInvitesRouter);
  app.use('/api/federation/admin/invites', adminInvitesRouter);
  app.use('/admin/emojis', adminEmojisRouter);
  app.use('/api/federation/admin/emojis', adminEmojisRouter);
  app.use('/activities', activityFrameRouter);
  app.use('/api/federation/activities', activityFrameRouter);
  app.use('/activities', activityFederationRouter);
  app.use('/api/federation/activities', activityFederationRouter);
  app.use('/bot-commands', botCommandsFederationRouter);
  app.use('/api/federation/bot-commands', botCommandsFederationRouter);
  app.use('/activities', packageFilesRouter);
  app.use('/api/federation/activities', packageFilesRouter);
  app.use('/admin/activities', adminActivitiesRouter);
  app.use('/api/federation/admin/activities', adminActivitiesRouter);

  // Donation webhooks - each provider handles its own body parser internally.
  // Ko-fi posts application/x-www-form-urlencoded which the global json
  // parser ignores; Stripe's signature covers the raw JSON body (req.rawBody).
  app.use('/webhooks', kofiWebhookRouter);
  app.use('/api/webhooks', kofiWebhookRouter);
  app.use('/webhooks', stripeWebhookRouter);
  app.use('/api/webhooks', stripeWebhookRouter);

  // Public ActivityPub and WebFinger documents of a boosted post, served once per window.
  app.use(documentCache());

  // Rate limiting is applied per-route inside each router (not at the mount level)
  // to prevent cascade bleeding - mounting `app.use('/', limiter, routerA)` causes
  // the limiter to count requests that don't match routerA but fall through to routerB.
  app.use('/', webFingerRouter);
  app.use('/', nodeInfoRouter);
  // Before outboxRouter and actorRouter, whose /users/:username routes would
  // look instance.actor up as an account.
  app.use('/', instanceActorRouter);
  app.use('/', outboxRouter);
  // HTML of /@<name>, /@<name>/<post> and /posts/<id>. outboxRouter above answers ActivityPub
  // for the post paths first; actorRouter below answers it for /@<name>.
  app.use('/', publicPagesRouter);
  app.use('/', invitePageRouter);
  app.use('/', inviteWidgetRouter);
  app.use('/', driveLinkPageRouter);
  // serverDiscoveryRouter and serverDirectoryRouter before groupRouter: /servers/discover and
  // /servers/directory must not collide with groupRouter's /servers/:serverId
  app.use('/', serverDirectoryRouter);
  app.use('/', serverDiscoveryRouter);
  app.use('/', groupRouter);
  app.use('/', threadRouter);
  app.use('/', instanceProbeRouter);
  app.use('/', directoryRouter);
  app.use('/', remoteInviteRouter);
  app.use('/', actorRouter);
  app.use('/', inboxRouter);

  app.use(notFound);
  app.use(errorHandler);

  return app;
}

/**
 * The activity relay on `server`'s upgrade requests (activities/relay.ts), with a reaper that
 * finishes sessions no relay touches and the sender of notices to other instances
 * (activities/notices.ts), every 5 seconds. The client address follows the app's trust proxy setting,
 * as rateLimit.clientIp.
 */
export function attachActivityRelay(server: Server, app: Application): ActivityRelay {
  const trust = app.get('trust proxy fn') as ((addr: string, i: number) => boolean) | undefined;
  const relay = new ActivityRelay(supabaseRelayDeps(), {
    allowedOrigins: [...new Set([...corsOrigins(config.CORS_ORIGIN), config.APP_URL ? new URL(config.APP_URL).origin : `https://${config.INSTANCE_DOMAIN}`])],
    instanceDomain: config.INSTANCE_DOMAIN,
    publicOrigin: assetOrigin(),
    clientIp: (req: IncomingMessage) => {
      const peer = req.socket.remoteAddress ?? '';
      if (peer && trust?.(peer, 0)) {
        const real = req.headers['x-real-ip'];
        const value = typeof real === 'string' ? real.trim() : '';
        if (value && isIP(value)) return value;
      }
      return peer || 'unknown';
    },
    log: { info: (m) => logger.info(m), warn: (m) => logger.warn(m) },
  });
  relay.attach(server);
  const reap = () => {
    reapActivitySessions().catch((error: Error) => logger.warn(`Activity session reap failed: ${error.message}`));
  };
  reap();
  setInterval(reap, 60_000).unref();
  let sending = false;
  setInterval(() => {
    if (sending) return;
    sending = true;
    sendDueActivityNotices()
      .catch((error: Error) => logger.warn(`Activity notices not sent: ${error.message}`))
      .finally(() => { sending = false; });
  }, 5_000).unref();
  return relay;
}

export async function startServer(): Promise<void> {
  // Connect Redis before starting the server so cache/rate-limit/presence
  // are available from the first request.
  await redis.connect();
  await subscribeDocumentInvalidation().catch((error) => {
    logger.warn(`Document cache invalidation not subscribed: ${(error as Error).message}`);
  });

  const app = createApp();
  const PORT = config.PORT;

  // An Upgrade request the relay does not take is an ordinary request.
  const server = createServer({ shouldUpgradeCallback: isRelayUpgrade }, app).listen(PORT, () => {
    logger.info(`Harmony Federation Server running on port ${PORT}`);
    logger.info(`Environment: ${config.NODE_ENV}`);
    logger.info(`Instance: ${config.INSTANCE_NAME} (${config.INSTANCE_DOMAIN})`);
    logger.info(`Redis: ${redis.ready ? 'connected' : 'unavailable (fallback mode)'}`);

    BlockedInstancesCache.initialize().catch((error) => {
      logger.error('Failed to initialize blocked instances cache:', error);
    });

    if (PushNotificationService.initialize()) {
      logger.info('Push notification service initialized (server)');
    } else {
      logger.warn('Web Push and UnifiedPush not available (VAPID not configured)');
    }
    PushNotificationService.getFcmSender();
  });
  attachActivityRelay(server, app);

  const authConfig = createAuthProviderConfigWriter();
  if (authConfig) {
    authConfig.start();
    logger.info(`Sign-in provider settings go to ${config.HARMONY_AUTH_CONFIG_DIR}`);
  }
}
