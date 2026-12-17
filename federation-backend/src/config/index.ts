import { config as dotenvConfig } from 'dotenv';
import { z } from 'zod';
import { formatUserAgent, setFederationUserAgent } from '../utils/userAgent.js';

dotenvConfig();

/**
 * VAPID_SUBJECT is held as a bare address; `mailto:` is prepended when sending.
 * Accepts `admin@x` and `mailto:admin@x`; blank reads as unset.
 */
export function normalizeVapidSubject(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const bare = value.trim().replace(/^mailto:/i, '').trim();
  return bare || undefined;
}

// Environment validation schema
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.string().transform(Number).prefault('3001'),
  API_BASE_URL: z.string().url().default('http://localhost:3001'),

  // Software version, surfaced via NodeInfo, /health, and the federation User-Agent.
  // Bump this on each release (single source of truth for the federation backend).
  VERSION: z.string().default('1.9.10'),
  
  // Supabase
  SUPABASE_URL: z.string().url(),
  SUPABASE_ANON_KEY: z.string(),
  SUPABASE_SERVICE_ROLE_KEY: z.string(),
  // Public Supabase URL (for federation - can be different from internal URL)
  // If not set, defaults to SUPABASE_URL
  PUBLIC_SUPABASE_URL: z.string().url().optional(),
  // GoTrue's --config-dir, writable here: sign-in provider credentials of Admin, Authentication
  // are rendered into it (services/AuthProviderConfigWriter.ts). Unset: credentials come from
  // the auth service's own environment alone.
  HARMONY_AUTH_CONFIG_DIR: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined),
    z.string().optional(),
  ),

  // Instance
  INSTANCE_DOMAIN: z.string(),
  // Origin of the web app; default https://<INSTANCE_DOMAIN>. Invitation links land on its
  // /reset-password?invite=1, as those of `harmony admin invite` land on https://DOMAIN's.
  APP_URL: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() ? v.trim().replace(/\/+$/, '') : undefined),
    z.string().url().optional(),
  ),
  INSTANCE_NAME: z.string().default('Harmony'),
  INSTANCE_DESCRIPTION: z.string().default('A federated social platform'),
  
  // Redis
  REDIS_URL: z.string().default('redis://localhost:6379'),

  // Optional direct, session-mode Postgres connection used ONLY for the
  // LISTEN/NOTIFY federation-jobs bridge (instant job pickup). Prefer a
  // dedicated least-privilege role (harmony_listener). DATABASE_URL is still
  // honoured for backward compatibility. Both are read via process.env in
  // worker.ts; declared here for documentation/visibility. When neither is
  // set the worker degrades to periodic-sweep pickup (no crash).
  FEDERATION_LISTENER_URL: z.string().optional(),
  DATABASE_URL: z.string().optional(),
  
  // Security
  JWT_SECRET: z.string().optional(),
  // Express `trust proxy`: peers whose X-Real-IP names the client. nginx on the
  // host reaches a container with a published port through the Docker bridge
  // gateway (172.16.0.0/12), not loopback, hence uniquelocal. Set it to the
  // proxy's exact address where other private peers can reach port 3001.
  TRUST_PROXY: z.string().default('loopback, uniquelocal'),
  CORS_ORIGIN: z.string().default('http://localhost:5173'),
  
  // Rate Limiting
  RATE_LIMIT_WINDOW_MS: z.string().transform(Number).prefault('900000'),
  RATE_LIMIT_MAX_REQUESTS: z.string().transform(Number).prefault('100'),
  
  // Copies of GoTrue's own settings, under GoTrue's names. GOTRUE_SMTP_HOST: GoTrue sends
  // email when it is set and not supabase-mail, the upstream stack's placeholder.
  // GOTRUE_MAILER_OTP_EXP: seconds an invitation link lives after it is made; GoTrue's default
  // is 86400 (ApplyDefaults, internal/conf/configuration.go).
  GOTRUE_SMTP_HOST: z.string().default(''),
  GOTRUE_MAILER_OTP_EXP: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() ? Number(v.trim()) : undefined),
    z.number().int().positive().default(86400),
  ),

  // Logging
  LOG_LEVEL: z.enum(['error', 'warn', 'info', 'debug']).default('info'),
  
  // Web Push (VAPID) - Required for push notifications
  // Generate keys with: npx web-push generate-vapid-keys
  VAPID_PUBLIC_KEY: z.string().optional(),
  VAPID_PRIVATE_KEY: z.string().optional(),
  VAPID_SUBJECT: z.preprocess(normalizeVapidSubject, z.string().email().optional()),

  // Firebase Cloud Messaging for the Android app. The service account JSON from the Firebase
  // console, raw or base64 (FCM_SERVICE_ACCOUNT_JSON), or a path to it
  // (FCM_SERVICE_ACCOUNT_FILE). Without either, FCM delivery is off; Web Push and
  // UnifiedPush need only the VAPID keys above.
  FCM_SERVICE_ACCOUNT_JSON: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined),
    z.string().optional(),
  ),
  FCM_SERVICE_ACCOUNT_FILE: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined),
    z.string().optional(),
  ),
  
  // LiveKit WebRTC Server
  // Generate keys with: openssl rand -hex 32
  LIVEKIT_API_KEY: z.string().optional(),
  LIVEKIT_API_SECRET: z.string().optional(),
  LIVEKIT_URL: z.string().optional(), // ws://localhost:7880 or wss://livekit.domain.com
  LIVEKIT_PUBLIC_URL: z.string().optional(), // Public URL for federated access
  
  // WebRTC Mode: 'sfu' | 'p2p' | 'hybrid' (LiveKit when configured, else p2p)
  WEBRTC_MODE: z.enum(['sfu', 'p2p', 'hybrid']).default('hybrid'),

  // Worker: seconds between voice_channel_participants / LiveKit reconciliations; 0 disables.
  VOICE_RECONCILE_INTERVAL_SECONDS: z.coerce.number().int().min(0).default(60),
  
  // Allow federated voice/video calls
  ALLOW_FEDERATED_VOICE: z.string().transform(v => v === 'true').prefault('true'),

  // Play together with people on other instances: tickets and starts for them, notices to them.
  ALLOW_FEDERATED_ACTIVITIES: z.string().transform(v => v === 'true').prefault('true'),

  // Testing only: server directories on a port other than 443 (GET /directory/remote).
  DIRECTORY_ALLOW_PORTS: z.string().default('false').transform(v => v === 'true'),

  // Testing only: outgoing webhook deliveries to http://localhost and to loopback addresses.
  OUTGOING_WEBHOOKS_ALLOW_LOOPBACK: z.string().default('false').transform(v => v === 'true'),
  
  // Push endpoints on private, loopback or link-local addresses are refused. A self-hosted
  // UnifiedPush distributor reachable only on the LAN needs this set to 'true'.
  PUSH_ALLOW_PRIVATE_ENDPOINTS: z.string().default('false').transform(v => v === 'true'),

  // Enable BullMQ job queue processing (recommended for production)
  // When true, BullMQ handles federation jobs via LISTEN/NOTIFY bridge; when false, legacy DatabaseListener CDC is used
  USE_BULLMQ_QUEUE: z.preprocess(
    // Backward compat: accept USE_PGBOSS_QUEUE from env if USE_BULLMQ_QUEUE is not set
    (val) => val ?? process.env.USE_PGBOSS_QUEUE ?? 'true',
    z.string().transform(v => v === 'true')
  ),

  // Process mode: run HTTP server, queue workers, or both in one process
  //   'server'  - Express HTTP server only (ActivityPub inbox, WebFinger, health, etc.)
  //   'worker'  - Queue workers only (BullMQ, LISTEN/NOTIFY, delivery retries)
  //   'unified' - Both in one process (default, backward compatible)
  FEDERATION_MODE: z.enum(['server', 'worker', 'unified']).default('unified'),
  
  // Federation Security
  // When true (default), reject unsigned activities or activities with invalid signatures
  // Set to 'false' in development to allow testing with unsigned activities
  REQUIRE_VALID_SIGNATURES: z.string().transform(v => v !== 'false').prefault('true'),

  // Klipy GIF provider (replaces Tenor). Keys live ONLY on the backend so they
  // never reach the browser bundle. Two keys: one with ads enabled in the Klipy
  // dashboard, one without. The proxy picks per-request based on the viewer's
  // supporter tier, so the no-ads key is never exposed to clients.
  //   - KLIPY_API_KEY_ADS   : ad-enabled key (monetized, served to regular users)
  //   - KLIPY_API_KEY_NOADS : ad-free key (served to supporters whose tier removes ads)
  // If only one is set it is used for everyone. If neither is set, GIF search is disabled.
  KLIPY_API_KEY_ADS: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined),
    z.string().optional(),
  ),
  KLIPY_API_KEY_NOADS: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined),
    z.string().optional(),
  ),
  KLIPY_BASE_URL: z.string().url().default('https://api.klipy.com'),
  // Secret embedded in the AI-emoji generation callback URL; authenticates
  // inbound Klipy webhooks. Optional: when unset, a stable token is derived
  // from the service-role key (always present), so no extra config is needed.
  AI_EMOJI_WEBHOOK_SECRET: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined),
    z.string().optional(),
  ),
  // HMAC key of federated attachment URLs (utils/privateMedia.ts). Derived from the
  // service-role key when unset; rotating either key invalidates URLs already delivered.
  MEDIA_URL_SECRET: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined),
    z.string().min(32).optional(),
  ),
  // Public base of the media route, the prefix nginx forwards to this backend.
  // Default: https://<INSTANCE_DOMAIN>/api/federation
  MEDIA_PUBLIC_BASE_URL: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined),
    z.string().url().optional(),
  ),
  // Instagram embed-fixer mirrors asked, in order, when instagram.com gives a preview no media
  // (services/socialEmbeds.ts). Comma-separated host names; unset: kkinstagram.com,
  // uuinstagram.com, eeinstagram.com; empty: none.
  INSTAGRAM_EMBED_MIRRORS: z.string().optional(),
  // Which link-preview media the backend streams (routes/embedMedia.ts); the rest is a
  // no-referrer redirect. Unset or 0: none; 1: X video for engines other than WebKit; all: all.
  EMBED_RELAY_ENABLED: z.string().optional(),
  // Largest file the embed media relay streams (routes/embedMedia.ts), in bytes.
  EMBED_RELAY_MAX_BYTES: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() ? Number(v.trim()) : undefined),
    z.number().int().positive().optional(),
  ),
  // Push relay (routes/pushRelay.ts): this instance forwards encrypted Web Push from any
  // instance to the Android app through FCM with its service account. 'true' turns it on.
  PUSH_RELAY_ENABLED: z.string().default('false').transform(v => v === 'true'),
  // Longest a public ActivityPub or WebFinger document is served from memory
  // (middleware/documentCache.ts), in milliseconds. 0 turns the cache off.
  DOCUMENT_CACHE_TTL_MS: z.coerce.number().int().min(0).default(30000),
});

const parseEnv = () => {
  try {
    const parsed = envSchema.parse(process.env);
    
    // If PUBLIC_SUPABASE_URL is not set, use SUPABASE_URL
    if (!parsed.PUBLIC_SUPABASE_URL) {
      parsed.PUBLIC_SUPABASE_URL = parsed.SUPABASE_URL;
    }

    // Signature verification is the only inbound authenticity check; every
    // inbox authz gate assumes activity.actor was matched against the signer.
    // Disabling it is a dev-only escape hatch - never allow it in production.
    if (parsed.NODE_ENV === 'production' && !parsed.REQUIRE_VALID_SIGNATURES) {
      console.error('REQUIRE_VALID_SIGNATURES=false is not allowed with NODE_ENV=production:');
      console.error('   it disables all federation authentication (actor spoofing, forged deletes/blocks).');
      console.error('   Unset it, or set NODE_ENV=development.');
      process.exit(1);
    }

    return parsed;
  } catch (error) {
    if (error instanceof z.ZodError) {
      console.error('Invalid environment variables:');
      error.issues.forEach((err) => {
        console.error(`  - ${err.path.join('.')}: ${err.message}`);
      });
      process.exit(1);
    }
    throw error;
  }
};

export const config = parseEnv();
setFederationUserAgent(formatUserAgent(config.VERSION, config.INSTANCE_DOMAIN));

export default config;

