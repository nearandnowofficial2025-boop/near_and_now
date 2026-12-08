import { Router } from 'express';
import multer from 'multer';
import { requireAdmin, requirePermission, requireAnyPermission } from '../middleware/adminAuth.middleware.js';
import { MAX_DOC_SIZE_BYTES } from '../utils/verificationDocuments.js';
import {
  getStoreVerificationDocuments,
  reviewStoreVerificationDocument,
  getStoreBillingInfo,
  getStoreImages,
  reviewStoreImage,
  notifyStoreApproved,
  listProfileChangeRequests,
  reviewProfileChangeRequest,
  adminSaveStoreVerificationDocument,
  adminSaveStoreBillingInfo,
  adminAddStoreImage,
  adminDeleteStoreImage,
  getStoreStatus,
  setStoreApproval,
} from '../controllers/adminStores.controller.js';

const router = Router();
// Auth runs before multer on the upload routes, so an unauthenticated upload is refused before its body is parsed.
const docUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_DOC_SIZE_BYTES } });

router.get('/stores/:id/verification-documents', requireAdmin, requirePermission('store_verification.view'), getStoreVerificationDocuments);
router.get('/stores/:id/billing-info', requireAdmin, requirePermission('store_verification.view'), getStoreBillingInfo);
router.patch('/stores/:id/verification-documents/:docType', requireAdmin, requirePermission('store_verification.edit'), reviewStoreVerificationDocument);
// KeepCheck app: an admin adds or replaces a store's documents and payout details on its behalf.
router.post('/stores/:id/verification-documents/:docType', requireAdmin, requirePermission('store_verification.edit'), docUpload.single('file'), adminSaveStoreVerificationDocument);
router.post('/stores/:id/billing-info', requireAdmin, requireAnyPermission('profile_change_requests.edit', 'store_billing.edit'), docUpload.single('file'), adminSaveStoreBillingInfo);
router.get('/stores/:id/images', requireAdmin, requirePermission('store_verification.view'), getStoreImages);
router.post('/stores/:id/images', requireAdmin, requirePermission('store_verification.edit'), docUpload.single('file'), adminAddStoreImage);
router.delete('/stores/:id/images/:imageId', requireAdmin, requirePermission('store_verification.edit'), adminDeleteStoreImage);
router.patch('/stores/:id/images/:imageId', requireAdmin, requirePermission('store_verification.edit'), reviewStoreImage);
router.post('/stores/:id/notify-approved', requireAdmin, requirePermission('store_verification.edit'), notifyStoreApproved);
// KeepCheck app, for roles that cannot read or write `stores` through the database API (field partners).
router.get('/stores/:id/status', requireAdmin, requirePermission('store_verification.view'), getStoreStatus);
router.post('/stores/:id/approval', requireAdmin, requirePermission('store_verification.edit'), setStoreApproval);
router.get('/stores/profile-change-requests', requireAdmin, requirePermission('profile_change_requests.view'), listProfileChangeRequests);
router.post('/stores/profile-change-requests/:id/review', requireAdmin, requirePermission('profile_change_requests.edit'), reviewProfileChangeRequest);

export default router;
