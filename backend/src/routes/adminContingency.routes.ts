import { Router } from 'express';
import { requireAdmin, requirePermission } from '../middleware/adminAuth.middleware.js';
import {
  getContingency,
  armContingency,
  withdrawContingency,
  resetContingency,
} from '../controllers/adminContingency.controller.js';

const router = Router();

// Reading the state is open to every signed-in admin: every panel shows the
// banner and the Master Reset button while a shutdown is on.
router.get('/contingency', requireAdmin, getContingency);
router.post('/contingency/arm', requireAdmin, requirePermission('contingency.trigger'), armContingency);
router.post('/contingency/withdraw', requireAdmin, requirePermission('contingency.trigger'), withdrawContingency);
router.post('/contingency/reset', requireAdmin, requirePermission('contingency.trigger'), resetContingency);

export default router;
