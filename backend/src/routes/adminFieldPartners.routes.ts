import { Router } from 'express';
import { requireAdmin, requirePermission } from '../middleware/adminAuth.middleware.js';
import { getFieldLocations, reportFieldLocation, stopFieldLocation } from '../controllers/fieldPartners.controller.js';

// Field partners (2026-12-08): marketing partners who onboard shops with the
// KeepCheck app. The app reports where they are; super admins see them on a map.
const router = Router();

router.post('/field/location', requireAdmin, requirePermission('field_location.report'), reportFieldLocation);
router.post('/field/location/stop', requireAdmin, requirePermission('field_location.report'), stopFieldLocation);
// Super admins only: the check is in the controller (no other role may hold it).
router.get('/field/locations', requireAdmin, getFieldLocations);

export default router;
