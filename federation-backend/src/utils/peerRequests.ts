/**
 * Requests between instances for one account: a host route signed by a member's actor, and the
 * member's instance answering its own signed-in account. Shared by activities/federationRoutes.ts
 * and botCommands/federationRoutes.ts.
 */

import type { Request, Response } from 'express'
import config from '../config/index.js'
import { getSupabaseClient } from '../config/supabase.js'
import { SignatureService } from '../activitypub/SignatureService.js'
import { BlockedInstancesCache } from '../services/BlockedInstancesCache.js'
import { bearerToken, meetsAssurance } from './sessionAssurance.js'

/** A refusal with its HTTP status and the code the body names. */
export class Refusal extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code)
  }
}

export function refuse(res: Response, status: number, code: string): void {
  res.status(status).json({ error: code })
}

export function hostOrigin(): string {
  return `https://${config.INSTANCE_DOMAIN}`
}

/**
 * The signer of `req`, when it is `actor`; throws a Refusal otherwise. The signer names the path
 * under /api/federation, which nginx and Caddy strip before the router's mount.
 */
export async function signedActor(req: Request, actor: string): Promise<void> {
  const signature = req.headers.signature
  if (typeof signature !== 'string' || !signature) throw new Refusal(401, 'SIGNATURE')
  const path = req.originalUrl || req.path
  const verification = await SignatureService.verifySignature(
    signature,
    req.headers as Record<string, string>,
    req.method,
    path.startsWith('/api/federation/') ? path : `/api/federation${path}`,
    (req as any).rawBody || req.body,
    req.protocol,
  )
  if (!verification.verified || !verification.actorUrl) throw new Refusal(401, 'SIGNATURE')
  if (!SignatureService.verifyActorMatch(actor, verification.actorUrl)) throw new Refusal(403, 'NOT_FOUND')
}

/** This instance's profile of a remote actor; a Refusal for an unknown, local or blocked one. */
export async function remoteProfile(actor: string): Promise<string> {
  const host = new URL(actor).hostname.toLowerCase()
  if (BlockedInstancesCache.isBlocked(host)) throw new Refusal(403, 'NOT_FOUND')
  const { data, error } = await getSupabaseClient()
    .from('profiles')
    .select('id, is_local, is_suspended')
    .eq('federated_id', actor)
    .maybeSingle()
  if (error) throw new Error(`profile of ${actor}: ${error.message}`)
  if (!data?.id || data.is_local !== false || data.is_suspended === true) throw new Refusal(403, 'NOT_FOUND')
  return data.id as string
}

export interface Member {
  profileId: string
  actor: string
  token: string
}

/** The signed-in local account of a Bearer access token; a Refusal otherwise. */
export async function member(req: Request): Promise<Member> {
  const token = bearerToken(req.headers.authorization)
  if (!token) throw new Refusal(401, 'UNAUTHORIZED')
  const supabase = getSupabaseClient()
  const { data: { user }, error } = await supabase.auth.getUser(token)
  if (error || !user || !meetsAssurance(user, token)) throw new Refusal(401, 'UNAUTHORIZED')
  const { data: profile } = await supabase
    .from('profiles')
    .select('id, username, is_suspended')
    .eq('auth_user_id', user.id)
    .eq('is_local', true)
    .maybeSingle()
  if (!profile?.id || !profile.username || profile.is_suspended === true) throw new Refusal(401, 'UNAUTHORIZED')
  return { profileId: profile.id, actor: `${hostOrigin()}/users/${profile.username}`, token }
}
