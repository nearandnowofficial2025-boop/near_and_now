import { Request, Response } from 'express';
import { supabaseAdmin } from '../config/database.js';
import { notificationService } from '../services/notification.service.js';
import {
  ALLOWED_DOC_MIME_TYPES,
  DOC_LABELS,
  DOC_TYPES,
  MAX_DOC_SIZE_BYTES,
  SIGNED_URL_TTL_SECONDS,
  VERIFICATION_DOCS_BUCKET,
  docNumberErrorMessage,
  formatFileSize,
  isDocType,
  validateDocNumber,
} from '../utils/verificationDocuments.js';
import { fileMatchesDeclaredExt } from '../utils/fileSignature.js';
import {
  ACCOUNT_HOLDER_PATTERN,
  IFSC_PATTERN,
  UPI_ID_PATTERN,
  MAX_STORE_IMAGES,
  STORE_IMAGES_BUCKET,
  suspendStoreIfApprovedAndGetName,
  syncStoreCoverImage,
} from './storeOwner.controller.js';
import { sendError } from '../utils/httpError.js';
import { selectStoreBillingRow } from '../utils/storeBilling.js';
import { gstinHint, isValidGstin } from '../utils/gstin.js';
import { runInBackground } from '../utils/background.js';

/**
 * List a store's verification documents for admin review, each with a
 * freshly signed URL (the bucket is private; nothing permanent is stored).
 */
export async function getStoreVerificationDocuments(req: Request, res: Response) {
  try {
    const { id: storeId } = req.params;

    const { data: rows, error } = await supabaseAdmin
      .from('store_verification_documents')
      .select('*')
      .eq('store_id', storeId);

    if (error) {
      console.error('❌ getStoreVerificationDocuments error:', error);
      return sendError(res, 'adminStores.getStoreVerificationDocuments', 'Could not load the store verification documents', error, undefined, { success: false });
    }

    const byType = new Map((rows ?? []).map((r) => [r.doc_type, r]));

    const documents = await Promise.all(
      DOC_TYPES.map(async (docType) => {
        const row = byType.get(docType);
        let url: string | null = null;
        if (row?.storage_path) {
          const { data: signed } = await supabaseAdmin.storage
            .from(VERIFICATION_DOCS_BUCKET)
            .createSignedUrl(row.storage_path, SIGNED_URL_TTL_SECONDS);
          url = signed?.signedUrl ?? null;
        }
        return {
          doc_type: docType,
          number: row?.number ?? null,
          url,
          status: row?.status ?? null,
          rejection_reason: row?.rejection_reason ?? null,
          uploaded_at: row?.uploaded_at ?? null,
          reviewed_at: row?.reviewed_at ?? null,
          reviewed_by: row?.reviewed_by ?? null,
          approved_at: row?.approved_at ?? null,
          approved_by: row?.approved_by ?? null,
          file_size: row?.file_size ?? null,
        };
      })
    );

    res.json({ success: true, documents });
  } catch (error) {
    return sendError(res, 'adminStores.getStoreVerificationDocuments', 'Could not load the verification documents', error, undefined, { success: false });
  }
}

/**
 * Read-only view of a store's Billing Info (owner name/photo, bank details,
 * passbook/cheque photo) for admin review. Mirrors the shopkeeper app's own
 * GET /store-owner/stores/:id/billing-info (storeOwner.controller.ts) — same
 * columns, same signed-URL pattern, just without the ownership check (admin
 * can view any store's billing info, not just their own).
 */
export async function getStoreBillingInfo(req: Request, res: Response) {
  try {
    const { id: storeId } = req.params;

    const { data: store, error } = await selectStoreBillingRow(
      storeId,
      'owner_id, owner_image_url, bank_account_number, bank_ifsc_code, bank_branch_name, bank_passbook_storage_path'
    );

    if (error) {
      console.error('❌ getStoreBillingInfo error:', error);
      return sendError(res, 'adminStores.getStoreBillingInfo', 'Could not load the store billing info', error, undefined, { success: false });
    }
    if (!store) {
      return res.status(404).json({ success: false, error: 'Store not found' });
    }

    const { data: owner } = await supabaseAdmin
      .from('app_users')
      .select('name')
      .eq('id', store.owner_id)
      .maybeSingle();

    let passbookUrl: string | null = null;
    if (store.bank_passbook_storage_path) {
      const { data: signed } = await supabaseAdmin.storage
        .from(VERIFICATION_DOCS_BUCKET)
        .createSignedUrl(store.bank_passbook_storage_path, SIGNED_URL_TTL_SECONDS);
      passbookUrl = signed?.signedUrl ?? null;
    }

    // Submitted bank fields don't land on `stores` until an admin approves
    // the pending store_profile_change_requests row (see saveBillingInfo) —
    // until then this endpoint read only the committed columns, so a
    // shopkeeper's first-ever (or most recent) bank-detail submission was
    // completely invisible on this exact review screen. Same gap, same fix,
    // as the rider side (adminDeliveryDocuments.controller.ts) — found
    // 2026-08-11, reported directly by the user.
    const { data: pendingRequest } = await supabaseAdmin
      .from('store_profile_change_requests')
      .select('changes')
      .eq('store_id', storeId)
      .eq('status', 'pending')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    const pendingChanges = (pendingRequest?.changes as Record<string, { new: string }> | undefined) ?? {};
    const pendingPassbookPath = pendingChanges.bank_passbook_storage_path?.new ?? null;
    let pendingPassbookUrl: string | null = null;
    if (pendingPassbookPath) {
      const { data: signedPending } = await supabaseAdmin.storage
        .from(VERIFICATION_DOCS_BUCKET)
        .createSignedUrl(pendingPassbookPath, SIGNED_URL_TTL_SECONDS);
      pendingPassbookUrl = signedPending?.signedUrl ?? null;
    }

    res.json({
      success: true,
      billingInfo: {
        ownerName: owner?.name ?? null,
        ownerImageUrl: store.owner_image_url ?? null,
        bankAccountNumber: store.bank_account_number ?? null,
        bankIfscCode: store.bank_ifsc_code ?? null,
        bankBranchName: store.bank_branch_name ?? null,
        bankAccountHolderName: store.bank_account_holder_name ?? null,
        payoutUpiId: store.payout_upi_id ?? null,
        passbookUrl,
        pendingBankAccountNumber: pendingChanges.bank_account_number?.new ?? null,
        pendingBankIfscCode: pendingChanges.bank_ifsc_code?.new ?? null,
        pendingBankBranchName: pendingChanges.bank_branch_name?.new ?? null,
        pendingBankAccountHolderName: pendingChanges.bank_account_holder_name?.new ?? null,
        pendingPayoutUpiId: pendingChanges.payout_upi_id?.new ?? null,
        pendingPassbookUrl,
      },
    });
  } catch (error) {
    return sendError(res, 'adminStores.getStoreBillingInfo', 'Could not load the billing info', error, undefined, { success: false });
  }
}

/**
 * Approve or reject one of a store's verification documents. Rejecting
 * requires a reason so the shopkeeper app can tell them what to fix.
 * Never touches stores.is_approved — that stays a separate, manual action.
 */
export async function reviewStoreVerificationDocument(req: Request, res: Response) {
  try {
    const { id: storeId, docType } = req.params;
    if (!isDocType(docType)) {
      return res.status(400).json({ success: false, error: 'Invalid document type' });
    }

    const { status, rejection_reason } = req.body as { status?: string; rejection_reason?: string };
    if (status !== 'approved' && status !== 'rejected') {
      return res.status(400).json({ success: false, error: 'status must be "approved" or "rejected"' });
    }
    const reason = typeof rejection_reason === 'string' ? rejection_reason.trim() : '';
    if (status === 'rejected' && !reason) {
      return res.status(400).json({ success: false, error: 'rejection_reason is required when rejecting a document' });
    }

    const { data: existing } = await supabaseAdmin
      .from('store_verification_documents')
      .select('id, number')
      .eq('store_id', storeId)
      .eq('doc_type', docType)
      .maybeSingle();

    if (!existing) {
      return res.status(404).json({ success: false, error: 'No document uploaded for this type yet' });
    }

    // A GST certificate can't be approved with a GSTIN that fails the check
    // character — 3 of the 5 GST numbers admins had approved (2026-10-02) were
    // mistyped. Rejecting stays allowed (that's how the shopkeeper is asked
    // to fix it).
    if (status === 'approved' && docType === 'gst' && !isValidGstin(String((existing as { number?: string | null }).number ?? ''))) {
      return res.status(400).json({
        success: false,
        error: `The GSTIN on this certificate fails the GSTIN check (${gstinHint(String((existing as { number?: string | null }).number ?? '')) ?? 'invalid'}). Reject it and ask the shopkeeper to re-enter the number.`,
      });
    }

    const now = new Date().toISOString();
    const update: Record<string, unknown> = {
      status,
      rejection_reason: status === 'rejected' ? reason : null,
      reviewed_by: req.adminId,
      reviewed_at: now,
      updated_at: now,
    };
    // Unlike reviewed_at/reviewed_by (updated on every review action),
    // approved_at/approved_by only move forward on an actual approval —
    // left untouched on a reject, so a prior approval's record survives it.
    if (status === 'approved') {
      update.approved_at = now;
      update.approved_by = req.adminId;
    }

    const { data, error } = await supabaseAdmin
      .from('store_verification_documents')
      .update(update)
      .eq('store_id', storeId)
      .eq('doc_type', docType)
      .select()
      .single();

    if (error) {
      console.error('❌ reviewStoreVerificationDocument error:', error);
      return sendError(res, 'adminStores.reviewStoreVerificationDocument', 'Could not review the store verification document', error, undefined, { success: false });
    }

    // Rejecting a document on an already-approved store previously had no
    // effect on that store's live approval status at all — is_approved
    // stayed true, the store kept receiving orders, and StoresPage.tsx's
    // badge still showed "Approved" while the document card showed
    // "Rejected". The shopkeeper's *own* re-upload/delete path already
    // calls this same suspend check (suspendStoreIfApprovedAndGetName) —
    // an admin actively rejecting a document for fraud/expiry reasons is at
    // least as strong a signal and deserves the same treatment. Approving a
    // document is untouched — that never suspends anything, matching the
    // existing behavior.
    let storeName: string | undefined;
    let storeSuspended = false;
    if (status === 'rejected') {
      const result = await suspendStoreIfApprovedAndGetName(storeId, docType);
      storeName = result.name;
      storeSuspended = result.suspended;
    } else {
      const { data: store } = await supabaseAdmin.from('stores').select('name').eq('id', storeId).maybeSingle();
      storeName = store?.name;
    }

    runInBackground('notifyAdminsOfReviewAction', () =>
      notificationService.notifyAdminsOfReviewAction({
        actorAdminId: req.adminId!,
        category: 'store_verification_doc',
        action: status,
        entityLabel: storeSuspended
          ? `${docType} — ${storeName ?? 'Unknown store'} (store approval revoked)`
          : `${docType} — ${storeName ?? 'Unknown store'}`,
        rejectionReason: status === 'rejected' ? reason : null,
      })
    );

    res.json({ success: true, document: data, storeSuspended });
  } catch (error) {
    return sendError(res, 'adminStores.reviewStoreVerificationDocument', 'Could not review document', error, undefined, { success: false });
  }
}

/**
 * List a store's storefront gallery photos for admin review. Unlike
 * verification documents (a private bucket needing signed URLs), store-images
 * is a public bucket, so the stored url is already directly usable.
 */
export async function getStoreImages(req: Request, res: Response) {
  try {
    const { id: storeId } = req.params;

    const { data: rows, error } = await supabaseAdmin
      .from('store_images')
      .select('*')
      .eq('store_id', storeId)
      .order('sort_order', { ascending: true });

    if (error) {
      console.error('❌ getStoreImages error:', error);
      return sendError(res, 'adminStores.getStoreImages', 'Could not load the store images', error, undefined, { success: false });
    }

    res.json({ success: true, images: rows ?? [] });
  } catch (error) {
    return sendError(res, 'adminStores.getStoreImages', 'Could not load store images', error, undefined, { success: false });
  }
}

/**
 * Approve or reject one of a store's storefront gallery photos. This is an
 * admin-oversight gate, not a customer-visibility gate — store_images has no
 * customer-facing reader today (confirmed by repo-wide grep) — and deliberately
 * never touches stores.is_approved or suspends the store, unlike verification
 * documents; image changes are lower-stakes by design.
 */
export async function reviewStoreImage(req: Request, res: Response) {
  try {
    const { id: storeId, imageId } = req.params;

    const { status, rejection_reason } = req.body as { status?: string; rejection_reason?: string };
    if (status !== 'approved' && status !== 'rejected') {
      return res.status(400).json({ success: false, error: 'status must be "approved" or "rejected"' });
    }
    const reason = typeof rejection_reason === 'string' ? rejection_reason.trim() : '';
    if (status === 'rejected' && !reason) {
      return res.status(400).json({ success: false, error: 'rejection_reason is required when rejecting an image' });
    }

    const { data: existing } = await supabaseAdmin
      .from('store_images')
      .select('id')
      .eq('id', imageId)
      .eq('store_id', storeId)
      .maybeSingle();

    if (!existing) {
      return res.status(404).json({ success: false, error: 'Image not found for this store' });
    }

    const now = new Date().toISOString();
    const { data, error } = await supabaseAdmin
      .from('store_images')
      .update({
        status,
        rejection_reason: status === 'rejected' ? reason : null,
        reviewed_by: req.adminId,
        reviewed_at: now,
      })
      .eq('id', imageId)
      .select()
      .single();

    if (error) {
      console.error('❌ reviewStoreImage error:', error);
      return sendError(res, 'adminStores.reviewStoreImage', 'Could not review the store image', error, undefined, { success: false });
    }

    const { data: store } = await supabaseAdmin.from('stores').select('name').eq('id', storeId).maybeSingle();
    runInBackground('notifyAdminsOfReviewAction', () =>
      notificationService.notifyAdminsOfReviewAction({
        actorAdminId: req.adminId!,
        category: 'store_image',
        action: status,
        entityLabel: `Storefront photo — ${store?.name ?? 'Unknown store'}`,
        rejectionReason: status === 'rejected' ? reason : null,
      })
    );

    res.json({ success: true, image: data });
  } catch (error) {
    return sendError(res, 'adminStores.reviewStoreImage', 'Could not review image', error, undefined, { success: false });
  }
}

/**
 * List store profile-change requests for admin review. Defaults to pending
 * only (the review queue); pass ?status=approved|rejected|all for history.
 */
export async function listProfileChangeRequests(req: Request, res: Response) {
  try {
    const status = typeof req.query.status === 'string' ? req.query.status : 'pending';

    let query = supabaseAdmin
      .from('store_profile_change_requests')
      .select('*, stores(name)')
      .order('created_at', { ascending: false });

    if (status !== 'all') {
      query = query.eq('status', status);
    }

    const { data, error } = await query;

    if (error) {
      console.error('❌ listProfileChangeRequests error:', error);
      return sendError(res, 'adminStores.listProfileChangeRequests', 'Could not load the profile change requests', error, undefined, { success: false });
    }

    // reviewed_by has no FK to admins (added later, nullable, no
    // relationship for PostgREST to auto-embed) — resolve it with a
    // second lookup instead, same shape as store_name above.
    const reviewerIds = [...new Set((data ?? []).map((r: any) => r.reviewed_by).filter(Boolean))];
    const reviewerById = new Map<string, { full_name: string; role: string }>();
    if (reviewerIds.length) {
      const { data: reviewers } = await supabaseAdmin.from('admins').select('id, full_name, role').in('id', reviewerIds);
      (reviewers ?? []).forEach((a: any) => reviewerById.set(a.id, { full_name: a.full_name, role: a.role }));
    }

    // A bank_passbook_storage_path change carries only a private-bucket path
    // (meaningless to render, and the only viewer was GET /stores/:id/billing-info,
    // which signs the store's *latest* pending request — not necessarily this
    // row). Sign the requested (and current) photo here, per row, in one bulk
    // storage call, so the review page can show the payout document it is
    // approving. Same short TTL as every other signed document URL.
    const passbookPaths = new Set<string>();
    for (const row of data ?? []) {
      const diff = (row as any).changes?.bank_passbook_storage_path as { old?: string | null; new?: string | null } | undefined;
      if (diff?.new) passbookPaths.add(diff.new);
      if (diff?.old) passbookPaths.add(diff.old);
    }
    const signedUrlByPath = await signStoragePaths([...passbookPaths]);

    const requests = (data ?? []).map((row: any) => {
      const diff = row.changes?.bank_passbook_storage_path as { old?: string | null; new?: string | null } | undefined;
      return {
        ...row,
        store_name: row.stores?.name ?? null,
        stores: undefined,
        reviewed_by_name: row.reviewed_by ? reviewerById.get(row.reviewed_by)?.full_name ?? null : null,
        reviewed_by_role: row.reviewed_by ? reviewerById.get(row.reviewed_by)?.role ?? null : null,
        pending_passbook_url: diff?.new ? signedUrlByPath.get(diff.new) ?? null : null,
        current_passbook_url: diff?.old ? signedUrlByPath.get(diff.old) ?? null : null,
      };
    });

    res.json({ success: true, requests });
  } catch (error) {
    return sendError(res, 'adminStores.listProfileChangeRequests', 'Could not load the change requests', error, undefined, { success: false });
  }
}

/**
 * Signed URLs for several private-bucket paths in one storage round trip.
 * Best-effort: a path that fails to sign is simply absent from the map (the
 * caller renders "photo unavailable"), never a thrown error that would take
 * the whole list down with it.
 */
async function signStoragePaths(paths: string[]): Promise<Map<string, string>> {
  const byPath = new Map<string, string>();
  if (!paths.length) return byPath;
  try {
    const { data, error } = await supabaseAdmin.storage
      .from(VERIFICATION_DOCS_BUCKET)
      .createSignedUrls(paths, SIGNED_URL_TTL_SECONDS);
    if (error) {
      console.error('createSignedUrls failed:', error);
      return byPath;
    }
    for (const entry of data ?? []) {
      if (entry.path && entry.signedUrl && !entry.error) byPath.set(entry.path, entry.signedUrl);
    }
  } catch (err) {
    console.error('createSignedUrls threw:', err);
  }
  return byPath;
}

/**
 * Approve or reject a pending store profile-change request. Approving
 * applies the requested "new" values to `stores`; rejecting requires a
 * reason so the shopkeeper app can tell them what to fix, mirroring
 * reviewStoreVerificationDocument's same requirement above.
 */
export async function reviewProfileChangeRequest(req: Request, res: Response) {
  try {
    const { id } = req.params;
    const { status, rejection_reason } = req.body as { status?: string; rejection_reason?: string };

    if (status !== 'approved' && status !== 'rejected') {
      return res.status(400).json({ success: false, error: 'status must be "approved" or "rejected"' });
    }
    const reason = typeof rejection_reason === 'string' ? rejection_reason.trim() : '';
    if (status === 'rejected' && !reason) {
      return res.status(400).json({ success: false, error: 'rejection_reason is required when rejecting a request' });
    }

    // Row-locked SQL function (migration 20260901000000) — re-checks status
    // under the lock and applies the stores patch + marks the request
    // reviewed in one transaction, so two concurrent reviews of the same
    // request can't both apply, and a mid-way failure can't leave the store
    // already changed while the request row still shows 'pending'.
    // Function returns a single (non-SETOF) row type, so `data` is already
    // the row object directly (or null) — no `.single()` needed/wanted here.
    const { data: updated, error: rpcErr } = await supabaseAdmin
      .rpc('review_store_profile_change_request', {
        p_request_id: id,
        p_status: status,
        p_rejection_reason: status === 'rejected' ? reason : null,
        p_reviewed_by: req.adminId,
      });

    if (rpcErr) {
      // The function raises 'ALREADY_REVIEWED:<status>' when it lost the
      // race for the row lock (or was called again after resolution) —
      // distinguish that from a real DB error instead of a flat 500.
      const already = rpcErr.message?.match(/ALREADY_REVIEWED:(\w+)/);
      if (already) {
        return res.status(409).json({ success: false, error: `This request was already ${already[1]}.` });
      }
      console.error('❌ reviewProfileChangeRequest error:', rpcErr);
      return sendError(res, 'adminStores.reviewProfileChangeRequest', 'Could not review the profile change request', rpcErr, undefined, { success: false });
    }
    if (!updated) {
      return res.status(404).json({ success: false, error: 'Change request not found' });
    }

    runInBackground('notifyProfileChangeReviewed', () =>
      notificationService.notifyProfileChangeReviewed(updated.store_id, status === 'approved', status === 'rejected' ? reason : null)
    );

    const [{ data: store }, { data: reviewer }] = await Promise.all([
      supabaseAdmin.from('stores').select('name').eq('id', updated.store_id).maybeSingle(),
      supabaseAdmin.from('admins').select('full_name, role').eq('id', req.adminId).maybeSingle(),
    ]);
    runInBackground('notifyAdminsOfReviewAction', () =>
      notificationService.notifyAdminsOfReviewAction({
        actorAdminId: req.adminId!,
        category: 'store_profile_change',
        action: status,
        entityLabel: store?.name ?? 'Unknown store',
        rejectionReason: status === 'rejected' ? reason : null,
      })
    );

    // Shaped like a list row (store_name + reviewer name/role) so the client
    // can use the returned row verbatim instead of patching it from the session.
    res.json({
      success: true,
      request: {
        ...updated,
        store_name: store?.name ?? null,
        reviewed_by_name: reviewer?.full_name ?? null,
        reviewed_by_role: reviewer?.role ?? null,
      },
    });
  } catch (error) {
    return sendError(res, 'adminStores.reviewProfileChangeRequest', 'Could not review change request', error, undefined, { success: false });
  }
}

/**
 * Admin approval itself is a direct Supabase write from the admin panel, not
 * a backend endpoint — this is called separately, right after that write
 * succeeds, purely to send the "you're approved" push/notification. Re-reads
 * is_approved rather than trusting the caller, so this can't be used to fire
 * a false "approved" notification for a store that isn't actually approved.
 */
export async function notifyStoreApproved(req: Request, res: Response) {
  try {
    const { id: storeId } = req.params;

    const { data: store, error } = await supabaseAdmin
      .from('stores')
      .select('is_approved')
      .eq('id', storeId)
      .maybeSingle();

    if (error) {
      console.error('❌ notifyStoreApproved lookup error:', error);
      return sendError(res, 'adminStores.notifyStoreApproved', 'Could not complete store approved', error, undefined, { success: false });
    }
    if (!store) {
      return res.status(404).json({ success: false, error: 'Store not found' });
    }
    if (!store.is_approved) {
      return res.status(409).json({ success: false, error: 'Store is not currently approved' });
    }

    await notificationService.notifyStoreApproved(storeId);
    res.json({ success: true });
  } catch (error) {
    return sendError(res, 'adminStores.notifyStoreApproved', 'Could not send the approval notification', error, undefined, { success: false });
  }
}

/** The documents a store must have approved before it can be approved: store_required_docs_approved() in the database. */
const APPROVAL_REQUIRED_DOCS = ['aadhaar_front', 'aadhaar_back', 'pan_front', 'pan_back'];

/**
 * GET /api/admin/stores/:id/status
 * Name, approval and online state of one store. The admin panel and KeepCheck
 * read this straight from the database for most roles; a field partner has no
 * database access to `stores`, so KeepCheck reads it here for them.
 */
export async function getStoreStatus(req: Request, res: Response) {
  const where = 'adminStores.getStoreStatus';
  try {
    const { data: store, error } = await supabaseAdmin
      .from('stores')
      .select('id, name, is_approved, is_active, approved_at')
      .eq('id', req.params.id)
      .is('deleted_at', null)
      .maybeSingle();
    if (error) return sendError(res, where, 'Could not load the store', error, undefined, { success: false });
    if (!store) return res.status(404).json({ success: false, error: 'That store no longer exists.' });
    res.json({ success: true, store });
  } catch (error) {
    return sendError(res, where, 'Could not load the store', error, undefined, { success: false });
  }
}

/**
 * POST /api/admin/stores/:id/approval  { approved: boolean }
 * Approve a store, or take its approval back. The same rule the database
 * applies to the admin panel's own write: a store can be approved only once
 * Aadhaar and PAN, both sides, are approved. A field partner approves stores
 * as the last step of onboarding but cannot take an approval back: that
 * takes a working store off the platform and stays with admins.
 */
export async function setStoreApproval(req: Request, res: Response) {
  const where = 'adminStores.setStoreApproval';
  try {
    const storeId = req.params.id;
    const approved = (req.body ?? {}).approved;
    if (typeof approved !== 'boolean') {
      return res.status(400).json({ success: false, error: 'approved must be true or false.' });
    }
    if (!approved && req.adminRole === 'field_partner') {
      return res.status(403).json({ success: false, error: 'Only an admin can take a store\'s approval back.' });
    }

    const { data: store, error: readError } = await supabaseAdmin
      .from('stores')
      .select('id, name, is_approved')
      .eq('id', storeId)
      .is('deleted_at', null)
      .maybeSingle();
    if (readError) return sendError(res, where, 'Could not load the store', readError, undefined, { success: false });
    if (!store) return res.status(404).json({ success: false, error: 'That store no longer exists.' });

    const wasApproved = (store as { is_approved: boolean }).is_approved === true;
    if (wasApproved === approved) {
      return res.json({ success: true, is_approved: approved, changed: false });
    }

    if (approved) {
      const { data: docs, error: docsError } = await supabaseAdmin
        .from('store_verification_documents')
        .select('doc_type, status')
        .eq('store_id', storeId)
        .in('doc_type', APPROVAL_REQUIRED_DOCS);
      if (docsError) return sendError(res, where, 'Could not check the store documents', docsError, undefined, { success: false });
      const ok = new Set(((docs ?? []) as { doc_type: string; status: string }[]).filter((d) => d.status === 'approved').map((d) => d.doc_type));
      const missing = APPROVAL_REQUIRED_DOCS.filter((d) => !ok.has(d));
      if (missing.length > 0) {
        return res.status(409).json({
          success: false,
          error: 'Approve the Aadhaar and PAN, both sides, before approving the store.',
          missing,
        });
      }
    }

    const patch = approved
      ? { is_approved: true, approved_at: new Date().toISOString(), approved_by: req.adminId }
      : { is_approved: false, approved_at: null, approved_by: null };
    const { data: updated, error: writeError } = await supabaseAdmin
      .from('stores')
      .update(patch)
      .eq('id', storeId)
      .is('deleted_at', null)
      .select('id');
    if (writeError) return sendError(res, where, 'Could not save the approval', writeError, undefined, { success: false });
    if (!updated || updated.length === 0) return res.status(404).json({ success: false, error: 'That store no longer exists.' });

    await logAdminActivity(req, approved ? 'STORE_APPROVED' : 'STORE_APPROVAL_REVOKED', storeId, { by_role: req.adminRole ?? null });
    // Every admin's bell, as when the panel approves (B30): a store going live,
    // possibly on a field partner's word alone, must not be seen only in the audit log.
    const actorAdminId = req.adminId;
    if (actorAdminId) {
      runInBackground('adminStores.setStoreApproval.notifyAdmins', () =>
        notificationService.notifyAdminsOfReviewAction({
          actorAdminId,
          category: 'store',
          action: approved ? 'approved' : 'revoked',
          entityLabel: String((store as { name?: string | null }).name ?? storeId),
        })
      );
    }
    if (approved) {
      // Tells the shopkeeper's phone. The approval is already saved, so a failure here is not the caller's problem.
      runInBackground('adminStores.setStoreApproval.notify', () => notificationService.notifyStoreApproved(storeId));
    }
    res.json({ success: true, is_approved: approved, changed: true });
  } catch (error) {
    return sendError(res, where, 'Could not save the approval', error, undefined, { success: false });
  }
}

type UploadedFile = { buffer: Buffer; mimetype: string; size: number };

/** Validates an uploaded document file; returns its extension, or the reason it is refused. */
function checkUploadedDoc(file: UploadedFile): { ext: string } | { error: string } {
  const ext = ALLOWED_DOC_MIME_TYPES[file.mimetype];
  if (!ext) return { error: 'Unsupported file type — use a JPG, PNG or WebP photo, or a PDF' };
  if (!fileMatchesDeclaredExt(file.buffer, ext)) return { error: 'File content does not match its declared type' };
  if (file.size > MAX_DOC_SIZE_BYTES) return { error: `File exceeds ${MAX_DOC_SIZE_BYTES / (1024 * 1024)}MB limit` };
  return { ext };
}

/** Best-effort row in audit_logs (shown on the admin panel's Security log), same shape admin.controller.ts writes. */
async function logAdminActivity(req: Request, action: string, resourceId: string, details: Record<string, unknown>) {
  try {
    const { error } = await supabaseAdmin.from('audit_logs').insert({
      admin_id: req.adminId,
      action,
      resource_type: 'store',
      resource_id: resourceId,
      status: 'success',
      new_values: details,
    });
    if (error) console.error('audit log write failed (non-blocking):', error);
  } catch (err) {
    console.error('audit log write failed (non-blocking):', err);
  }
}

/**
 * An admin adds or replaces one of a store's verification documents on the
 * store's behalf (KeepCheck app: papers collected in person). Same storage
 * path and row as the shopkeeper's own upload (storeOwner.saveVerificationDocument),
 * with two differences:
 *   - it never suspends an approved store: the admin is the reviewer, and is
 *     looking at the paper;
 *   - `approve=true` records the document as approved by this admin in the
 *     same step. Without it the document lands as 'pending' like any upload.
 * Multipart: `file` (optional), `number` (optional), `approve` ("true").
 */
export async function adminSaveStoreVerificationDocument(req: Request, res: Response) {
  const where = 'adminStores.adminSaveStoreVerificationDocument';
  try {
    const { id: storeId, docType } = req.params;
    if (!isDocType(docType)) {
      return res.status(400).json({ success: false, error: 'Invalid document type' });
    }
    const number = typeof req.body?.number === 'string' ? req.body.number.trim().toUpperCase().replace(/\s+/g, docType === 'trade' ? ' ' : '') : '';
    const approve = String(req.body?.approve ?? '') === 'true';
    const file = (req as Request & { file?: UploadedFile }).file;

    if (!number && !file) {
      return res.status(400).json({ success: false, error: 'Provide a document number and/or a file' });
    }
    if (number && !validateDocNumber(docType, number)) {
      return res.status(400).json({ success: false, error: docNumberErrorMessage(docType) });
    }

    const { data: store } = await supabaseAdmin.from('stores').select('name').eq('id', storeId).is('deleted_at', null).maybeSingle();
    if (!store) return res.status(404).json({ success: false, error: 'Store not found' });

    const { data: existing } = await supabaseAdmin
      .from('store_verification_documents')
      .select('number, storage_path, file_size, status, approved_at, approved_by')
      .eq('store_id', storeId)
      .eq('doc_type', docType)
      .maybeSingle();

    let storagePath: string | undefined;
    if (file) {
      const checked = checkUploadedDoc(file);
      if ('error' in checked) return res.status(400).json({ success: false, error: checked.error });
      storagePath = `${storeId}/${docType}.${checked.ext}`;
      const { error: uploadError } = await supabaseAdmin.storage
        .from(VERIFICATION_DOCS_BUCKET)
        .upload(storagePath, file.buffer, { contentType: file.mimetype, upsert: true });
      if (uploadError) {
        return sendError(res, where, 'Could not save the document file', uploadError, undefined, { success: false });
      }
      // A re-upload in another format lands at another path; drop the old object.
      if (existing?.storage_path && existing.storage_path !== storagePath) {
        const { error: removeError } = await supabaseAdmin.storage.from(VERIFICATION_DOCS_BUCKET).remove([existing.storage_path]);
        if (removeError) console.error('adminSaveStoreVerificationDocument old-file cleanup error:', removeError);
      }
    }

    const finalNumber = number || existing?.number || null;
    const finalPath = storagePath || existing?.storage_path || null;
    if (approve && !finalPath) {
      return res.status(400).json({ success: false, error: 'Add the document photo before approving it' });
    }
    if (approve && docType === 'gst' && !isValidGstin(String(finalNumber ?? ''))) {
      return res.status(400).json({ success: false, error: `The GSTIN fails the GSTIN check (${gstinHint(String(finalNumber ?? '')) ?? 'invalid'}).` });
    }

    const now = new Date().toISOString();
    const { data, error } = await supabaseAdmin
      .from('store_verification_documents')
      .upsert(
        {
          store_id: storeId,
          doc_type: docType,
          number: finalNumber,
          storage_path: finalPath,
          file_size: file ? formatFileSize(file.size) : existing?.file_size ?? null,
          status: approve ? 'approved' : 'pending',
          rejection_reason: null,
          reviewed_by: approve ? req.adminId : null,
          reviewed_at: approve ? now : null,
          approved_at: approve ? now : existing?.approved_at ?? null,
          approved_by: approve ? req.adminId : existing?.approved_by ?? null,
          uploaded_at: file ? now : undefined,
          updated_at: now,
        },
        { onConflict: 'store_id,doc_type' }
      )
      .select()
      .single();
    if (error) {
      return sendError(res, where, 'Could not save the verification document', error, undefined, { success: false });
    }

    await logAdminActivity(req, approve ? 'STORE_DOCUMENT_UPLOADED_AND_APPROVED' : 'STORE_DOCUMENT_UPLOADED', storeId, {
      store_name: store.name,
      doc_type: docType,
      label: DOC_LABELS[docType],
      replaced_file: Boolean(file && existing?.storage_path),
      number_changed: Boolean(number && number !== (existing?.number ?? '')),
    });

    let url: string | null = null;
    if (data?.storage_path) {
      const { data: signed } = await supabaseAdmin.storage.from(VERIFICATION_DOCS_BUCKET).createSignedUrl(data.storage_path, SIGNED_URL_TTL_SECONDS);
      url = signed?.signedUrl ?? null;
    }
    res.json({ success: true, document: { ...data, url } });
  } catch (error) {
    return sendError(res, where, 'Could not save the document', error, undefined, { success: false });
  }
}

/**
 * An admin sets a store's payout details directly: bank account, IFSC,
 * branch, holder name, UPI ID and the passbook / cancelled-cheque photo.
 * The shopkeeper's own route (storeOwner.saveBillingInfo) only files a change
 * request for an admin to approve; this is that admin, entering the papers
 * collected in person, so it writes `stores` at once and logs who did it.
 * Only the fields sent are changed. An empty `payout_upi_id` clears it; the
 * bank fields cannot be blanked here (payouts read them).
 * Multipart: bank_account_number, bank_ifsc_code, bank_branch_name,
 * bank_account_holder_name, payout_upi_id, `file` (passbook or cheque).
 */
/** The fields that decide where a store's payouts go (storePayouts.service.ts fingerprints them). */
const PAYOUT_ROUTING_LABEL: Record<string, string> = {
  bank_account_number: 'account number',
  bank_ifsc_code: 'IFSC',
  bank_account_holder_name: 'account holder name',
  payout_upi_id: 'UPI ID',
};
const PAYOUT_ROUTING_FIELDS = new Set(Object.keys(PAYOUT_ROUTING_LABEL));

export async function adminSaveStoreBillingInfo(req: Request, res: Response) {
  const where = 'adminStores.adminSaveStoreBillingInfo';
  try {
    const { id: storeId } = req.params;
    const text = (key: string): string | undefined =>
      typeof req.body?.[key] === 'string' ? (req.body[key] as string).trim() : undefined;

    const accountNumber = text('bank_account_number')?.replace(/\s+/g, '');
    const ifsc = text('bank_ifsc_code')?.toUpperCase().replace(/\s+/g, '');
    const branch = text('bank_branch_name');
    const holder = text('bank_account_holder_name')?.replace(/\s+/g, ' ');
    const upi = text('payout_upi_id')?.toLowerCase().replace(/\s+/g, '');
    const file = (req as Request & { file?: UploadedFile }).file;

    if (accountNumber && !/^[0-9]{6,20}$/.test(accountNumber)) {
      return res.status(400).json({ success: false, error: 'Bank account number must be 6-20 digits' });
    }
    if (ifsc && !IFSC_PATTERN.test(ifsc)) {
      return res.status(400).json({ success: false, error: 'Invalid IFSC code — expected format e.g. SBIN0001234' });
    }
    if (holder && !ACCOUNT_HOLDER_PATTERN.test(holder)) {
      return res.status(400).json({ success: false, error: "Account holder name must be 3-120 letters, spaces or . ' & -" });
    }
    if (upi && !UPI_ID_PATTERN.test(upi)) {
      return res.status(400).json({ success: false, error: 'Invalid UPI ID — expected format e.g. name@okhdfcbank' });
    }

    const { data: store, error: readError } = await selectStoreBillingRow(
      storeId,
      'name, is_approved, bank_account_number, bank_ifsc_code, bank_branch_name, bank_passbook_storage_path'
    );
    if (readError) return sendError(res, where, 'Could not load the store', readError, undefined, { success: false });
    if (!store) return res.status(404).json({ success: false, error: 'Store not found' });

    const patch: Record<string, string | null> = {};
    const changed: string[] = [];
    const set = (column: string, value: string | undefined, clearable = false) => {
      if (value === undefined) return;
      if (!value && !clearable) return;
      const next = value || null;
      if (next !== (store[column] ?? null)) {
        patch[column] = next;
        changed.push(column);
      }
    };
    set('bank_account_number', accountNumber);
    set('bank_ifsc_code', ifsc);
    set('bank_branch_name', branch);
    set('bank_account_holder_name', holder);
    set('payout_upi_id', upi, true);

    if (file) {
      const checked = checkUploadedDoc(file);
      if ('error' in checked) return res.status(400).json({ success: false, error: checked.error });
      // Timestamped, like the shopkeeper's upload: never overwrites the photo on file.
      const storagePath = `${storeId}/passbook_cheque_${Date.now()}.${checked.ext}`;
      const { error: uploadError } = await supabaseAdmin.storage
        .from(VERIFICATION_DOCS_BUCKET)
        .upload(storagePath, file.buffer, { contentType: file.mimetype, upsert: true });
      if (uploadError) return sendError(res, where, 'Could not save the passbook photo', uploadError, undefined, { success: false });
      patch.bank_passbook_storage_path = storagePath;
      changed.push('bank_passbook_storage_path');
    }

    if (changed.length === 0) {
      return res.status(400).json({ success: false, error: 'Nothing to change' });
    }

    const { error: updateError } = await supabaseAdmin
      .from('stores')
      .update({ ...patch, updated_at: new Date().toISOString() })
      .eq('id', storeId);
    if (updateError) {
      return sendError(res, where, 'Could not save the payout details', updateError, undefined, { success: false });
    }

    // Field names only: account numbers stay out of the activity log.
    await logAdminActivity(req, 'STORE_PAYOUT_DETAILS_SET', storeId, { store_name: store.name, fields: changed });

    // Where a live store's money goes just changed, with no review step (B43):
    // every admin's bell says who changed which fields, as for approvals (B30).
    // Onboarding entries (store not approved yet) stay quiet.
    const routing = changed.filter((c) => PAYOUT_ROUTING_FIELDS.has(c));
    const actorAdminId = req.adminId;
    if (store.is_approved === true && routing.length && actorAdminId) {
      runInBackground('adminStores.adminSaveStoreBillingInfo.notifyAdmins', () =>
        notificationService.notifyAdminsOfReviewAction({
          actorAdminId,
          category: 'store_payout_details',
          action: 'changed',
          entityLabel: `${store.name ?? storeId}: ${routing.map((c) => PAYOUT_ROUTING_LABEL[c]).join(', ')}`,
        })
      );
    }

    res.json({ success: true, changed });
  } catch (error) {
    return sendError(res, where, 'Could not save the payout details', error, undefined, { success: false });
  }
}

const STORE_PHOTO_MIME: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

/**
 * An admin adds a storefront photo to a store's gallery (KeepCheck app:
 * photos taken on a visit). Stored exactly like the shopkeeper's own photos:
 * the public `store-images` bucket under the store's folder, one
 * `store_images` row, at most MAX_STORE_IMAGES per store, cover re-synced.
 * It is recorded as approved by this admin, since an admin took it; and
 * unlike the shopkeeper's route it works before the store is approved, which
 * is when onboarding photos are taken.
 * Multipart: `file` (JPG, PNG or WebP).
 */
export async function adminAddStoreImage(req: Request, res: Response) {
  const where = 'adminStores.adminAddStoreImage';
  try {
    const { id: storeId } = req.params;
    const file = (req as Request & { file?: UploadedFile }).file;
    if (!file) return res.status(400).json({ success: false, error: 'Attach a photo' });
    const ext = STORE_PHOTO_MIME[file.mimetype];
    if (!ext) return res.status(400).json({ success: false, error: 'Store photos must be JPG, PNG or WebP' });
    if (!fileMatchesDeclaredExt(file.buffer, ext)) return res.status(400).json({ success: false, error: 'File content does not match its declared type' });

    const { data: store } = await supabaseAdmin.from('stores').select('name').eq('id', storeId).is('deleted_at', null).maybeSingle();
    if (!store) return res.status(404).json({ success: false, error: 'Store not found' });

    const { count } = await supabaseAdmin.from('store_images').select('id', { count: 'exact', head: true }).eq('store_id', storeId);
    if ((count ?? 0) >= MAX_STORE_IMAGES) {
      return res.status(400).json({ success: false, error: `A store can have at most ${MAX_STORE_IMAGES} photos. Remove one before adding another.` });
    }

    const storagePath = `${storeId}/admin-${Date.now()}.${ext}`;
    const { error: uploadError } = await supabaseAdmin.storage
      .from(STORE_IMAGES_BUCKET)
      .upload(storagePath, file.buffer, { contentType: file.mimetype, upsert: false });
    if (uploadError) return sendError(res, where, 'Could not save the photo', uploadError, undefined, { success: false });
    const url = supabaseAdmin.storage.from(STORE_IMAGES_BUCKET).getPublicUrl(storagePath).data.publicUrl;

    const now = new Date().toISOString();
    const { data: inserted, error: insertError } = await supabaseAdmin
      .from('store_images')
      .insert({ store_id: storeId, url, storage_path: storagePath, sort_order: count ?? 0, status: 'approved', reviewed_by: req.adminId, reviewed_at: now })
      .select()
      .single();
    if (insertError) {
      // Do not leave a file nobody points at.
      await supabaseAdmin.storage.from(STORE_IMAGES_BUCKET).remove([storagePath]);
      return sendError(res, where, 'Could not record the photo', insertError, undefined, { success: false });
    }

    await syncStoreCoverImage(storeId);
    await logAdminActivity(req, 'STORE_PHOTO_ADDED', storeId, { store_name: store.name, image_id: inserted.id });
    res.json({ success: true, image: inserted });
  } catch (error) {
    return sendError(res, where, 'Could not add the store photo', error, undefined, { success: false });
  }
}

/** An admin removes a storefront photo: the row, then the file (best effort), then the cover is re-synced. */
export async function adminDeleteStoreImage(req: Request, res: Response) {
  const where = 'adminStores.adminDeleteStoreImage';
  try {
    const { id: storeId, imageId } = req.params;
    const { data: image } = await supabaseAdmin
      .from('store_images')
      .select('id, storage_path')
      .eq('id', imageId)
      .eq('store_id', storeId)
      .maybeSingle();
    if (!image) return res.status(404).json({ success: false, error: 'Photo not found for this store' });

    const { error: deleteError } = await supabaseAdmin.from('store_images').delete().eq('id', imageId);
    if (deleteError) return sendError(res, where, 'Could not remove the photo', deleteError, undefined, { success: false });

    const { error: storageError } = await supabaseAdmin.storage.from(STORE_IMAGES_BUCKET).remove([image.storage_path]);
    if (storageError) console.error('adminDeleteStoreImage storage cleanup error:', storageError);

    await syncStoreCoverImage(storeId);
    await logAdminActivity(req, 'STORE_PHOTO_REMOVED', storeId, { image_id: imageId });
    res.json({ success: true });
  } catch (error) {
    return sendError(res, where, 'Could not remove the store photo', error, undefined, { success: false });
  }
}
