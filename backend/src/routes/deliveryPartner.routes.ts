import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { sharedRateLimitStore } from '../utils/rateLimitStore.js';
import multer from 'multer';
import { DeliveryPartnerController, requireRider } from '../controllers/deliveryPartner.controller.js';
import { MAX_DOC_SIZE_BYTES } from '../utils/deliveryPartnerVerificationDocuments.js';
import { riderSupportContacts } from '../utils/supportContacts.js';

const router = Router();
const ctrl = new DeliveryPartnerController();
const docUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_DOC_SIZE_BYTES } });

// Both codes are 4 digits (10,000 possibilities) and gate proof of physical
// handoff, so a rider (already authorized for the order) must not be able to
// script-guess them. Keyed per order/allocation, not per rider globally, so
// exhausting attempts on one order doesn't lock a rider out of others.
const verifyDeliveryOtpLimiter = rateLimit({
  // Shared across Vercel instances (utils/rateLimitStore.ts).
  store: sharedRateLimitStore('rider-delivery-otp'),
  windowMs: 3 * 60 * 1000,
  max: 3,
  skipSuccessfulRequests: true, // only wrong-code (4xx) attempts count — a correct guess or status poll doesn't burn the budget
  keyGenerator: (req) => `${req.riderId}:${req.params.orderId}`,
  message: { error: 'Too many incorrect attempts. Please wait 3 minutes before trying again.' },
  standardHeaders: true,
  legacyHeaders: false
});

const verifyPickupCodeLimiter = rateLimit({
  // Shared across Vercel instances (utils/rateLimitStore.ts).
  store: sharedRateLimitStore('rider-pickup-code'),
  windowMs: 3 * 60 * 1000,
  max: 3,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => `${req.riderId}:${req.params.orderId}:${req.params.allocationId}`,
  message: { error: 'Too many incorrect attempts. Please wait 3 minutes before trying again.' },
  standardHeaders: true,
  legacyHeaders: false
});

// Public self-service registration (must be registered before requireRider below)
router.post('/signup/complete', ctrl.signupComplete.bind(ctrl));

// All routes below require a valid rider session token
router.use(requireRider);

// Support numbers for the rider app's help screens (B12): from RIDER_SUPPORT_CONTACTS; empty = the app's built-in list.
router.get('/support-contacts', (_req, res) => res.json({ success: true, contacts: riderSupportContacts() }));

// Profile & status
router.get('/profile',                                            ctrl.getProfile.bind(ctrl));
router.get('/profile-change-request',                             ctrl.getProfileChangeRequest.bind(ctrl));
router.post('/profile-change-request',                            ctrl.requestProfileChange.bind(ctrl));
router.patch('/profile-image',                                    ctrl.updateProfileImage.bind(ctrl));
router.patch('/vehicle-type',                                     ctrl.updateVehicleType.bind(ctrl));
router.patch('/photo-urls',                                       ctrl.updatePhotoUrls.bind(ctrl));
router.post('/profile-photo/upload-url',                          ctrl.createProfilePhotoUploadUrl.bind(ctrl));
router.get('/billing-info',                                       ctrl.getBillingInfo.bind(ctrl));
router.patch('/billing-info',                                     ctrl.saveBillingInfo.bind(ctrl));
router.get('/verification-documents',                             ctrl.getVerificationDocuments.bind(ctrl));
router.post('/verification-documents/:docType', docUpload.single('file'), ctrl.saveVerificationDocument.bind(ctrl));
router.delete('/verification-documents/:docType',                 ctrl.deleteVerificationDocument.bind(ctrl));
router.patch('/status',                                           ctrl.updateStatus.bind(ctrl));
router.post('/location',                                          ctrl.updateLocation.bind(ctrl));
router.patch('/push-token',                                       ctrl.updatePushToken.bind(ctrl));
router.get('/notifications',                                      ctrl.getNotifications.bind(ctrl));
router.put('/notifications/read-all',                             ctrl.markAllNotificationsRead.bind(ctrl));
router.put('/notifications/:notificationId/read',                 ctrl.markNotificationRead.bind(ctrl));
router.get('/notifications/preferences',                          ctrl.getRiderNotificationPreferences.bind(ctrl));
router.post('/notifications/preferences',                         ctrl.updateRiderNotificationPreferences.bind(ctrl));

// Offer broadcast (new order requests)
router.get('/available-orders',                                   ctrl.getAvailableOrders.bind(ctrl));
router.post('/offers/:offerId/accept',                            ctrl.acceptOffer.bind(ctrl));

// Earnings tab totals (one call instead of paging the whole history)
router.get('/earnings/summary',                                   ctrl.getEarningsSummary.bind(ctrl));

// Active order management
router.get('/orders',                                             ctrl.getOrders.bind(ctrl));
router.get('/orders/:orderId',                                    ctrl.getOrderById.bind(ctrl));
router.get('/orders/:orderId/pickup-sequence',                    ctrl.getPickupSequence.bind(ctrl));
router.post('/orders/:orderId/stores/:allocationId/verify-code', verifyPickupCodeLimiter, ctrl.verifyPickupCode.bind(ctrl));
router.post('/orders/:orderId/verify-delivery-otp',               verifyDeliveryOtpLimiter, ctrl.verifyDeliveryOTP.bind(ctrl));
router.post('/orders/:orderId/accept',                            ctrl.acceptOrder.bind(ctrl));
router.post('/orders/:orderId/reject',                            ctrl.rejectOrder.bind(ctrl));
router.post('/orders/:orderId/picked-up',                         ctrl.markPickedUp.bind(ctrl));
router.post('/orders/:orderId/delivered',                         ctrl.markDelivered.bind(ctrl));
// Doorstep payment for cash-on-delivery (off unless COD_COLLECTION_ENABLED=true)
router.get('/orders/:orderId/cod',                                ctrl.getCodCollectionStatus.bind(ctrl));
router.post('/orders/:orderId/cod/qr',                            ctrl.createCodQr.bind(ctrl));
router.post('/orders/:orderId/cod/cash',                          ctrl.recordCodCashCollected.bind(ctrl));

export default router;
