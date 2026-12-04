// Per-collection RBAC for ERIC.
//
// Collection roles: 1=Restricted, 2=Full, 3=Manage, 4=Owner.
// Users with the realm role "admin" bypass collection checks.
//
// Guards (Fastify preHandlers):
//   requireCollectionRole(minRole, param='id')      — :param is a collectionId
//   requireAssetRole(minRole, param='id')           — :param is an assetId
//   requireReviewRole(minRole, param='reviewId')    — :param is a reviewId
//   requireAssetInCollection(assetParam, collParam) — asset must belong to collection
//   requireAdmin                                    — realm role "admin"
//
// Helpers for list / cross-collection endpoints:
//   isAdmin(req), getAccessibleCollectionIds(req), getCollectionRoleForRequest(req, id)
import type { FastifyReply, FastifyRequest } from 'fastify'
import { pool, type Row } from '../db/pool.js'

export type CollectionRole = 1 | 2 | 3 | 4

export const ROLE_RESTRICTED: CollectionRole = 1
export const ROLE_FULL: CollectionRole = 2
export const ROLE_MANAGE: CollectionRole = 3
export const ROLE_OWNER: CollectionRole = 4

// ---------------------------------------------------------------------------
// Query helpers
// ---------------------------------------------------------------------------

/**
 * Returns the effective (MAX) roleId granted to userId on collectionId,
 * considering both direct grants and group-inherited grants.
 * Returns null when the user has no grant on this collection.
 */
export async function getCollectionRole(collectionId: number, userId: number): Promise<number | null> {
  if (!userId) return null
  const sql = `
    SELECT MAX(cg.roleId) AS roleId
    FROM collection_grant cg
    WHERE cg.collectionId = :collectionId
      AND (
        cg.userId = :userId
        OR cg.userGroupId IN (
          SELECT userGroupId FROM user_group_user_map WHERE userId = :userId
        )
      )
  `
  const [rows] = await pool.execute<Row[]>(sql, { collectionId, userId })
  const row = rows[0] as { roleId: number | null } | undefined
  if (!row || row.roleId === null || row.roleId === undefined) return null
  return Number(row.roleId)
}

/**
 * True when the caller holds the "admin" realm role. Admins always have full
 * access to every collection; there is no separate "elevated" mode (the old
 * ?elevate=true flag could only be set by admins, so it never changed access).
 */
export function isAdmin(req: FastifyRequest): boolean {
  return req.user?.roles?.has('admin') === true
}

/**
 * Effective role for the requesting user on a collection. Admins get Owner.
 */
export async function getCollectionRoleForRequest(req: FastifyRequest, collectionId: number): Promise<number | null> {
  if (isAdmin(req)) return ROLE_OWNER
  return getCollectionRole(collectionId, req.userId)
}

/**
 * Collection ids the caller may read. Returns null for admins (meaning "all").
 */
export async function getAccessibleCollectionIds(req: FastifyRequest): Promise<number[] | null> {
  if (isAdmin(req)) return null
  if (!req.userId) return []
  const [rows] = await pool.execute<Row[]>(
    `SELECT DISTINCT cg.collectionId
       FROM collection_grant cg
      WHERE cg.userId = :userId
         OR cg.userGroupId IN (
              SELECT userGroupId FROM user_group_user_map WHERE userId = :userId
            )`,
    { userId: req.userId }
  )
  return rows.map((r) => Number((r as { collectionId: number }).collectionId))
}

/** Throws a 403 (via statusCode) unless the caller holds minRole on collectionId. */
export async function assertCollectionRole(
  req: FastifyRequest,
  collectionId: number,
  minRole: CollectionRole
): Promise<void> {
  const role = await getCollectionRoleForRequest(req, collectionId)
  if (role === null || role < minRole) {
    throw Object.assign(new Error('Insufficient collection access'), { statusCode: 403 })
  }
}

async function collectionIdOfAsset(assetId: number): Promise<number | null> {
  const [rows] = await pool.execute<Row[]>('SELECT collectionId FROM asset WHERE assetId = :assetId', { assetId })
  const row = rows[0] as { collectionId: number } | undefined
  return row ? Number(row.collectionId) : null
}

async function collectionIdOfReview(reviewId: number): Promise<number | null> {
  const [rows] = await pool.execute<Row[]>(
    `SELECT a.collectionId
       FROM review r
       JOIN asset a ON a.assetId = r.assetId
      WHERE r.reviewId = :reviewId`,
    { reviewId }
  )
  const row = rows[0] as { collectionId: number } | undefined
  return row ? Number(row.collectionId) : null
}

function positiveIntParam(req: FastifyRequest, param: string): number | null {
  const raw = (req.params as Record<string, string> | undefined)?.[param]
  const n = Number(raw)
  return Number.isInteger(n) && n > 0 ? n : null
}

async function checkRole(
  req: FastifyRequest,
  reply: FastifyReply,
  collectionId: number,
  minRole: CollectionRole
): Promise<unknown> {
  const role = await getCollectionRole(collectionId, req.userId)
  if (role === null) {
    return reply.code(403).send({ error: 'No collection grant' })
  }
  if (role < minRole) {
    return reply.code(403).send({ error: 'Insufficient collection role', required: minRole, actual: role })
  }
}

// ---------------------------------------------------------------------------
// Guards
// ---------------------------------------------------------------------------

/** 403 unless the caller holds at least minRole on the collection in :param. */
export function requireCollectionRole(minRole: CollectionRole, param = 'id') {
  return async (req: FastifyRequest, reply: FastifyReply): Promise<unknown> => {
    const collectionId = positiveIntParam(req, param)
    if (collectionId === null) {
      return reply.code(400).send({ error: `Invalid ${param}` })
    }
    if (isAdmin(req)) return
    return checkRole(req, reply, collectionId, minRole)
  }
}

/** 403 unless the caller holds at least minRole on the collection owning the asset in :param. */
export function requireAssetRole(minRole: CollectionRole, param = 'id') {
  return async (req: FastifyRequest, reply: FastifyReply): Promise<unknown> => {
    const assetId = positiveIntParam(req, param)
    if (assetId === null) {
      return reply.code(400).send({ error: `Invalid ${param}` })
    }
    if (isAdmin(req)) return
    const collectionId = await collectionIdOfAsset(assetId)
    // Unknown asset: respond 403 rather than 404 so ids cannot be enumerated.
    if (collectionId === null) {
      return reply.code(403).send({ error: 'No collection grant' })
    }
    return checkRole(req, reply, collectionId, minRole)
  }
}

/** 403 unless the caller holds at least minRole on the collection owning the review in :param. */
export function requireReviewRole(minRole: CollectionRole, param = 'reviewId') {
  return async (req: FastifyRequest, reply: FastifyReply): Promise<unknown> => {
    const reviewId = positiveIntParam(req, param)
    if (reviewId === null) {
      return reply.code(400).send({ error: `Invalid ${param}` })
    }
    if (isAdmin(req)) return
    const collectionId = await collectionIdOfReview(reviewId)
    if (collectionId === null) {
      return reply.code(403).send({ error: 'No collection grant' })
    }
    return checkRole(req, reply, collectionId, minRole)
  }
}

/**
 * 404 unless the asset in :assetParam belongs to the collection in :collectionParam.
 * Use after requireCollectionRole on routes carrying both ids, so a grant on one
 * collection cannot be used to reach another collection's assets.
 */
export function requireAssetInCollection(assetParam = 'assetId', collectionParam = 'id') {
  return async (req: FastifyRequest, reply: FastifyReply): Promise<unknown> => {
    const assetId = positiveIntParam(req, assetParam)
    const collectionId = positiveIntParam(req, collectionParam)
    if (assetId === null || collectionId === null) {
      return reply.code(400).send({ error: 'Invalid id' })
    }
    const owner = await collectionIdOfAsset(assetId)
    if (owner !== collectionId) {
      return reply.code(404).send({ error: 'Asset not found in collection' })
    }
  }
}

/**
 * 404 unless the review in :reviewParam belongs to the collection in :collectionParam.
 */
export function requireReviewInCollection(reviewParam = 'id', collectionParam = 'collectionId') {
  return async (req: FastifyRequest, reply: FastifyReply): Promise<unknown> => {
    const reviewId = positiveIntParam(req, reviewParam)
    const collectionId = positiveIntParam(req, collectionParam)
    if (reviewId === null || collectionId === null) {
      return reply.code(400).send({ error: 'Invalid id' })
    }
    const owner = await collectionIdOfReview(reviewId)
    if (owner !== collectionId) {
      return reply.code(404).send({ error: 'Review not found in collection' })
    }
  }
}

/** 403 unless the caller holds the "admin" realm role. */
export async function requireAdmin(req: FastifyRequest, reply: FastifyReply): Promise<unknown> {
  if (!req.user?.roles?.has('admin')) {
    return reply.code(403).send({ error: 'Admin role required' })
  }
}

/**
 * Throws 400 (via statusCode) unless every assetId belongs to collectionId.
 * Use in handlers that accept asset ids in the body or query string.
 */
export async function assertAssetsInCollection(collectionId: number, assetIds: readonly number[]): Promise<void> {
  const unique = [...new Set(assetIds)]
  if (unique.length === 0) return
  const [rows] = await pool.query<Row[]>('SELECT COUNT(*) AS n FROM asset WHERE collectionId = ? AND assetId IN (?)', [
    collectionId,
    unique
  ])
  const n = Number((rows[0] as { n: number } | undefined)?.n ?? 0)
  if (n !== unique.length) {
    throw Object.assign(new Error('One or more assets do not belong to this collection'), { statusCode: 400 })
  }
}
