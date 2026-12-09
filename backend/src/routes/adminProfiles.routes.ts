import { Router } from 'express';
import multer from 'multer';
import { requireAdmin } from '../middleware/adminAuth.middleware.js';
import { ID_CARD_MAX_BYTES } from '../utils/idCardPdf.js';
import { deleteAdminIdCard, getAdminProfile, saveAdminProfile, uploadAdminIdCard } from '../controllers/adminProfiles.controller.js';

// Personal details and ID card of admin accounts (2026-12-09). Who may do what
// is decided in the controller: an account reads its own, a super admin reads
// and writes anyone's. Auth runs before multer, so an unauthenticated upload
// is refused before its body is parsed.
const router = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: ID_CARD_MAX_BYTES } });

router.get('/profiles/:id', requireAdmin, getAdminProfile);
router.put('/profiles/:id', requireAdmin, saveAdminProfile);
router.post('/profiles/:id/id-card', requireAdmin, upload.single('file'), uploadAdminIdCard);
router.delete('/profiles/:id/id-card', requireAdmin, deleteAdminIdCard);

export default router;
