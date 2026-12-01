import { Router } from 'express';
import { requireAdmin, requirePermission } from '../middleware/adminAuth.middleware.js';
import { getOverview, getOpenOrders, getMe, revokeOtherSessions, changeOwnPassword } from '../controllers/adminOverview.controller.js';
import { getLiveMap, getLiveAnalytics, getLiveFeed } from '../controllers/adminLive.controller.js';

const router = Router();

router.get('/overview', requireAdmin, requirePermission('dashboard.view'), getOverview);
// Home screen live data (controllers/adminLive.controller.ts).
router.get('/live/map', requireAdmin, requirePermission('dashboard.view'), getLiveMap);
router.get('/live/analytics', requireAdmin, requirePermission('dashboard.view'), getLiveAnalytics);
router.get('/live/feed', requireAdmin, requirePermission('dashboard.view'), getLiveFeed);
router.get('/orders/open', requireAdmin, requirePermission('orders.view'), getOpenOrders);
// The signed-in admin's own account: no extra permission, it is theirs.
router.get('/me', requireAdmin, getMe);
router.post('/me/sessions/revoke-others', requireAdmin, revokeOtherSessions);
router.post('/me/password', requireAdmin, changeOwnPassword);

export default router;
