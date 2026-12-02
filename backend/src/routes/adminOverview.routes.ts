import { Router } from 'express';
import { requireAdmin, requirePermission } from '../middleware/adminAuth.middleware.js';
import { getOverview, getOpenOrders, getMe, revokeOtherSessions, changeOwnPassword } from '../controllers/adminOverview.controller.js';
import { getLiveMap, getLiveAnalytics, getLiveFeed } from '../controllers/adminLive.controller.js';
import { getStoreDetail, getRiderDetail } from '../controllers/adminEntityDetail.controller.js';
import { listOrders, getOrderDetail, refundOrder, listRiders, riderAction, search } from '../controllers/adminOps.controller.js';

const router = Router();

router.get('/overview', requireAdmin, requirePermission('dashboard.view'), getOverview);
// Home screen live data (controllers/adminLive.controller.ts).
router.get('/live/map', requireAdmin, requirePermission('dashboard.view'), getLiveMap);
router.get('/live/analytics', requireAdmin, requirePermission('dashboard.view'), getLiveAnalytics);
router.get('/live/feed', requireAdmin, requirePermission('dashboard.view'), getLiveFeed);
// The store and rider pages opened from the map (controllers/adminEntityDetail.controller.ts).
router.get('/live/stores/:id', requireAdmin, requirePermission('store_verification.view'), getStoreDetail);
router.get('/live/riders/:id', requireAdmin, requirePermission('delivery_partners.view'), getRiderDetail);
router.get('/orders/open', requireAdmin, requirePermission('orders.view'), getOpenOrders);
// Day-to-day work from the app (controllers/adminOps.controller.ts).
router.get('/orders/list', requireAdmin, requirePermission('orders.view'), listOrders);
router.get('/live/orders/:id', requireAdmin, requirePermission('orders.view'), getOrderDetail);
router.post('/orders/:id/refund', requireAdmin, requirePermission('payments.edit'), refundOrder);
router.get('/riders', requireAdmin, requirePermission('delivery_partners.view'), listRiders);
router.post('/riders/:id/action', requireAdmin, requirePermission('delivery_partners.edit'), riderAction);
router.get('/search', requireAdmin, requirePermission('dashboard.view'), search);
// The signed-in admin's own account: no extra permission, it is theirs.
router.get('/me', requireAdmin, getMe);
router.post('/me/sessions/revoke-others', requireAdmin, revokeOtherSessions);
router.post('/me/password', requireAdmin, changeOwnPassword);

export default router;
