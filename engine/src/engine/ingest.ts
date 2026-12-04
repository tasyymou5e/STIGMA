// Ingest engine: parse a checklist of any supported format and persist the
// normalized reviews against an asset, recording an ingest run.
import { parseChecklist } from './parse/index.js'
import type { ChecklistSource } from './types.js'
import { ensureAsset } from '../repositories/assets.js'
import { upsertReviews, carryReviewsOnRevisionUpgrade } from '../repositories/reviews.js'
import { recordIngestRun } from '../repositories/runs.js'
import { pool } from '../db/pool.js'
import type { RowDataPacket } from 'mysql2'
import type { PoolConnection } from 'mysql2/promise'

/**
 * Active revision of a benchmark, or null. Only a missing current_rev table
 * (minimal deployments) is tolerated; any other error aborts the ingest.
 */
async function currentRevIdFor(conn: PoolConnection, benchmarkId: string): Promise<string | null> {
  try {
    const [rows] = await conn.query<RowDataPacket[]>('SELECT revId FROM current_rev WHERE benchmarkId = ? LIMIT 1', [
      benchmarkId
    ])
    return rows.length > 0 ? String(rows[0].revId) : null
  } catch (e) {
    if ((e as { code?: string }).code === 'ER_NO_SUCH_TABLE') return null
    throw e
  }
}

export interface IngestResult {
  assetId: number
  assetName: string
  source: ChecklistSource
  benchmarkId: string
  revision: string
  reviewCount: number
  /** Number of reviews carried forward from a prior revision via content-hash matching */
  reviewsCarried: number
}

export async function ingestChecklist(
  collectionId: number,
  content: string,
  username: string,
  source?: ChecklistSource
): Promise<IngestResult> {
  const parsed = parseChecklist(content, source)
  const assetName = parsed.hostName || 'unknown-host'

  // One transaction for asset creation, review upsert, carry-forward and the
  // ingest_run record: a failure in any step leaves the database unchanged
  // instead of half-imported.
  const conn = await pool.getConnection()
  let assetId: number
  let reviewsCarried = 0
  try {
    await conn.beginTransaction()
    assetId = await ensureAsset(collectionId, assetName, conn)
    await upsertReviews(assetId, parsed.benchmarkId, parsed.reviews, username, conn)

    // Content-hash review persistence: carry reviews that survived a STIG
    // revision upgrade (same check content, potentially different ruleId).
    const currentRevId = await currentRevIdFor(conn, parsed.benchmarkId)
    if (currentRevId) {
      reviewsCarried = await carryReviewsOnRevisionUpgrade(assetId, parsed.benchmarkId, currentRevId, username, conn)
    }

    await recordIngestRun(
      {
        collectionId,
        assetId,
        source: parsed.source,
        benchmarkId: parsed.benchmarkId,
        reviewCount: parsed.reviews.length,
        username
      },
      conn
    )
    await conn.commit()
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
  return {
    assetId,
    assetName,
    source: parsed.source,
    benchmarkId: parsed.benchmarkId,
    revision: parsed.revision,
    reviewCount: parsed.reviews.length,
    reviewsCarried
  }
}
