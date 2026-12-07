import { Router } from 'express';
import { requireAdmin, requirePermission } from '../middleware/adminAuth.middleware.js';
import {
  adminArchiveCluster,
  adminCreateCluster,
  adminGetClusters,
  adminRestoreCluster,
  adminSyncClusters,
  adminUpdateCluster,
} from '../controllers/clusters.controller.js';

// Cluster (2026-12-07): price regions drawn on a map. Regions decide loose
// prices, so they sit under the same products permissions as /price-regions.
const router = Router();

router.get('/clusters', requireAdmin, requirePermission('products.view'), adminGetClusters);
router.post('/clusters', requireAdmin, requirePermission('products.edit'), adminCreateCluster);
router.post('/clusters/sync', requireAdmin, requirePermission('products.edit'), adminSyncClusters);
router.patch('/clusters/:id', requireAdmin, requirePermission('products.edit'), adminUpdateCluster);
// The same change by PUT: the KeepCheck Android app's HTTP client cannot send PATCH.
router.put('/clusters/:id', requireAdmin, requirePermission('products.edit'), adminUpdateCluster);
router.post('/clusters/:id/archive', requireAdmin, requirePermission('products.edit'), adminArchiveCluster);
router.post('/clusters/:id/restore', requireAdmin, requirePermission('products.edit'), adminRestoreCluster);

export default router;
