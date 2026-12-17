import { Router, Request, Response, NextFunction } from 'express';
import { getSupabaseClient, getSupabaseClientWithAuth } from '../config/supabase.js';
import { asyncHandler } from '../middleware/errorHandler.js';
import { announceActivityId, buildLocalNote, createPostActivity, createReblogActivity, loadReblogTarget } from '../listeners/FederationHandlers.js';
import { renderOEmbed } from './postPageRenderer.js';
import { postReactionCounts, withReactionCounts } from './postReactionCounts.js';
import config from '../config/index.js';
import { isPublicView, loadGroupAccess, loadHistoryCutoffs, readableChannelIds, verifiedSigner, withinHistory } from './groupAccess.js';
import { PRIVATE_CACHE, PUBLIC_VISIBILITIES, canReadConversation, canReadPost } from './postAccess.js';
import { inviteCodeFromUrl, loadInvitePreview } from '../services/invitePreview.js';
import { renderInviteOEmbed } from '../services/invitePageRenderer.js';
import { cachedInstanceName } from '../utils/instanceName.js';
import { isBoostPost } from '../utils/boostPost.js';
import { quoteAuthorizationObject } from './quoteAuthorization.js';
import { threadContextUrl } from './converters/toActivityPub.js';

const router = Router();

/** A deleted post's object: an AS2 Tombstone with its `formerType` and `deleted` time. */
function postTombstone(post: any): Record<string, unknown> {
  return {
    '@context': 'https://www.w3.org/ns/activitystreams',
    id: post.ap_id || `https://${config.INSTANCE_DOMAIN}/posts/${post.id}`,
    type: 'Tombstone',
    formerType: post.ap_type === 'Question' ? 'Question' : 'Note',
    ...(post.deleted_at ? { deleted: new Date(post.deleted_at).toISOString() } : {}),
  };
}

const UUID = /^[0-9a-f-]{36}$/i;

/**
 * The public or unlisted local post behind an activity id this instance assigned, with its
 * author; null for anything else. A boost when `boost`, else an original.
 */
async function activityPost(postId: string, boost: boolean): Promise<{ post: any; author: any } | null> {
  if (!UUID.test(postId)) return null;
  const { data: post } = await getSupabaseClient()
    .from('posts')
    .select('*, author:profiles!posts_author_id_fkey (*)')
    .eq('id', postId)
    .eq('is_local', true)
    .eq('is_deleted', false)
    .in('visibility', [...PUBLIC_VISIBILITIES])
    .maybeSingle();
  if (!post?.author || post.author.deleted_at || isBoostPost(post) !== boost) return null;
  return { post, author: post.author };
}

/**
 * The local post whose `ap_id` is `https://<domain>/activities/<uuid>`, with its author.
 * Apps before 1.9.10 named a boost and a quote by a uuid of their own (the database accepts
 * that form from a client), so the uuid is not the row's id.
 */
async function postNamedByActivity(uuid: string): Promise<any | null> {
  if (!UUID.test(uuid)) return null;
  const { data: post } = await getSupabaseClient()
    .from('posts')
    .select('*, author:profiles!posts_author_id_fkey (*)')
    .eq('ap_id', `https://${config.INSTANCE_DOMAIN}/activities/${uuid.toLowerCase()}`)
    .eq('is_local', true)
    .maybeSingle();
  return post?.author ? post : null;
}

/**
 * GET /users/:username/activities/:postId - the Create of a public or unlisted post, at the id
 * its deliveries and the outbox carry. Anything else answers 404.
 */
router.get(
  '/users/:username/activities/:postId',
  asyncHandler(async (req: Request, res: Response) => {
    const found = await activityPost(req.params.postId, false);
    if (!found || found.author.username !== req.params.username) {
      res.status(404).json({ error: 'Activity not found' });
      return;
    }
    res.setHeader('Content-Type', 'application/activity+json');
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.json(await createPostActivity(found.post, found.author));
  })
);

/**
 * GET /activities/:postId - what was sent under this id. The Announce of a public or
 * unlisted boost: the boost row of that id, or the one whose `ap_id` is this address. A post
 * whose `ap_id` is this address (a quote of an app before 1.9.10) is its Note, served as
 * /posts/:postId serves it. Anything else answers 404.
 */
router.get(
  '/activities/:postId',
  asyncHandler(async (req: Request, res: Response) => {
    let found = await activityPost(req.params.postId, true);
    if (!found) {
      const named = await postNamedByActivity(req.params.postId);
      if (named && !isBoostPost(named)) {
        await servePostObject(req, res, named.id, null);
        return;
      }
      const served = named && !named.is_deleted && !named.author.deleted_at
        && (PUBLIC_VISIBILITIES as readonly string[]).includes(named.visibility);
      if (served) found = { post: named, author: named.author };
    }
    const target = found ? await loadReblogTarget(found.post) : null;
    if (!found || !target) {
      res.status(404).json({ error: 'Activity not found' });
      return;
    }
    res.setHeader('Content-Type', 'application/activity+json');
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.json(createReblogActivity(found.author, found.post, target));
  })
);

/**
 * User outbox endpoint with cursor-based pagination. Public and unlisted posts only;
 * followers-only and direct posts reach their audience by delivery and signed fetch.
 * GET /users/:username/outbox
 * Query params:
 *   - cursor: ID of last post (for cursor-based pagination)
 *   - page: Page number (legacy, for backwards compatibility)
 *   - limit: Items per page (default 20, max 100)
 *   - type: Filter by activity type (optional: 'Create', 'Announce')
 *   - min_date / max_date: Date range filter (ISO strings)
 */
router.get(
  '/users/:username/outbox',
  asyncHandler(async (req: Request, res: Response) => {
    const { username } = req.params;
    const cursor = req.query.cursor as string | undefined;
    const page = req.query.page as string | undefined;
    const limit = Math.min(parseInt(req.query.limit as string) || 20, 100);
    const activityType = req.query.type as string | undefined;
    const minDate = req.query.min_date as string | undefined;
    const maxDate = req.query.max_date as string | undefined;
    const supabase = getSupabaseClient();

    const { data: user, error: userError } = await supabase
      .from('profiles')
      .select('*')
      .eq('username', username)
      .eq('is_local', true)
      .single();

    if (userError || !user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    const baseUrl = `https://${config.INSTANCE_DOMAIN}`;
    const outboxUrl = `${baseUrl}/users/${username}/outbox`;

    // If no page/cursor, return collection metadata
    if (!page && !cursor) {
      let countQuery = supabase
        .from('posts')
        .select('*', { count: 'exact', head: true })
        .eq('author_id', user.id)
        .eq('is_local', true)
        .eq('is_deleted', false)
        .in('visibility', [...PUBLIC_VISIBILITIES]);

      if (activityType === 'Announce') {
        countQuery = countQuery.not('metadata->reblog_of', 'is', null);
      } else if (activityType === 'Create') {
        countQuery = countQuery.is('metadata->reblog_of', null);
      }

      const { count } = await countQuery;

      res.setHeader('Content-Type', 'application/activity+json');
      // Allow remote servers to cache outbox collection for 5 minutes
      res.setHeader('Cache-Control', 'public, max-age=300');
      res.json({
        '@context': 'https://www.w3.org/ns/activitystreams',
        id: outboxUrl,
        type: 'OrderedCollection',
        totalItems: count || 0,
        first: `${outboxUrl}?cursor=start&limit=${limit}`,
      });
      return;
    }

    let query = supabase
      .from('posts')
      .select('*')
      .eq('author_id', user.id)
      .eq('is_local', true)
      .eq('is_deleted', false)
      .in('visibility', [...PUBLIC_VISIBILITIES])
      .order('created_at', { ascending: false })
      .limit(limit + 1);

    if (cursor && cursor !== 'start') {
      const { data: cursorPost } = await supabase
        .from('posts')
        .select('created_at')
        .eq('id', cursor)
        .single();
      
      if (cursorPost) {
        query = query.lt('created_at', cursorPost.created_at);
      }
    } else if (page) {
      // Legacy page-based pagination
      const pageNum = parseInt(page) || 1;
      const offset = (pageNum - 1) * limit;
      query = query.range(offset, offset + limit - 1);
    }

    if (activityType === 'Announce') {
      query = query.not('metadata->reblog_of', 'is', null);
    } else if (activityType === 'Create') {
      query = query.is('metadata->reblog_of', null);
    }

    if (minDate) {
      query = query.gte('created_at', minDate);
    }
    if (maxDate) {
      query = query.lte('created_at', maxDate);
    }

    const { data: posts } = await query;
    const hasMore = (posts?.length || 0) > limit;
    const items = (posts || []).slice(0, limit);
    const lastItem = items[items.length - 1];

    // A boost names its original by AP id; for a remote original that is the
    // origin's id, not this instance's /posts/<uuid>.
    const boostedIds = items.filter(isBoostPost).map((post: any) => post.metadata.reblog_of);
    const originalApIds = new Map<string, string>();
    if (boostedIds.length > 0) {
      const { data: originals } = await supabase.from('posts').select('id, ap_id').in('id', boostedIds);
      for (const row of originals || []) {
        if (row.ap_id) originalApIds.set(row.id, row.ap_id);
      }
    }

    const orderedItems = await Promise.all(items.map(async (post: any) => {
      if (isBoostPost(post)) {
        // Announce (reblog)
        return {
          '@context': 'https://www.w3.org/ns/activitystreams',
          id: announceActivityId(post),
          type: 'Announce',
          actor: `${baseUrl}/users/${username}`,
          published: post.created_at,
          to: post.visibility === 'unlisted'
            ? [`${baseUrl}/users/${username}/followers`]
            : ['https://www.w3.org/ns/activitystreams#Public'],
          cc: post.visibility === 'unlisted'
            ? ['https://www.w3.org/ns/activitystreams#Public']
            : [`${baseUrl}/users/${username}/followers`],
          object: originalApIds.get(post.metadata.reblog_of) || `${baseUrl}/posts/${post.metadata.reblog_of}`,
        };
      } else {
        return createPostActivity(post, user);
      }
    }));

    const response: any = {
      '@context': 'https://www.w3.org/ns/activitystreams',
      id: cursor 
        ? `${outboxUrl}?cursor=${cursor}&limit=${limit}` 
        : `${outboxUrl}?page=${page || 1}`,
      type: 'OrderedCollectionPage',
      partOf: outboxUrl,
      orderedItems,
    };

    if (hasMore && lastItem?.id) {
      response.next = `${outboxUrl}?cursor=${lastItem.id}&limit=${limit}`;
    }

    // Legacy prev link for page-based
    if (page && parseInt(page) > 1) {
      response.prev = `${outboxUrl}?page=${parseInt(page) - 1}`;
    }

    res.setHeader('Content-Type', 'application/activity+json');
    // Allow remote servers to cache outbox page for 5 minutes
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.json(response);
  })
);

/**
 * A post as ActivityPub, at its id /posts/:postId and at its page /@:username/:postId.
 * Browsers and crawlers pass on (next()) to publicPages/routes.ts, which renders the page.
 *
 * Public and unlisted posts are served to anyone. A followers-only or direct post is served
 * to a signer that may read it (postAccess.ts); anyone else gets the 404 an unknown id gets.
 * At /@:username/:postId the post must be a local one of that account.
 */
async function servePostObject(req: Request, res: Response, postId: string, username: string | null): Promise<unknown> {
  const supabase = getSupabaseClient();

  const { data: post, error } = await supabase
    .from('posts')
    .select(`
      *,
      author:profiles!posts_author_id_fkey (
        id, username, display_name, avatar_url, domain, is_local, public_key, federation_metadata, federated_id
      )
    `)
    .eq('id', postId)
    .maybeSingle();

  if (error || !post || !post.author) {
    return res.status(404).json({ error: 'Post not found' });
  }
  if (username !== null && (post.author.is_local === false || post.author.username !== username)) {
    return res.status(404).json({ error: 'Post not found' });
  }

  // A deleted public post answers 410 Gone, as Mastodon's does: remotes drop their copy.
  // A deleted non-public post reads as absent, like any it was never served to.
  if (post.is_deleted) {
    const wasPublic = post.visibility === 'public' || post.visibility === 'unlisted';
    if (!wasPublic || post.author.is_local === false) return res.status(404).json({ error: 'Post not found' });
    res.setHeader('Content-Type', 'application/activity+json');
    return res.status(410).json(postTombstone(post));
  }

  if (!(await canReadPost(req, post))) {
    return res.status(404).json({ error: 'Post not found' });
  }

  // One URL answers HTML and ActivityPub.
  res.setHeader('Vary', 'Accept');

  // A remote post is its origin's object; serving it here would forge its author.
  if (post.author.is_local === false) {
    if (typeof post.ap_id === 'string' && /^https?:\/\//.test(post.ap_id) && !post.ap_id.startsWith(`https://${config.INSTANCE_DOMAIN}/`)) {
      return res.redirect(302, post.ap_id);
    }
    return res.status(404).json({ error: 'Post not found' });
  }
  const [built, reactionCounts] = await Promise.all([buildLocalNote(post, post.author), postReactionCounts(post.id)]);
  const note = withReactionCounts(built, reactionCounts);

  res.setHeader('Content-Type', 'application/activity+json');
  res.setHeader('Cache-Control', post.visibility === 'public' || post.visibility === 'unlisted'
    ? 'public, max-age=300'
    : PRIVATE_CACHE);
  return res.json(note);
}

function wantsActivityPub(req: Request): boolean {
  const accept = req.headers.accept || '';
  return accept.includes('application/activity+json') || accept.includes('application/ld+json');
}

router.get(
  '/posts/:postId',
  asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    if (!wantsActivityPub(req)) return next();
    return servePostObject(req, res, req.params.postId, null);
  })
);

router.get(
  '/@:username/:postId',
  asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    if (!wantsActivityPub(req)) return next();
    if (!/^[0-9a-f-]{36}$/i.test(req.params.postId)) return res.status(404).json({ error: 'Post not found' });
    return servePostObject(req, res, req.params.postId, req.params.username);
  })
);

/**
 * oEmbed endpoint - allows platforms to embed Harmony posts and server invites.
 * GET /oembed?url=https://domain/posts/:id&format=json
 * GET /oembed?url=https://domain/invite/:code&format=json
 */
router.get(
  '/oembed',
  asyncHandler(async (req: Request, res: Response) => {
    const url = req.query.url as string;
    if (!url) {
      return res.status(400).json({ error: 'Missing url parameter' });
    }

    const inviteCode = inviteCodeFromUrl(url);
    if (inviteCode) {
      const [invite, name] = await Promise.all([loadInvitePreview(inviteCode), cachedInstanceName(getSupabaseClient())]);
      if (invite.status === 'unavailable') {
        res.setHeader('Retry-After', '30');
        res.setHeader('Cache-Control', 'no-store');
        return res.status(503).json({ error: 'Invite preview unavailable' });
      }
      if (invite.status !== 'valid') {
        return res.status(404).json({ error: 'Invite not found' });
      }
      res.setHeader('Content-Type', 'application/json+oembed');
      res.setHeader('Cache-Control', 'public, max-age=300');
      return res.json(renderInviteOEmbed(invite.preview, name));
    }

    const postIdMatch = url.match(/\/posts\/([0-9a-f-]+)/);
    if (!postIdMatch) {
      return res.status(404).json({ error: 'Invalid post URL' });
    }

    const supabase = getSupabaseClient();
    const [{ data: post }, name] = await Promise.all([
      supabase
        .from('posts')
        .select(`
          *,
          author:profiles!posts_author_id_fkey (
            id, username, display_name, avatar_url, domain, is_local
          )
        `)
        .eq('id', postIdMatch[1])
        .eq('is_deleted', false)
        .in('visibility', ['public', 'unlisted'])
        .maybeSingle(),
      cachedInstanceName(supabase),
    ]);

    if (!post || !post.author) {
      return res.status(404).json({ error: 'Post not found' });
    }

    const oembed = renderOEmbed(post, post.author, name);
    res.setHeader('Content-Type', 'application/json+oembed');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    return res.json(oembed);
  })
);

/**
 * Likes collection for a post: one Like per person holding a favourite, emoji reactions
 * implying one included. Mastodon reads totalItems as the favourites count.
 * GET /posts/:postId/likes
 */
router.get(
  '/posts/:postId/likes',
  asyncHandler(async (req: Request, res: Response) => {
    const { postId } = req.params;
    const supabase = getSupabaseClient();
    const postUrl = `https://${config.INSTANCE_DOMAIN}/posts/${postId}`;

    const { data: post } = await supabase
      .from('posts')
      .select('id, ap_id, visibility')
      .eq('id', postId)
      .eq('is_deleted', false)
      .maybeSingle();

    if (!post || !(await canReadPost(req, post))) {
      return res.status(404).json({ error: 'Post not found' });
    }
    if (post.visibility !== 'public' && post.visibility !== 'unlisted') {
      res.setHeader('Cache-Control', PRIVATE_CACHE);
    }

    const { count } = await supabase
      .from('post_interactions')
      .select('id', { count: 'exact', head: true })
      .eq('post_id', postId)
      .eq('interaction_type', 'favorite');

    const page = req.query.page as string | undefined;
    const collectionUrl = `${postUrl}/likes`;

    if (!page) {
      res.setHeader('Content-Type', 'application/activity+json');
      return res.json({
        '@context': 'https://www.w3.org/ns/activitystreams',
        id: collectionUrl,
        type: 'OrderedCollection',
        totalItems: count || 0,
        first: `${collectionUrl}?page=1`,
      });
    }

    const pageNum = parseInt(page, 10) || 1;
    const limit = 50;
    const offset = (pageNum - 1) * limit;

    const { data: interactions } = await supabase
      .from('post_interactions')
      .select(`
        id, created_at,
        profile:profiles!post_interactions_user_id_fkey ( id, username, domain, is_local, federated_id )
      `)
      .eq('post_id', postId)
      .eq('interaction_type', 'favorite')
      .order('created_at', { ascending: true })
      .range(offset, offset + limit - 1);

    const items = (interactions || []).map((i: any) => {
      const profile = i.profile;
      const actorUrl = profile?.is_local
        ? `https://${config.INSTANCE_DOMAIN}/users/${profile.username}`
        : profile?.federated_id || `https://${profile?.domain}/users/${profile?.username}`;

      return {
        type: 'Like',
        actor: actorUrl,
        object: post.ap_id || postUrl,
      };
    });

    const totalItems = count || 0;
    const result: any = {
      '@context': 'https://www.w3.org/ns/activitystreams',
      id: `${collectionUrl}?page=${pageNum}`,
      type: 'OrderedCollectionPage',
      partOf: collectionUrl,
      totalItems,
      orderedItems: items,
    };

    if (offset + limit < totalItems) {
      result.next = `${collectionUrl}?page=${pageNum + 1}`;
    }

    res.setHeader('Content-Type', 'application/activity+json');
    return res.json(result);
  })
);

/**
 * FEP-044f QuoteAuthorization of a local post, served to anyone who may read the post.
 * GET /users/:username/quote_authorizations/:stampId
 */
router.get(
  '/users/:username/quote_authorizations/:stampId',
  asyncHandler(async (req: Request, res: Response) => {
    const { username, stampId } = req.params;
    if (!/^[0-9a-f-]{36}$/i.test(stampId)) {
      return res.status(404).json({ error: 'Not found' });
    }
    const supabase = getSupabaseClient();
    const { data: stamp } = await supabase
      .from('quote_authorizations')
      .select('id, quoting_post_uri, post:posts!quote_authorizations_quoted_post_id_fkey ( id, ap_id, visibility, is_deleted, author:profiles!posts_author_id_fkey ( username, is_local ) )')
      .eq('id', stampId)
      .maybeSingle();
    const post: any = (stamp as any)?.post;
    if (!stamp || !post || post.is_deleted || post.author?.is_local === false || post.author?.username !== username
      || !(await canReadPost(req, post))) {
      return res.status(404).json({ error: 'Not found' });
    }
    res.setHeader('Content-Type', 'application/activity+json');
    res.setHeader('Cache-Control', post.visibility === 'public' || post.visibility === 'unlisted' ? 'public, max-age=300' : PRIVATE_CACHE);
    return res.json(quoteAuthorizationObject(stamp as any, post, username));
  })
);

/**
 * Shares collection for a post: its public and unlisted boosts, as Announce ids. Mastodon
 * reads totalItems as the boosts count.
 * GET /posts/:postId/shares
 */
router.get(
  '/posts/:postId/shares',
  asyncHandler(async (req: Request, res: Response) => {
    const { postId } = req.params;
    const supabase = getSupabaseClient();
    const collectionUrl = `https://${config.INSTANCE_DOMAIN}/posts/${postId}/shares`;

    const { data: post } = await supabase
      .from('posts')
      .select('id, ap_id, visibility')
      .eq('id', postId)
      .eq('is_deleted', false)
      .maybeSingle();

    if (!post || !(await canReadPost(req, post))) {
      return res.status(404).json({ error: 'Post not found' });
    }
    if (post.visibility !== 'public' && post.visibility !== 'unlisted') {
      res.setHeader('Cache-Control', PRIVATE_CACHE);
    }

    const boosts = () => supabase
      .from('posts')
      .select('id, ap_id', { count: 'exact' })
      .eq('metadata->>reblog_of', postId)
      .not('metadata->>is_quote', 'eq', 'true')
      .eq('is_deleted', false)
      .in('visibility', [...PUBLIC_VISIBILITIES]);

    const page = req.query.page as string | undefined;
    res.setHeader('Content-Type', 'application/activity+json');
    if (!page) {
      const { count } = await boosts().limit(0);
      return res.json({
        '@context': 'https://www.w3.org/ns/activitystreams',
        id: collectionUrl,
        type: 'OrderedCollection',
        totalItems: count || 0,
        first: `${collectionUrl}?page=1`,
      });
    }

    const pageNum = parseInt(page, 10) || 1;
    const limit = 50;
    const offset = (pageNum - 1) * limit;
    const { data: rows, count } = await boosts()
      .order('created_at', { ascending: true })
      .range(offset, offset + limit - 1);
    const totalItems = count || 0;
    const result: any = {
      '@context': 'https://www.w3.org/ns/activitystreams',
      id: `${collectionUrl}?page=${pageNum}`,
      type: 'OrderedCollectionPage',
      partOf: collectionUrl,
      totalItems,
      orderedItems: (rows || []).map((row: any) => row.ap_id || `https://${config.INSTANCE_DOMAIN}/activities/${row.id}`),
    };
    if (offset + limit < totalItems) result.next = `${collectionUrl}?page=${pageNum + 1}`;
    return res.json(result);
  })
);

/**
 * Replies collection for a post
 * GET /posts/:postId/replies
 */
router.get(
  '/posts/:postId/replies',
  asyncHandler(async (req: Request, res: Response) => {
    const { postId } = req.params;
    const supabase = getSupabaseClient();
    const postUrl = `https://${config.INSTANCE_DOMAIN}/posts/${postId}`;

    const { data: post } = await supabase
      .from('posts')
      .select('id, ap_id, visibility')
      .eq('id', postId)
      .eq('is_deleted', false)
      .maybeSingle();

    if (!post || !(await canReadPost(req, post))) {
      return res.status(404).json({ error: 'Post not found' });
    }
    if (post.visibility !== 'public' && post.visibility !== 'unlisted') {
      res.setHeader('Cache-Control', PRIVATE_CACHE);
    }

    // Public and unlisted replies only, as Mastodon lists them.
    const { count } = await supabase
      .from('posts')
      .select('id', { count: 'exact', head: true })
      .eq('in_reply_to', postId)
      .eq('is_deleted', false)
      .in('visibility', [...PUBLIC_VISIBILITIES]);

    const page = req.query.page as string | undefined;
    const collectionUrl = `${postUrl}/replies`;

    if (!page) {
      res.setHeader('Content-Type', 'application/activity+json');
      return res.json({
        '@context': 'https://www.w3.org/ns/activitystreams',
        id: collectionUrl,
        type: 'OrderedCollection',
        totalItems: count || 0,
        first: `${collectionUrl}?page=1`,
      });
    }

    const pageNum = parseInt(page, 10) || 1;
    const limit = 20;
    const offset = (pageNum - 1) * limit;

    const { data: replies } = await supabase
      .from('posts')
      .select('id, ap_id')
      .eq('in_reply_to', postId)
      .eq('is_deleted', false)
      .in('visibility', [...PUBLIC_VISIBILITIES])
      .order('created_at', { ascending: true })
      .range(offset, offset + limit - 1);

    // Items are ids, as Mastodon lists other accounts' replies: each object is dereferenced
    // from its own host.
    const items = (replies || []).map((reply: any) =>
      reply.ap_id || `https://${config.INSTANCE_DOMAIN}/posts/${reply.id}`
    );

    const totalItems = count || 0;
    const result: any = {
      '@context': 'https://www.w3.org/ns/activitystreams',
      id: `${collectionUrl}?page=${pageNum}`,
      type: 'OrderedCollectionPage',
      partOf: collectionUrl,
      totalItems,
      orderedItems: items,
    };

    if (offset + limit < totalItems) {
      result.next = `${collectionUrl}?page=${pageNum + 1}`;
    }

    res.setHeader('Content-Type', 'application/activity+json');
    return res.json(result);
  })
);

const CONTEXT_PAGE_SIZE = 20;
const UUID_PATH = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * FEP-7888 context of the thread rooted at a post (toActivityPub.threadContextUrl)
 * GET /posts/:postId/context
 *
 * An OrderedCollection of the root and the thread's public and unlisted posts, oldest first,
 * as ids, 20 to a page; `attributedTo` is the root's author. Served when the root is a root
 * (no conversation_root_id), not deleted, and readable by the request (canReadPost).
 */
router.get(
  '/posts/:postId/context',
  asyncHandler(async (req: Request, res: Response) => {
    const { postId } = req.params;
    if (!UUID_PATH.test(postId)) return res.status(404).json({ error: 'Post not found' });
    const supabase = getSupabaseClient();

    const { data: root } = await supabase
      .from('posts')
      .select('id, ap_id, visibility, conversation_root_id, author:profiles!posts_author_id_fkey ( federated_id )')
      .eq('id', postId)
      .eq('is_deleted', false)
      .maybeSingle();

    if (!root || root.conversation_root_id || !(await canReadPost(req, root))) {
      return res.status(404).json({ error: 'Post not found' });
    }
    if (root.visibility !== 'public' && root.visibility !== 'unlisted') {
      res.setHeader('Cache-Control', PRIVATE_CACHE);
    }

    const thread = (head = false) => supabase
      .from('posts')
      .select('id, ap_id', { count: 'exact', head })
      .or(`id.eq.${root.id},and(conversation_root_id.eq.${root.id},visibility.in.(${PUBLIC_VISIBILITIES.join(',')}))`)
      .eq('is_deleted', false);

    const collectionUrl = threadContextUrl(root.id);
    const owner = (root as any).author?.federated_id;
    const page = req.query.page as string | undefined;
    res.setHeader('Content-Type', 'application/activity+json');

    if (!page) {
      const { count } = await thread(true);
      return res.json({
        '@context': 'https://www.w3.org/ns/activitystreams',
        id: collectionUrl,
        type: 'OrderedCollection',
        ...(owner ? { attributedTo: owner } : {}),
        totalItems: count || 0,
        first: `${collectionUrl}?page=1`,
      });
    }

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const offset = (pageNum - 1) * CONTEXT_PAGE_SIZE;
    const { data: posts, count } = await thread()
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .range(offset, offset + CONTEXT_PAGE_SIZE - 1);

    const totalItems = count || 0;
    const result: any = {
      '@context': 'https://www.w3.org/ns/activitystreams',
      id: `${collectionUrl}?page=${pageNum}`,
      type: 'OrderedCollectionPage',
      partOf: collectionUrl,
      totalItems,
      orderedItems: (posts || []).map((p: any) => p.ap_id || `https://${config.INSTANCE_DOMAIN}/posts/${p.id}`),
    };
    if (offset + CONTEXT_PAGE_SIZE < totalItems) result.next = `${collectionUrl}?page=${pageNum + 1}`;
    if (pageNum > 1) result.prev = `${collectionUrl}?page=${pageNum - 1}`;
    return res.json(result);
  })
);

/**
 * Process delivery queue (called by cron or manually)
 * POST /api/activitypub/process-delivery
 * Requires admin authentication.
 */
router.post(
  '/api/activitypub/process-delivery',
  asyncHandler(async (req: Request, res: Response) => {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
      res.status(401).json({ error: 'Authorization required' });
      return;
    }

    const supabaseAuth = getSupabaseClientWithAuth(authHeader.substring(7));
    const { data: { user }, error: authError } = await supabaseAuth.auth.getUser();
    if (authError || !user) {
      res.status(401).json({ error: 'Invalid token' });
      return;
    }

    const supabase = getSupabaseClient();
    const { data: profile } = await supabase
      .from('profiles')
      .select('is_admin')
      .eq('auth_user_id', user.id)
      .single();

    if (!profile?.is_admin) {
      res.status(403).json({ error: 'Admin access required' });
      return;
    }

    const { DeliveryQueue } = await import('./DeliveryQueue.js');
    
    const result = await DeliveryQueue.processQueue();

    res.json({
      success: true,
      ...result,
    });
  })
);

/**
 * GET /messages/:id
 * Serve a DM message as an ActivityPub Note object so remote instances
 * can dereference inReplyTo references pointing to our messages.
 * Only returns messages that have been federated (federation_status = 'completed').
 * A channel message follows its channel's read rules (groupAccess.ts); a conversation
 * message is served to a signer whose instance has a participant (postAccess.ts).
 */
router.get(
  '/messages/:id',
  asyncHandler(async (req: Request, res: Response) => {
    const accept = req.headers.accept || '';
    const isAPRequest = accept.includes('application/activity+json')
      || accept.includes('application/ld+json');

    if (!isAPRequest) {
      res.status(406).json({ error: 'Not Acceptable' });
      return;
    }

    const messageId = req.params.id;
    if (!messageId || !/^[a-f0-9-]{36}$/.test(messageId)) {
      res.status(404).json({ error: 'Not found' });
      return;
    }

    const supabase = getSupabaseClient();
    const domain = config.INSTANCE_DOMAIN;

    const { data: message, error } = await supabase
      .from('messages')
      .select(`
        id, content, created_at, metadata, channel_id,
        user:profiles!messages_user_id_fkey(id, username),
        conversation:conversations!messages_conversation_id_fkey(id, type),
        channel:channels!messages_channel_id_fkey(server_id)
      `)
      .eq('id', messageId)
      .eq('federation_status', 'completed')
      .single();

    if (error || !message || !message.user) {
      res.status(404).json({ error: 'Not found' });
      return;
    }

    // A channel message is served under its channel's read rules
    // (groupAccess.ts); anything else reads as absent.
    let cacheControl = 'max-age=300';
    const conversationId = (message.conversation as any)?.id as string | undefined;
    if (!message.channel_id) {
      if (!conversationId || !(await canReadConversation(req, conversationId))) {
        res.status(404).json({ error: 'Not found' });
        return;
      }
      cacheControl = PRIVATE_CACHE;
    }
    if (message.channel_id) {
      const serverId = (message.channel as any)?.server_id;
      const access = serverId ? await loadGroupAccess(serverId, await verifiedSigner(req)) : null;
      if (!access || !readableChannelIds(access).has(message.channel_id)) {
        res.status(404).json({ error: 'Not found' });
        return;
      }
      const cutoffs = await loadHistoryCutoffs(serverId, access);
      if (!cutoffs || !withinHistory(cutoffs, message.channel_id, message.created_at)) {
        res.status(404).json({ error: 'Not found' });
        return;
      }
      if (!isPublicView(access, [message.channel_id])) cacheControl = 'private, no-store';
    }

    const author = message.user as any;
    const conv = message.conversation as any;

    const note: any = {
      '@context': 'https://www.w3.org/ns/activitystreams',
      id: `https://${domain}/messages/${message.id}`,
      type: 'Note',
      attributedTo: `https://${domain}/users/${author.username}`,
      published: message.created_at,
      content: typeof message.content === 'string' ? message.content : '',
    };

    if (message.metadata?.conversation) {
      note.conversation = message.metadata.conversation;
    }
    if (message.metadata?.in_reply_to_ap) {
      note.inReplyTo = message.metadata.in_reply_to_ap;
    }

    if (conv?.type === 'group') {
      note['harmony:conversationType'] = 'group';
      note['harmony:conversationId'] = conv.id;
    }

    note.directMessage = true;

    res.set('Content-Type', 'application/activity+json; charset=utf-8');
    res.set('Cache-Control', cacheControl);
    res.json(note);
  })
);

export default router;

