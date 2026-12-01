import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { sharedRateLimitStore } from '../utils/rateLimitStore.js';
import { AdminController } from '../controllers/admin.controller.js';
import { requireAdmin } from '../middleware/adminAuth.middleware.js';
import { getTwoFactor, setupTwoFactor, enableTwoFactor, disableTwoFactor, resetTwoFactorFor } from '../controllers/adminTwoFactor.controller.js';

const router = Router();
const ctrl = new AdminController();

// Max 10 login attempts per email per 15 minutes (mirrors verifyOtpLimiter in auth.routes.ts).
const adminLoginLimiter = rateLimit({
  // Shared across Vercel instances (utils/rateLimitStore.ts).
  store: sharedRateLimitStore('admin-login'),
  windowMs: 15 * 60 * 1000,
  max: 10,
  keyGenerator: (req) => (req.body?.email || req.ip || 'unknown').toLowerCase(),
  message: { error: 'Too many login attempts. Please wait 15 minutes.' },
  standardHeaders: true,
  legacyHeaders: false,
});

router.post('/login', adminLoginLimiter, ctrl.login.bind(ctrl));
router.post('/logout', requireAdmin, ctrl.logout.bind(ctrl));
// Two-step sign-in (optional per admin). Declared before '/:id' so '2fa' is never read as an admin id.
router.get('/2fa', requireAdmin, getTwoFactor);
router.post('/2fa/setup', requireAdmin, setupTwoFactor);
router.post('/2fa/enable', requireAdmin, enableTwoFactor);
router.post('/2fa/disable', requireAdmin, disableTwoFactor);
router.post('/:id/2fa/reset', requireAdmin, resetTwoFactorFor);
router.post('/create', requireAdmin, ctrl.createAdmin.bind(ctrl));
router.patch('/:id', requireAdmin, ctrl.updateAdmin.bind(ctrl));
router.delete('/:id', requireAdmin, ctrl.deleteAdmin.bind(ctrl));

export default router;
