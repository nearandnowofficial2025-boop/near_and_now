/**
 * HTTP handlers for the admin Cluster page (2026-12-07): price regions as
 * areas on a map. The rules live in clusters.service.ts.
 */
import { Request, Response } from 'express';
import { sendError, AppError } from '../utils/httpError.js';
import * as clusters from '../services/clusters.service.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function regionId(req: Request): string {
  if (!UUID_RE.test(String(req.params.id))) throw new AppError('Region not found', 404);
  return req.params.id;
}

/** GET /api/admin/clusters */
export async function adminGetClusters(_req: Request, res: Response) {
  try {
    res.json({ success: true, ...(await clusters.getClusters()) });
  } catch (err) {
    return sendError(res, 'clusters.adminGetClusters', 'Could not load the Cluster map', err);
  }
}

/** POST /api/admin/clusters {name, nickname?, color?, tags?, notes?, boundary?, boundary_source?, pincodes?} */
export async function adminCreateCluster(req: Request, res: Response) {
  try {
    res.json({ success: true, ...(await clusters.createCluster(req.body ?? {}, req.adminId!)) });
  } catch (err) {
    return sendError(res, 'clusters.adminCreateCluster', 'Could not create the region', err);
  }
}

/** PATCH /api/admin/clusters/:id — any of the fields of POST; boundary: null removes the boundary. */
export async function adminUpdateCluster(req: Request, res: Response) {
  try {
    res.json({ success: true, ...(await clusters.updateCluster(regionId(req), req.body ?? {}, req.adminId!)) });
  } catch (err) {
    return sendError(res, 'clusters.adminUpdateCluster', 'Could not save the region', err);
  }
}

/** POST /api/admin/clusters/:id/archive */
export async function adminArchiveCluster(req: Request, res: Response) {
  try {
    res.json({ success: true, ...(await clusters.archiveCluster(regionId(req), req.adminId!)) });
  } catch (err) {
    return sendError(res, 'clusters.adminArchiveCluster', 'Could not archive the region', err);
  }
}

/** POST /api/admin/clusters/:id/restore */
export async function adminRestoreCluster(req: Request, res: Response) {
  try {
    res.json({ success: true, ...(await clusters.restoreCluster(regionId(req), req.adminId!)) });
  } catch (err) {
    return sendError(res, 'clusters.adminRestoreCluster', 'Could not restore the region', err);
  }
}

/** POST /api/admin/clusters/sync — put shops that opened or moved into the region they are inside. */
export async function adminSyncClusters(req: Request, res: Response) {
  try {
    res.json({ success: true, ...(await clusters.syncClusters(req.adminId!)) });
  } catch (err) {
    return sendError(res, 'clusters.adminSyncClusters', 'Could not sync the shops', err);
  }
}
