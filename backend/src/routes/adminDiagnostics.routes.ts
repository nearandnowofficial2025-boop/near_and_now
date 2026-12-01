import { Router, Request, Response } from 'express';
import { requireAdmin, requirePermission } from '../middleware/adminAuth.middleware.js';
import { sendError } from '../utils/httpError.js';
import { CATEGORIES, runDiagnostics } from '../services/diagnostics.service.js';

const router = Router();

// The areas that can be scanned, for the picker.
router.get('/diagnostics', requireAdmin, requirePermission('diagnostics.run'), (_req: Request, res: Response) => {
  res.json({ success: true, categories: CATEGORIES });
});

// POST { categories?: string[] } — runs the read-only checks (services/diagnostics.service.ts). Omit categories to scan everything.
router.post('/diagnostics/run', requireAdmin, requirePermission('diagnostics.run'), async (req: Request, res: Response) => {
  try {
    const categories = Array.isArray(req.body?.categories) ? (req.body.categories as unknown[]).map(String) : undefined;
    res.json({ success: true, ...(await runDiagnostics(categories)) });
  } catch (error) {
    return sendError(res, 'adminDiagnostics.run', 'Could not run the system diagnosis', error, undefined, { success: false });
  }
});

export default router;
