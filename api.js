'use strict';
const express = require('express');
const router = express.Router();
const { google } = require('googleapis');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { db, supabase } = require('./lib/db');
const { hashPin, randomUUID } = require('./lib/auth');
const { sendEmail } = require('./lib/email');
const {
  telegramSend,
  getTelegramChatId,
  saveTelegramUser,
  getInternalPicContactString,
  formatDateDDMMMYYYY,
  getRmEmail,
  sendApprovalNotificationForRow,
  sendRescheduledApprovalNotification,
  sendRescheduleRejectionNotification,
  sendSampleSentNotification,
  sendSampleUndoNotification,
  sendRejectionNotification_CreatorApp,
  sendCancellationNotification_CreatorApp,
} = require('./lib/telegram');

if (!process.env.INTERNAL_PASSWORD) {
  throw new Error('INTERNAL_PASSWORD env var is not set — refusing to start with a default password');
}
const INTERNAL_PASSWORD = process.env.INTERNAL_PASSWORD;

if (!process.env.APP_SHARED_KEY) {
  throw new Error('APP_SHARED_KEY env var is not set — refusing to start without an API gate');
}
const APP_SHARED_KEY = process.env.APP_SHARED_KEY;

// Blanket gate: every action below requires this shared key, except the Telegram webhook
// (Telegram's own servers call that one directly and can't send our custom header). This stops
// casual/direct access to the API (e.g. pasting an action URL into a browser) — it is NOT a
// substitute for real per-user authentication, since the key is visible to anyone who inspects
// the live page's own network requests. Real per-account auth is tracked separately.
router.use((req, res, next) => {
  if (req.path === '/telegram-webhook') return next();
  if (req.headers['x-app-key'] !== APP_SHARED_KEY) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
});

// ─── Real per-account sessions ───────────────────────────────────────────────
// The shared key above only proves "this came from our app" — it says nothing about WHO is
// asking. These sessions are minted on validatePin/validateInternalLogin success and are what
// every action below uses to decide what a given caller may actually see or change.

const SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

async function createSession(role, identity) {
  const token = crypto.randomBytes(32).toString('base64url');
  const now = new Date();
  await db.insert('sessions', {
    token, role, identity: String(identity),
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + SESSION_TTL_MS).toISOString(),
  });
  return token;
}

async function destroySession(token) {
  if (!token) return;
  await db.client.from('sessions').delete().eq('token', String(token));
}

async function logout(token) {
  await destroySession(token);
  return { success: true };
}

function isInternal(session) {
  return !!session && session.role === 'internal';
}

async function isBrandOwner(session, brandApplicationId) {
  if (!session || session.role !== 'brand') return false;
  const row = await db.findById('brand_applications', brandApplicationId);
  // brandId (not shopId) is the authoritative "who submitted this" field — set to the logged-in
  // brand's own id at creation (shopId is a business field that can differ for internal-assisted
  // submissions). Matches the same field the frontend already self-filters on.
  return !!row && String(row.brandId) === String(session.identity);
}

async function isCreatorOwner(session, creatorApplicationId) {
  if (!session || session.role !== 'creator') return false;
  const row = await db.findById('creator_applications', creatorApplicationId);
  return !!row && String(row.creatorId) === String(session.identity);
}

// A brand also needs to touch creator_applications rows tied to its own brand applications —
// e.g. marking a sample as sent/received's courier+tracking, editing shipping info. Not an
// approval decision (that stays internal-only), just managing their own confirmed creators.
async function isBrandOwnerOfCreatorApp(session, creatorApplicationId) {
  if (!session || session.role !== 'brand') return false;
  const caRow = await db.findById('creator_applications', creatorApplicationId);
  if (!caRow) return false;
  return isBrandOwner(session, caRow.brandApplicationId);
}

// Actions callable before any session exists — the login/registration flow itself. Everything
// else below needs a valid, unexpired session token.
const PUBLIC_ACTIONS = new Set([
  'validateBrandLogin', 'validateCreatorLogin', 'validateInternalLogin',
  'addSeller', 'addAffiliate', 'setPin', 'validatePin', 'getLoginBanner', 'logout',
]);
// Fixed routes with no `action` param — cron-only (server.js calling itself) or Telegram's own
// servers, neither of which has a login session at all. Telegram is already exempt above too.
const NO_SESSION_PATHS = new Set(['/telegram-webhook', '/syncManagedData', '/sync-google-sheets']);

router.use(async (req, res, next) => {
  if (NO_SESSION_PATHS.has(req.path)) return next();

  let action = req.query.action;
  if (!action && req.method === 'POST') {
    let bodyObj = req.body;
    if (typeof bodyObj === 'string') { try { bodyObj = JSON.parse(bodyObj); } catch (e) { bodyObj = null; } }
    action = bodyObj && bodyObj.action;
  }
  if (PUBLIC_ACTIONS.has(action)) return next();

  const token = req.headers['x-session-token'];
  if (!token) {
    return res.status(401).json({ success: false, error: 'Please log in.', sessionExpired: true });
  }
  const { data, error } = await db.client.from('sessions').select('role, identity, expires_at').eq('token', String(token)).maybeSingle();
  if (error || !data || new Date(data.expires_at) < new Date()) {
    return res.status(401).json({ success: false, error: 'Session expired. Please log in again.', sessionExpired: true });
  }
  req.session = { role: data.role, identity: data.identity };
  next();
});

// ─── Utilities ─────────────────────────────────────────────────────────────────

function getCurrentMonthStr() {
  const now = new Date();
  return now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0');
}

function timeslotsOverlap(a, b) {
  const aStart = (a.date || a.streamDate || '') + 'T' + (a.startTime || a.streamTime || '00:00');
  const aEnd   = (a.endDate || a.streamEndDate || a.date || a.streamDate || '') + 'T' + (a.endTime || a.streamEndTime || '00:00');
  const bStart = (b.date || b.streamDate || '') + 'T' + (b.startTime || b.streamTime || '00:00');
  const bEnd   = (b.endDate || b.streamEndDate || b.date || b.streamDate || '') + 'T' + (b.endTime || b.streamEndTime || '00:00');
  return aStart < bEnd && aEnd > bStart;
}

// ─── GET /api ─────────────────────────────────────────────────────────────────

router.get('/', async (req, res) => {
  const { action } = req.query;
  try {
    let result;
    switch (action) {
      case 'getAllData':
        result = await getAllData(req.session, req.query.allMonths === 'true', parseInt(req.query.pastMonths || 0));
        break;
      case 'addSeller':
        result = await addSeller(JSON.parse(req.query.data));
        break;
      case 'addAffiliate':
        result = await addAffiliate(JSON.parse(req.query.data));
        break;
      case 'addBrandApplication': {
        // Internal team may also submit on a shop's behalf (frontend sets brandId to the
        // selected shop in that case, not the caller's own identity) — allow both paths.
        const data = JSON.parse(req.query.data);
        const okBrand = isInternal(req.session) || (req.session.role === 'brand' && String(data.brandId) === String(req.session.identity));
        if (!okBrand) { result = { success: false, error: 'Unauthorized' }; break; }
        result = await addBrandApplication(data);
        break;
      }
      case 'addCreatorApplication': {
        // Internal team may also submit on a creator's behalf — same reasoning as above.
        const data = JSON.parse(req.query.data);
        const okCreator = isInternal(req.session) || (req.session.role === 'creator' && String(data.creatorId) === String(req.session.identity));
        if (!okCreator) { result = { success: false, error: 'Unauthorized' }; break; }
        result = await addCreatorApplication(data);
        break;
      }
      case 'updateBrandApplication': {
        const data = JSON.parse(req.query.data);
        const isApprovalDecision = data.status === 'approved' || data.status === 'rejected';
        if (isApprovalDecision) {
          if (!isInternal(req.session)) { result = { success: false, error: 'Unauthorized' }; break; }
        } else if (!isInternal(req.session) && !(await isBrandOwner(req.session, req.query.id))) {
          result = { success: false, error: 'Unauthorized' }; break;
        }
        result = await updateBrandApplication(req.query.id, data);
        break;
      }
      case 'toggleBrandPause':
        // Called from both the brand's own dashboard (self-service pause/resume) and the
        // internal dashboard — mixed, same as cancelBrandApplication.
        if (!isInternal(req.session) && !(await isBrandOwner(req.session, req.query.id))) {
          result = { success: false, error: 'Unauthorized' }; break;
        }
        result = await toggleBrandPause(req.query.id);
        break;
      case 'increaseBrandAppSlots':
        if (!(await isBrandOwner(req.session, req.query.id))) { result = { success: false, error: 'Unauthorized' }; break; }
        result = await increaseBrandAppSlots(req.query.id, req.query.additionalCount);
        break;
      case 'increaseSellerSiteSlots':
        if (!(await isBrandOwner(req.session, req.query.id))) { result = { success: false, error: 'Unauthorized' }; break; }
        result = await increaseSellerSiteSlots(req.query.id, req.query.newTimeslots);
        break;
      case 'editPendingBrandApplication':
        // Shared with internal-on-behalf editing (handleSubmitBrandApplication's `if (editId)`
        // branch runs for both brand self-service and internal, same as toggleBrandPause).
        if (!isInternal(req.session) && !(await isBrandOwner(req.session, req.query.id))) {
          result = { success: false, error: 'Unauthorized' }; break;
        }
        result = await editPendingBrandApplication(req.query.id, JSON.parse(req.query.data));
        break;
      case 'setBrandAppSlots':
        if (!isInternal(req.session)) { result = { success: false, error: 'Unauthorized' }; break; }
        result = await setBrandAppSlots(req.query.id, JSON.parse(req.query.data));
        break;
      case 'cancelBrandApplication':
        if (!isInternal(req.session) && !(await isBrandOwner(req.session, req.query.id))) {
          result = { success: false, error: 'Unauthorized' }; break;
        }
        result = await cancelBrandApplication(req.query.id, req.query.cancelReason);
        break;
      case 'updateCreatorApplication': {
        // Covers several distinct flows under one action: internal approve/reject a pending
        // application (internal-only); a creator rejecting their own already-approved slot
        // (rejectedBy:'creator' — creator-owns); and everything else a brand or creator does to
        // manage an existing application (cancel, mark sample sent/received, shipping info,
        // etc.) — allowed for internal, the owning creator, OR the brand that owns the
        // underlying brand application (e.g. marking a sample as sent is a brand action).
        const data = JSON.parse(req.query.data);
        const isApprovalDecision = (data.status === 'approved' || data.status === 'rejected') && String(data.rejectedBy || '') !== 'creator';
        if (isApprovalDecision) {
          if (!isInternal(req.session)) { result = { success: false, error: 'Unauthorized' }; break; }
        } else {
          const allowed = isInternal(req.session)
            || await isCreatorOwner(req.session, req.query.id)
            || await isBrandOwnerOfCreatorApp(req.session, req.query.id);
          if (!allowed) { result = { success: false, error: 'Unauthorized' }; break; }
        }
        result = await updateCreatorApplication(req.query.id, data);
        break;
      }
      case 'rescheduleCreatorApplication': {
        const isInternalFlag = req.query.isInternal === 'true';
        if (isInternalFlag) {
          if (!isInternal(req.session)) { result = { success: false, error: 'Unauthorized' }; break; }
        } else if (!(await isCreatorOwner(req.session, req.query.id))) {
          result = { success: false, error: 'Unauthorized' }; break;
        }
        result = await rescheduleCreatorApplication(req.query.id, JSON.parse(req.query.data), isInternalFlag);
        break;
      }
      case 'approveRescheduleRequest':
        if (!isInternal(req.session)) { result = { success: false, error: 'Unauthorized' }; break; }
        result = await approveRescheduleRequest(req.query.id, req.query.force === 'true');
        break;
      case 'rejectRescheduleRequest':
        if (!isInternal(req.session)) { result = { success: false, error: 'Unauthorized' }; break; }
        result = await rejectRescheduleRequest(req.query.id, req.query.reason);
        break;
      case 'bulkApproveCreatorApplications':
        if (!isInternal(req.session)) { result = { success: false, error: 'Unauthorized' }; break; }
        result = await bulkApproveCreatorApplications(JSON.parse(req.query.ids));
        break;
      case 'bulkApproveBrandApplications':
        if (!isInternal(req.session)) { result = { success: false, error: 'Unauthorized' }; break; }
        result = await bulkApproveBrandApplications(JSON.parse(req.query.ids));
        break;
      case 'bulkRejectCreatorApplications':
        if (!isInternal(req.session)) { result = { success: false, error: 'Unauthorized' }; break; }
        result = await bulkRejectCreatorApplications(JSON.parse(req.query.ids), req.query.reason);
        break;
      case 'bulkRejectBrandApplications':
        if (!isInternal(req.session)) { result = { success: false, error: 'Unauthorized' }; break; }
        result = await bulkRejectBrandApplications(JSON.parse(req.query.ids), req.query.reason);
        break;
      case 'bulkPauseBrandApplications':
        if (!isInternal(req.session)) { result = { success: false, error: 'Unauthorized' }; break; }
        result = await bulkPauseBrandApplications(JSON.parse(req.query.ids), req.query.pause === 'true');
        break;
      case 'validateBrandLogin':
        result = await validateBrandLogin(req.query.shopId, req.query.shopName);
        break;
      case 'validateCreatorLogin':
        result = await validateCreatorLogin(req.query.affiliateId, req.query.phone);
        break;
      case 'updateSellerProfile':
        if (req.session.role !== 'brand' || String(req.query.shopId) !== String(req.session.identity)) {
          result = { success: false, error: 'Unauthorized' }; break;
        }
        result = await updateSellerProfile(req.query.shopId, JSON.parse(req.query.data));
        break;
      case 'updateAffiliateProfile':
        if (req.session.role !== 'creator' || String(req.query.affiliateId) !== String(req.session.identity)) {
          result = { success: false, error: 'Unauthorized' }; break;
        }
        result = await updateAffiliateProfile(req.query.affiliateId, JSON.parse(req.query.data));
        break;
      case 'validateInternalLogin':
        result = await validateInternalLogin(req.query.password, req.query.email);
        break;
      case 'setPin':
        result = await setPin(req.query.userId, req.query.userType, req.query.pin);
        break;
      case 'validatePin':
        result = await validatePin(req.query.userId, req.query.userType, req.query.pin);
        break;
      case 'changePin':
        if ((req.session.role !== 'brand' && req.session.role !== 'creator') || String(req.query.userId) !== String(req.session.identity)) {
          result = { success: false, error: 'Unauthorized' }; break;
        }
        result = await changePin(req.query.userId, req.query.userType, req.query.currentPin, req.query.newPin);
        break;
      case 'adminResetPin':
        if (!isInternal(req.session)) { result = { success: false, error: 'Unauthorized' }; break; }
        result = await adminResetPin(req.query.userId, req.query.userType);
        break;
      case 'getLoginBanner':
        result = await getLoginBanner();
        break;
      case 'logout':
        result = await logout(req.query.token);
        break;
      case 'getInternalTeam':
        if (!isInternal(req.session)) { result = { success: false, error: 'Unauthorized' }; break; }
        result = await getInternalTeam();
        break;
      case 'addInternalTeamMember':
        if (!isInternal(req.session)) { result = { success: false, error: 'Unauthorized' }; break; }
        result = await addInternalTeamMember(JSON.parse(req.query.data));
        break;
      case 'updateInternalTeamMember':
        if (!isInternal(req.session)) { result = { success: false, error: 'Unauthorized' }; break; }
        result = await updateInternalTeamMember(req.query.id, JSON.parse(req.query.data));
        break;
      case 'deleteInternalTeamMember':
        if (!isInternal(req.session)) { result = { success: false, error: 'Unauthorized' }; break; }
        result = await deleteInternalTeamMember(req.query.id);
        break;
      case 'searchBrandAppsForBriefReupload':
        if (!isInternal(req.session)) { result = { success: false, error: 'Unauthorized' }; break; }
        result = await searchBrandAppsForBriefReupload(req.query.query);
        break;
      case 'updateBriefLink':
        if (!isInternal(req.session)) { result = { success: false, error: 'Unauthorized' }; break; }
        result = await updateBriefLink(req.query.appId, req.query.briefUrl);
        break;
      case 'updateShopId':
        if (!isInternal(req.session)) { result = { success: false, error: 'Unauthorized' }; break; }
        result = await updateShopId(req.query.oldShopId, req.query.newShopId);
        break;
      case 'updateAffiliateId':
        if (!isInternal(req.session)) { result = { success: false, error: 'Unauthorized' }; break; }
        result = await updateAffiliateId(req.query.oldAffiliateId, req.query.newAffiliateId);
        break;
      case 'previewArchiveCandidates':
        if (!isInternal(req.session)) { result = { success: false, error: 'Unauthorized' }; break; }
        result = await previewArchiveCandidates(parseInt(req.query.months || 3));
        break;
      case 'exportArchiveToSheets':
        if (!isInternal(req.session)) { result = { success: false, error: 'Unauthorized' }; break; }
        result = await exportArchiveToSheets(parseInt(req.query.months || 3));
        break;
      default:
        result = { error: 'Unknown action' };
    }
    res.json(result);
  } catch (err) {
    console.error('[API Error]', action, err.message);
    res.json({ error: err.message });
  }
});

// ─── POST /api (file upload) ──────────────────────────────────────────────────

router.post('/', async (req, res) => {
  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    if (body && body.action === 'uploadBrief') {
      // Identity-agnostic — just proxies a file upload, any logged-in role may call it. The
      // session middleware above already required a valid session to reach this point.
      const result = await uploadBriefFile(body.fileName, body.fileData, body.mimeType);
      return res.json(result);
    }
    if (body && body.action === 'bulkAddBrandApplications') {
      if (!isInternal(req.session)) return res.json({ success: false, error: 'Unauthorized' });
      const result = await bulkAddBrandApplications(body.applications);
      return res.json(result);
    }
    if (body && body.action === 'deleteArchivedApplications') {
      if (!isInternal(req.session)) return res.json({ success: false, error: 'Unauthorized' });
      // POST body, not a GET query param — a first catch-up run can carry thousands of IDs,
      // which would blow past URL length limits if sent as a query string.
      const result = await deleteArchivedApplications(body.ids || {});
      return res.json(result);
    }
    res.json({ error: 'Unknown POST action' });
  } catch (err) {
    console.error('[POST /api]', err.message);
    res.json({ error: err.message });
  }
});

// ─── POST /api/telegram-webhook ───────────────────────────────────────────────

router.post('/telegram-webhook', async (req, res) => {
  res.json({ ok: true }); // respond immediately so Telegram doesn't retry
  try {
    const body = req.body;
    if (!body || body.update_id === undefined) return;

    // Deduplicate
    const lastId = parseInt((await db.getProp('lastUpdateId')) || '0', 10);
    if (body.update_id <= lastId) return;
    await db.setProp('lastUpdateId', String(body.update_id));

    await handleTelegramUpdate(body);
  } catch (err) {
    console.error('[Telegram webhook]', err.message);
  }
});

// ─── getAllData ────────────────────────────────────────────────────────────────

async function getAllData(session, allMonths, pastMonths) {
  // Compute filter month
  let filterMonth = null;
  if (!allMonths) {
    filterMonth = getCurrentMonthStr();
    if (pastMonths > 0) {
      const d = new Date();
      d.setMonth(d.getMonth() - pastMonths);
      filterMonth = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
    }
  }

  // Fetch all tables in parallel — filter brand/creator applications server-side
  const [sellersRaw, affiliatesRaw, managedSellers, managedAffiliates, businessMappingValues] =
    await Promise.all([
      db.all('sellers'),
      db.all('affiliates'),
      db.all('managed_sellers'),
      db.all('managed_affiliates'),
      db.all('business_mapping_values'),
    ]);
  // Never send pinHash/pinSalt to the client — the frontend has no use for them (PIN checks
  // happen server-side only), and returning them here is a real PIN-cracking exposure.
  const sellers = sellersRaw.map(({ pinHash, pinSalt, ...rest }) => rest);
  const affiliates = affiliatesRaw.map(({ pinHash, pinSalt, ...rest }) => rest);

  // Fetch all rows for a table in parallel pages (get count first, then all pages simultaneously)
  const PAGE = 1000;
  async function fetchAllParallel(buildCountQ, buildPageQ) {
    const { count, error: countErr } = await buildCountQ();
    if (countErr) throw new Error(countErr.message);
    if (!count) return [];
    const numPages = Math.ceil(count / PAGE);
    const results = await Promise.all(
      Array.from({ length: numPages }, (_, i) => buildPageQ(i * PAGE, (i + 1) * PAGE - 1))
    );
    const rows = [];
    for (const { data, error } of results) {
      if (error) throw new Error(error.message);
      rows.push(...(data || []));
    }
    return rows;
  }

  // Brand applications and creator applications fetched in parallel
  const [baRaw, caRaw] = await Promise.all([
    fetchAllParallel(
      () => {
        let q = db.client.from('brand_applications').select('*', { count: 'exact', head: true });
        if (filterMonth) q = q.gte('month', filterMonth);
        return q;
      },
      (from, to) => {
        let q = db.client.from('brand_applications').select('*').range(from, to);
        if (filterMonth) q = q.gte('month', filterMonth);
        return q;
      }
    ),
    fetchAllParallel(
      () => {
        let q = db.client.from('creator_applications').select('*', { count: 'exact', head: true });
        if (filterMonth) q = q.gte('stream_date', filterMonth + '-01');
        return q;
      },
      (from, to) => {
        let q = db.client.from('creator_applications').select('*').range(from, to);
        if (filterMonth) q = q.gte('stream_date', filterMonth + '-01');
        return q;
      }
    ),
  ]);

  const brandApplications = baRaw.map(row => {
    const obj = {};
    for (const [k, v] of Object.entries(row)) obj[snakeToCamelLocal(k)] = v;
    return obj;
  });
  const creatorApplications = caRaw.map(row => {
    const obj = {};
    for (const [k, v] of Object.entries(row)) obj[snakeToCamelLocal(k)] = v;
    return obj;
  });

  // reschedule_history scoped to the creator applications actually being loaded, instead of
  // the whole table — anything tied to a CA outside this window is never displayed anyway
  // (getLatestRescheduleHistory only ever looks up rows for CAs that are in state.creatorApplications),
  // and the whole-table fetch would keep growing every month forever, same as the old unbounded toggle.
  const caIds = caRaw.map(r => r.id);
  const rescheduleHistoryRaw = [];
  const ID_CHUNK = 500;
  for (let i = 0; i < caIds.length; i += ID_CHUNK) {
    const chunk = caIds.slice(i, i + ID_CHUNK);
    const rows = await fetchAllParallel(
      () => db.client.from('reschedule_history').select('*', { count: 'exact', head: true }).in('creator_application_id', chunk),
      (from, to) => db.client.from('reschedule_history').select('*').in('creator_application_id', chunk).range(from, to)
    );
    rescheduleHistoryRaw.push(...rows);
  }
  const rescheduleHistory = rescheduleHistoryRaw.map(row => {
    const obj = {};
    for (const [k, v] of Object.entries(row)) obj[snakeToCamelLocal(k)] = v;
    return obj;
  });

  const full = { sellers, affiliates, slots: [], bookings: [], brandApplications, creatorApplications, managedSellers, managedAffiliates, businessMappingValues, rescheduleHistory };

  // Internal sees everything, unchanged — that's their job. Brand/creator sessions get scoped
  // to what they actually need; this is in addition to (not instead of) the pinHash/pinSalt
  // stripping above, since the raw tables still held real cross-account PII otherwise:
  // every seller's address/postal code and every *other* creator's phone/telegram/shipping
  // address were being shipped to any logged-in brand/creator just because they were logged in.
  if (isInternal(session)) return full;

  if (session.role === 'brand') {
    const ownBrandApps = brandApplications.filter(a => String(a.brandId) === String(session.identity));
    const ownBrandAppIds = new Set(ownBrandApps.map(a => String(a.id)));
    const ownCreatorApps = creatorApplications.filter(c => ownBrandAppIds.has(String(c.brandApplicationId)));
    const ownCaIds = new Set(ownCreatorApps.map(c => String(c.id)));
    return {
      sellers: sellers.filter(s => String(s.id) === String(session.identity)),
      affiliates: [],
      slots: [], bookings: [],
      brandApplications: ownBrandApps,
      creatorApplications: ownCreatorApps,
      managedSellers, managedAffiliates, businessMappingValues,
      rescheduleHistory: rescheduleHistory.filter(h => ownCaIds.has(String(h.creatorApplicationId))),
    };
  }

  if (session.role === 'creator') {
    const ownCreatorApps = creatorApplications.filter(c => String(c.creatorId) === String(session.identity));
    const ownCaIds = new Set(ownCreatorApps.map(c => String(c.id)));
    // Browsing "available brands" only ever needs approved brand applications, never the raw
    // `sellers` table — every field shown on a brand card is already denormalized onto the
    // brandApplications row itself at submission time.
    const approvedBrandApps = brandApplications.filter(a => String(a.status).trim().toLowerCase() === 'approved');
    // Remaining-slot count per brand application, computed server-side from ALL creators' rows
    // (not sent to the client) so a creator can see "is this brand full?" without receiving
    // every other creator's name/phone/telegram/shipping address just to count them. Matches
    // the existing client-side cache's exact counting rule (rebuildInternalDisplayArrays):
    // only 'approved' rows with a streamDate set count as a taken slot.
    const slotCounts = {};
    for (const c of creatorApplications) {
      if (String(c.status).trim().toLowerCase() !== 'approved') continue;
      if (!c.streamDate) continue;
      const key = String(c.brandApplicationId);
      slotCounts[key] = (slotCounts[key] || 0) + 1;
    }
    return {
      sellers: [],
      affiliates: affiliates.filter(a => String(a.id) === String(session.identity)),
      slots: [], bookings: [],
      brandApplications: approvedBrandApps,
      creatorApplications: ownCreatorApps,
      managedSellers, managedAffiliates, businessMappingValues,
      rescheduleHistory: rescheduleHistory.filter(h => ownCaIds.has(String(h.creatorApplicationId))),
      slotCounts,
    };
  }

  // Unrecognized role — deny by default rather than fall through to the full dataset.
  return { sellers: [], affiliates: [], slots: [], bookings: [], brandApplications: [], creatorApplications: [], managedSellers: [], managedAffiliates: [], businessMappingValues: [], rescheduleHistory: [], slotCounts: {} };
}

function snakeToCamelLocal(s) {
  return s.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
}

// ─── Simple CRUD ──────────────────────────────────────────────────────────────

async function addSeller(data) {
  await db.insert('sellers', {
    id: data.id, name: data.name, createdAt: data.createdAt,
    siteAddress: data.siteAddress || '', sitePostalCode: data.sitePostalCode || '',
    pinSalt: '', pinHash: '',
  });
  return { success: true, data };
}

async function addAffiliate(data) {
  await db.insert('affiliates', {
    id: data.id, name: data.name, createdAt: data.createdAt,
    phone: data.phone || '', shippingAddress: '', shippingPostalCode: '',
    pinSalt: '', pinHash: '',
  });
  return { success: true, data };
}

// A shop may have at most one pending/approved Seller Site application AND one pending/approved
// Creator Site application per month — only a same-type application blocks a new one; a
// cancelled/rejected application, or one of the other type, never blocks a new submission.
async function findBlockingBrandApplication(shopId, month, isSellerSite, excludeId) {
  const rows = await db.where('brand_applications', { shopId, month });
  return (rows || []).find(r =>
    String(r.id) !== String(excludeId || '') &&
    ['pending', 'approved'].includes(String(r.status).trim().toLowerCase()) &&
    (String(r.sellerSiteRequired).trim().toLowerCase() === 'true') === isSellerSite
  );
}

async function addBrandApplication(data) {
  const isSellerSite = String(data.sellerSiteRequired).trim().toLowerCase() === 'true';
  const typeLabel = isSellerSite ? 'Seller Site' : 'Creator Site';
  const blocking = await findBlockingBrandApplication(data.shopId, data.month, isSellerSite);
  if (blocking) {
    return { error: `This shop already has a ${blocking.status} ${typeLabel} brand application for ${data.month}. Only one pending or approved ${typeLabel} application per shop per month is allowed.` };
  }
  await db.insert('brand_applications', data);
  return { success: true, data };
}

async function bulkAddBrandApplications(applications) {
  if (!Array.isArray(applications) || applications.length === 0) return { error: 'No applications provided.' };

  const seenInBatch = new Map();
  for (let i = 0; i < applications.length; i++) {
    const app = applications[i];
    const isSellerSite = String(app.sellerSiteRequired).trim().toLowerCase() === 'true';
    const typeLabel = isSellerSite ? 'Seller Site' : 'Creator Site';
    const key = `${app.shopId}|${app.month}|${isSellerSite}`;
    if (seenInBatch.has(key)) {
      return { error: `Row ${i + 1}: duplicate ${typeLabel} brand application for shop ${app.shopId} in ${app.month} within this batch (already in row ${seenInBatch.get(key)}).` };
    }
    seenInBatch.set(key, i + 1);

    const blocking = await findBlockingBrandApplication(app.shopId, app.month, isSellerSite);
    if (blocking) {
      return { error: `Row ${i + 1}: shop ${app.shopId} already has a ${blocking.status} ${typeLabel} brand application for ${app.month}.` };
    }
  }

  await db.insertMany('brand_applications', applications);
  return { success: true, count: applications.length };
}

// ─── addCreatorApplication ────────────────────────────────────────────────────

async function addCreatorApplication(data) {
  const timeslots = Array.isArray(data.timeslots) ? data.timeslots : [];

  // Fetch brand app to determine capacity limit (seller site = 1, creator site = 2)
  const { data: brandAppRow } = await db.client
    .from('brand_applications')
    .select('seller_site_required')
    .eq('id', String(data.brandApplicationId))
    .single();
  const slotCapacity = String(brandAppRow?.seller_site_required) === 'true' ? 1 : 2;

  // Fetch existing rows for this brand application to check conflicts
  const { data: existing } = await db.client
    .from('creator_applications')
    .select('creator_id, stream_date, stream_time, stream_end_date, stream_end_time, status')
    .eq('brand_application_id', String(data.brandApplicationId))
    .not('status', 'in', '("rejected","cancelled")');

  const allRows = (existing || []).map(r => ({
    creatorId: r.creator_id,
    streamDate: r.stream_date, streamTime: r.stream_time,
    streamEndDate: r.stream_end_date, streamEndTime: r.stream_end_time,
  }));
  const sameCreatorRows = allRows.filter(r => String(r.creatorId) === String(data.creatorId));
  const otherCreatorRows = allRows.filter(r => String(r.creatorId) !== String(data.creatorId));

  for (const slot of timeslots) {
    // Self-conflict: same creator cannot book overlapping slots for this brand
    for (const ex of sameCreatorRows) {
      if (timeslotsOverlap(slot, ex)) {
        return { error: 'One or more of your selected timeslots overlaps with a slot you have already applied for with this brand.' };
      }
    }
    // Slot capacity: seller site = max 1 creator, creator site = max 2
    const overlappingCreatorIds = new Set(otherCreatorRows.filter(r => timeslotsOverlap(slot, r)).map(r => r.creatorId));
    if (overlappingCreatorIds.size >= slotCapacity) {
      return { error: 'One or more of your selected timeslots has just been taken by another creator. Please go back and pick an available slot.' };
    }
  }

  const rows = timeslots.map(slot => ({
    id: slot.id || randomUUID(),
    creatorId: data.creatorId,
    creatorName: data.creatorName,
    brandApplicationId: data.brandApplicationId,
    brandName: data.brandName,
    shopName: data.shopName,
    streamDate: slot.date || '',
    streamTime: slot.startTime || '',
    streamEndDate: slot.endDate || slot.date || '',
    streamEndTime: slot.endTime || '',
    affiliateUsername: data.affiliateUsername,
    phone: data.phone,
    telegram: data.telegram,
    shippingAddress: data.shippingAddress,
    shippingPostalCode: data.shippingPostalCode || '',
    deliveryInstructions: data.deliveryInstructions || '',
    shippingRecipientName: data.shippingRecipientName || '',
    willingToTravel: data.willingToTravel,
    status: data.status,
    createdAt: data.createdAt,
    hasSamples: data.hasSamples || false,
    sampleSentAt: data.hasSamples ? data.createdAt : '',
    sampleReceivedAt: data.hasSamples ? data.createdAt : '',
    cancelReason: '', cancelledAt: '', courier: '', trackingId: '',
    rejectedAt: '', rejectionReason: '',
  }));

  await db.insertMany('creator_applications', rows);
  return { success: true, count: timeslots.length };
}

// ─── cancelBrandApplication ───────────────────────────────────────────────────

async function cancelBrandApplication(id, cancelReason) {
  const now = new Date().toISOString();

  const brandApp = await db.findById('brand_applications', id);
  if (!brandApp) return { success: false, error: 'Brand application not found.' };

  await db.updateById('brand_applications', id, { status: 'cancelled', cancelReason: cancelReason || '', cancelledAt: now });

  // Send cancellation email to seller
  sendCancellationEmail_BrandApp(brandApp, cancelReason || '').catch(console.error);

  // Cascade: cancel linked creator apps
  const { data: caRows } = await db.client
    .from('creator_applications')
    .select('*')
    .eq('brand_application_id', String(id))
    .not('status', 'in', '("rejected","cancelled")');

  let cancelledCount = 0;
  for (const rawRow of (caRows || [])) {
    const ca = snakeToCamelObj(rawRow);
    await db.updateById('creator_applications', ca.id, { status: 'cancelled', cancelReason: cancelReason || '', cancelledAt: now });
    sendCancellationEmail_CreatorApp(ca, brandApp, cancelReason || '').catch(console.error);
    sendCancellationNotification_CreatorApp(ca, cancelReason || '').catch(console.error);
    cancelledCount++;
  }

  return { success: true, cancelledCreatorApps: cancelledCount };
}

// ─── updateBrandApplication ───────────────────────────────────────────────────

async function updateBrandApplication(id, data) {
  const currentApp = await db.findById('brand_applications', id);
  if (!currentApp) return { success: false, error: 'Application not found' };

  if (data.status) {
    const curr = String(currentApp.status);
    const next = String(data.status);
    if (curr === next) return { success: true };
    if (curr === 'approved' && next === 'rejected') return { success: false, error: 'This application has already been approved by another user. Please refresh.' };
    if (curr === 'rejected' && next === 'approved') return { success: false, error: 'This application has already been rejected by another user. Please refresh.' };
  }

  await db.updateById('brand_applications', id, data);

  const updatedApp = Object.assign({}, currentApp, data);
  if (String(data.status) === 'approved') {
    sendEmailToSeller_BrandAppApproved(updatedApp).catch(console.error);
  }
  if (String(data.status) === 'rejected' && String(currentApp.status) !== 'rejected') {
    sendRejectionEmailToBrandApp(updatedApp, data.rejectionReason || '').catch(console.error);
  }

  return { success: true };
}

// ─── toggleBrandPause ─────────────────────────────────────────────────────────

async function toggleBrandPause(id) {
  const app = await db.findById('brand_applications', id);
  if (!app) return { success: false, error: 'Application not found' };
  const newVal = String(app.isPaused) === 'true' ? 'false' : 'true';
  await db.updateById('brand_applications', id, { isPaused: newVal });
  return { success: true, isPaused: newVal };
}

// ─── increaseBrandAppSlots (creator-site self-service) ────────────────────────

async function increaseBrandAppSlots(id, additionalCount) {
  const app = await db.findById('brand_applications', id);
  if (!app) return { success: false, error: 'Application not found' };
  if (String(app.status) !== 'approved') {
    return { success: false, error: `This application is no longer approved (current status: ${app.status}) — please refresh the page.` };
  }
  if (String(app.sellerSiteRequired).trim().toLowerCase() === 'true') {
    return { success: false, error: 'Seller site applications must add specific timeslots.' };
  }

  const add = parseInt(additionalCount, 10);
  if (!add || add < 1) return { success: false, error: 'Please enter a valid number of additional slots' };
  if (add % 2 !== 0) return { success: false, error: 'Number of additional slots must be an even number (2, 4, 6…)' };

  const newCount = (parseInt(app.streamCount, 10) || 0) + add;
  await db.updateById('brand_applications', id, { streamCount: newCount });
  return { success: true, streamCount: newCount };
}

// ─── increaseSellerSiteSlots (seller-site self-service) ───────────────────────

async function increaseSellerSiteSlots(id, newTimeslotsRaw) {
  const app = await db.findById('brand_applications', id);
  if (!app) return { success: false, error: 'Application not found' };
  if (String(app.status) !== 'approved') {
    return { success: false, error: `This application is no longer approved (current status: ${app.status}) — please refresh the page.` };
  }
  if (String(app.sellerSiteRequired).trim().toLowerCase() !== 'true') {
    return { success: false, error: 'This application is not a seller site application' };
  }

  let slots;
  try {
    slots = typeof newTimeslotsRaw === 'string' ? JSON.parse(newTimeslotsRaw) : newTimeslotsRaw;
  } catch (e) {
    return { success: false, error: 'Invalid timeslot data' };
  }
  if (!Array.isArray(slots) || slots.length === 0) return { success: false, error: 'Please add at least one timeslot' };
  if (slots.length % 2 !== 0) return { success: false, error: 'Number of additional timeslots must be an even number (2, 4, 6…)' };

  const month = app.month;
  for (const s of slots) {
    if (!s || !s.date || !s.startTime || !s.endTime) return { success: false, error: 'Invalid timeslot data' };
    if (String(s.date).substring(0, 7) !== month) {
      return { success: false, error: `All new timeslots must fall within ${month}` };
    }
  }

  let existing = [];
  try {
    existing = Array.isArray(app.sellerSiteTimeslots) ? app.sellerSiteTimeslots : JSON.parse(app.sellerSiteTimeslots || '[]');
  } catch (e) { existing = []; }

  const combined = existing.slice();
  for (const s of slots) {
    const conflict = combined.find(e => timeslotsOverlap(s, e));
    if (conflict) {
      return { success: false, error: `Timeslot ${s.date} ${s.startTime} overlaps with an existing timeslot` };
    }
    combined.push(s);
  }

  const newStreamCount = (parseInt(app.streamCount, 10) || 0) + slots.length;
  await db.updateById('brand_applications', id, {
    streamCount: newStreamCount,
    sellerSiteTimeslots: JSON.stringify(combined),
  });
  return { success: true, streamCount: newStreamCount, sellerSiteTimeslots: combined };
}

// ─── editPendingBrandApplication (seller self-service full edit, pending only) ─

async function editPendingBrandApplication(id, data) {
  const app = await db.findById('brand_applications', id);
  if (!app) return { success: false, error: 'Application not found' };
  if (String(app.status) !== 'pending') {
    return { success: false, error: `This application is no longer pending (current status: ${app.status}) — it can no longer be fully edited. Please refresh the page.` };
  }
  await db.updateById('brand_applications', id, data);
  return { success: true };
}

// ─── setBrandAppSlots (internal-only — set the exact slot count/timeslots, no evenness rule) ──

async function setBrandAppSlots(id, data) {
  const app = await db.findById('brand_applications', id);
  if (!app) return { success: false, error: 'Application not found' };
  if (String(app.status) !== 'approved') {
    return { success: false, error: `This application is no longer approved (current status: ${app.status}) — please refresh the page.` };
  }

  const isSellerSite = String(app.sellerSiteRequired).trim().toLowerCase() === 'true';
  const activeCAs = (await db.where('creator_applications', { brandApplicationId: id }))
    .filter(ca => ca.status !== 'rejected' && ca.status !== 'cancelled');

  const updates = {};

  if (isSellerSite) {
    let slots;
    try {
      slots = typeof data.sellerSiteTimeslots === 'string' ? JSON.parse(data.sellerSiteTimeslots) : data.sellerSiteTimeslots;
    } catch (e) {
      return { success: false, error: 'Invalid timeslot data' };
    }
    if (!Array.isArray(slots)) return { success: false, error: 'Invalid timeslot data' };

    for (const s of slots) {
      if (!s || !s.date || !s.startTime || !s.endTime) return { success: false, error: 'Invalid timeslot data' };
      if (String(s.date).substring(0, 7) !== app.month) {
        return { success: false, error: `All timeslots must fall within ${app.month}` };
      }
    }
    for (let i = 0; i < slots.length; i++) {
      for (let j = i + 1; j < slots.length; j++) {
        if (timeslotsOverlap(slots[i], slots[j])) {
          return { success: false, error: `Timeslot ${slots[i].date} ${slots[i].startTime} overlaps with another timeslot in the list` };
        }
      }
    }

    // Block removing any timeslot that still has an active creator application booked on it
    let existing = [];
    try {
      existing = Array.isArray(app.sellerSiteTimeslots) ? app.sellerSiteTimeslots : JSON.parse(app.sellerSiteTimeslots || '[]');
    } catch (e) { existing = []; }
    const stillPresent = new Set(slots.map(s => `${s.date}|${s.startTime}`));
    for (const removed of existing) {
      if (stillPresent.has(`${removed.date}|${removed.startTime}`)) continue;
      const occupied = activeCAs.some(ca => String(ca.streamDate) === String(removed.date) && String(ca.streamTime) === String(removed.startTime));
      if (occupied) {
        return { success: false, error: `Cannot remove ${removed.date} ${removed.startTime} — a creator is already booked on this timeslot.` };
      }
    }

    updates.sellerSiteTimeslots = JSON.stringify(slots);
    updates.streamCount = slots.length;
  } else {
    const newCount = parseInt(data.streamCount, 10);
    if (!newCount || newCount < 1) return { success: false, error: 'Please enter a valid number of livestreams' };
    const approvedCount = activeCAs.filter(ca => ca.status === 'approved').length;
    if (newCount < approvedCount) {
      return { success: false, error: `Cannot set below ${approvedCount} — ${approvedCount} creator${approvedCount !== 1 ? 's are' : ' is'} already approved for this brand.` };
    }
    updates.streamCount = newCount;
  }

  await db.updateById('brand_applications', id, updates);
  return { success: true, streamCount: updates.streamCount, sellerSiteTimeslots: isSellerSite ? JSON.parse(updates.sellerSiteTimeslots) : undefined };
}

// ─── updateCreatorApplication ─────────────────────────────────────────────────

async function updateCreatorApplication(id, data) {
  const currentRow = await db.findById('creator_applications', id);
  if (!currentRow) return { success: false, error: 'Application not found' };

  const byCreator = String(data.rejectedBy || '') === 'creator';
  if (data.status) {
    const curr = String(currentRow.status);
    const next = String(data.status);
    if (curr === next) return { success: true };
    if (curr === 'approved' && next === 'rejected' && !byCreator) return { success: false, error: 'This application has already been approved by another user. Please refresh.' };
    if (curr === 'rejected' && next === 'approved') return { success: false, error: 'This application has already been rejected by another user. Please refresh.' };
  }

  if (data.sampleSentAt === '') {
    if (currentRow.sampleReceivedAt) return { success: false, error: 'Cannot undo — the creator has already confirmed receipt of the samples.' };
  }
  if (data.sampleReceivedAt && currentRow.sampleReceivedAt) {
    return { success: false, error: 'Samples already marked as received.' };
  }
  if (data.sampleSentAt) {
    data.sampleReceivedAt = '';
  }

  // Validate slot limit when approving
  if (data.status && String(data.status) === 'approved' && String(currentRow.status) !== 'approved') {
    const brandApp = await db.findById('brand_applications', currentRow.brandApplicationId);
    if (!brandApp) return { success: false, error: 'Brand application not found' };

    const streamCount = parseInt(brandApp.streamCount, 10) || 0;
    if (streamCount <= 0) return { success: false, error: 'Brand application has no livestream slots defined' };

    // Count approved creator applications for this brand
    const allCreatorApps = await db.all('creator_applications');
    const approvedCount = allCreatorApps.filter(
      ca => String(ca.brandApplicationId) === String(currentRow.brandApplicationId) && String(ca.status) === 'approved'
    ).length;

    if (approvedCount >= streamCount) {
      return { success: false, error: `Cannot approve. This brand has ${streamCount} livestream slot${streamCount !== 1 ? 's' : ''}, and all are already approved. No slots remaining.` };
    }
  }

  await db.updateById('creator_applications', id, data);

  const row = Object.assign({}, currentRow, data);

  if (String(data.status) === 'approved' && String(currentRow.status) !== 'approved') {
    sendApprovalNotificationForRow(row).catch(console.error);
    sendEmailToSeller_CreatorConfirmed(row).catch(console.error);
  }
  if (String(data.status) === 'rejected' && String(currentRow.status) !== 'rejected' && !byCreator) {
    sendRejectionNotification_CreatorApp(row, data.rejectionReason || '').catch(console.error);
  }
  if (data.sampleSentAt) {
    sendSampleSentNotification(row).catch(console.error);
  }
  if (data.sampleSentAt === '') {
    sendSampleUndoNotification(row).catch(console.error);
  }
  if (String(data.status) === 'cancelled' && String(currentRow.status) !== 'cancelled') {
    const brandApp = await db.findById('brand_applications', row.brandApplicationId);
    sendCancellationEmail_CreatorApp(row, brandApp, data.cancelReason || '').catch(console.error);
    sendCancellationNotification_CreatorApp(row, data.cancelReason || '').catch(console.error);
  }

  // Sync Telegram sample button
  if ('sampleReceivedAt' in data) {
    const stored = await db.getProp('sampleMsg_' + id);
    if (stored) {
      const [tgChatId, tgMsgId] = stored.split(':');
      const markup = data.sampleReceivedAt
        ? JSON.stringify({ inline_keyboard: [] })
        : JSON.stringify({ inline_keyboard: [[{ text: "✅ I've Received the Samples", callback_data: 'sample_received_' + id }]] });
      telegramSend('editMessageReplyMarkup', {
        chat_id: tgChatId,
        message_id: parseInt(tgMsgId, 10),
        reply_markup: markup,
      }).catch(console.error);
    }
  }

  return { success: true };
}

// ─── rescheduleCreatorApplication ─────────────────────────────────────────────

async function rescheduleCreatorApplication(id, data, isInternal) {
  const currentRow = await db.findById('creator_applications', id);
  if (!currentRow) return { success: false, error: 'Application not found.' };

  const currentStatus = String(currentRow.status || '').trim().toLowerCase();
  // Internal team may reschedule on behalf of a creator for both pending and approved
  // applications; creator self-service reschedule stays restricted to approved slots.
  const allowedStatuses = isInternal ? ['pending', 'approved'] : ['approved'];
  if (!allowedStatuses.includes(currentStatus)) {
    const allowedDesc = isInternal ? 'pending or approved' : 'approved';
    return { success: false, error: `Only ${allowedDesc} slots can be rescheduled. (current status: ${currentRow.status})` };
  }

  const rescheduleReasonCode = String(data.rescheduleReasonCode || '').trim();
  const rescheduleReasonDesc = String(data.rescheduleReasonDesc || '').trim();
  if (!rescheduleReasonCode || !rescheduleReasonDesc) {
    return { success: false, error: 'A reschedule reason is required.' };
  }

  // 3-day rule: >3 days away reschedules instantly; 3 days or less requires internal approval.
  // Internal-initiated reschedules always apply instantly — internal team is already the approver.
  // Same-date reschedules (time-only change) also always apply instantly, regardless of days away.
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const slotDate = new Date(String(currentRow.streamDate) + 'T00:00:00');
  const daysUntilSlot = Math.floor((slotDate - today) / 86400000);
  const sameStartDate = String(data.newDate) === String(currentRow.streamDate);
  const needsApproval = !isInternal && daysUntilSlot <= 3 && !sameStartDate;

  if (needsApproval) {
    const { data: existingPending } = await db.client
      .from('reschedule_history')
      .select('id')
      .eq('creator_application_id', id)
      .eq('status', 'pending')
      .limit(1);
    if (existingPending && existingPending.length) {
      return { success: false, error: 'You already have a pending reschedule request awaiting approval.' };
    }
  }

  const brandApp = await db.findById('brand_applications', currentRow.brandApplicationId);
  const isSellerSite = brandApp && String(brandApp.sellerSiteRequired || '').trim().toLowerCase() === 'true';

  if (isSellerSite) {
    let predefinedSlots = [];
    try { predefinedSlots = JSON.parse(String(brandApp.sellerSiteTimeslots || '[]')); } catch (_) {}
    const matchesSlot = predefinedSlots.some(s => String(s.date) === String(data.newDate) && String(s.startTime) === String(data.newStartTime));
    if (!matchesSlot) return { success: false, error: 'The selected timeslot is not one of the predefined seller site timeslots.' };
    if (!data.newEndTime) {
      const matched = predefinedSlots.find(s => String(s.date) === String(data.newDate) && String(s.startTime) === String(data.newStartTime));
      if (matched) { data.newEndDate = matched.endDate || matched.date; data.newEndTime = matched.endTime || ''; }
    }
  } else {
    const currentMonth = String(currentRow.streamDate).substring(0, 7);
    if (String(data.newDate).substring(0, 7) !== currentMonth) {
      return { success: false, error: 'You can only reschedule within the same month.' };
    }
  }

  if (data.newDate === String(currentRow.streamDate) && data.newStartTime === String(currentRow.streamTime || '')) {
    return { success: false, error: 'The new date and time is the same as the current slot.' };
  }

  const newStart = new Date(data.newDate + 'T' + (data.newStartTime || '00:00'));
  const newEnd   = new Date((data.newEndDate || data.newDate) + 'T' + (data.newEndTime || '00:00'));
  if (newStart.getTime() <= Date.now()) {
    return { success: false, error: 'The new slot must start in the future.' };
  }
  if ((newEnd - newStart) < 2 * 60 * 60 * 1000) {
    return { success: false, error: 'Each stream must be at least 2 hours long.' };
  }

  // Conflict check: other creator apps for same shop, same date range
  const shopId = brandApp ? String(brandApp.shopId || brandApp.brandId || '') : '';
  let baIdsForShop = [String(currentRow.brandApplicationId)];
  if (shopId) {
    const { data: baRows } = await db.client.from('brand_applications').select('id').eq('shop_id', shopId);
    if (baRows && baRows.length) baIdsForShop = baRows.map(r => String(r.id));
  }

  const { data: conflictRows } = await db.client
    .from('creator_applications')
    .select('id, creator_id, stream_date, stream_time, stream_end_date, stream_end_time, status')
    .in('brand_application_id', baIdsForShop)
    .not('status', 'in', '("rejected","cancelled")')
    .neq('id', id);

  const newSlot = { date: data.newDate, startTime: data.newStartTime, endDate: data.newEndDate || data.newDate, endTime: data.newEndTime || '' };
  const slotCapacity = isSellerSite ? 1 : 2;

  const overlappingOtherCreatorIds = new Set(
    (conflictRows || [])
      .filter(r => String(r.creator_id) !== String(currentRow.creatorId) &&
        timeslotsOverlap(newSlot, { date: r.stream_date, startTime: r.stream_time, endDate: r.stream_end_date, endTime: r.stream_end_time }))
      .map(r => r.creator_id)
  );
  if (overlappingOtherCreatorIds.size >= slotCapacity) {
    return { success: false, error: 'This timeslot is already fully booked. Please pick a different time.' };
  }

  // Self-conflict: same creator cannot reschedule to a slot they already have
  for (const r of (conflictRows || [])) {
    if (String(r.creator_id) === String(currentRow.creatorId) &&
        timeslotsOverlap(newSlot, { date: r.stream_date, startTime: r.stream_time, endDate: r.stream_end_date, endTime: r.stream_end_time })) {
      return { success: false, error: 'You already have another stream scheduled at the same time.' };
    }
  }

  const oldDate = currentRow.streamDate;
  const oldStartTime = currentRow.streamTime;
  const oldEndDate = currentRow.streamEndDate;
  const oldEndTime = currentRow.streamEndTime;

  const newStreamDate = data.newDate;
  const newStreamTime = data.newStartTime || '';
  const newStreamEndDate = data.newEndDate || data.newDate;
  const newStreamEndTime = data.newEndTime || '';

  if (needsApproval) {
    await db.insert('reschedule_history', {
      creatorApplicationId: id,
      oldStreamDate: oldDate,
      oldStreamTime: oldStartTime,
      oldStreamEndDate: oldEndDate,
      oldStreamEndTime: oldEndTime,
      newStreamDate,
      newStreamTime,
      newStreamEndDate,
      newStreamEndTime,
      rescheduleReasonCode,
      rescheduleReasonDesc,
      rescheduledAt: new Date().toISOString(),
      status: 'pending',
    });
    return { success: true, pendingApproval: true };
  }

  const updates = {
    streamDate: newStreamDate,
    streamTime: newStreamTime,
    streamEndDate: newStreamEndDate,
    streamEndTime: newStreamEndTime,
  };
  await db.updateById('creator_applications', id, updates);

  await db.insert('reschedule_history', {
    creatorApplicationId: id,
    oldStreamDate: oldDate,
    oldStreamTime: oldStartTime,
    oldStreamEndDate: oldEndDate,
    oldStreamEndTime: oldEndTime,
    newStreamDate: updates.streamDate,
    newStreamTime: updates.streamTime,
    newStreamEndDate: updates.streamEndDate,
    newStreamEndTime: updates.streamEndTime,
    rescheduleReasonCode,
    rescheduleReasonDesc,
    rescheduledAt: new Date().toISOString(),
    status: 'approved',
  });

  const updatedRow = Object.assign({}, currentRow, updates);

  // Email + Telegram notifications
  sendEmailNotification_SlotRescheduled(updatedRow, oldDate, oldStartTime, oldEndDate, oldEndTime, brandApp).catch(console.error);
  sendRescheduleEmailToInternalTeam(updatedRow, oldDate, oldStartTime, oldEndDate, oldEndTime, brandApp).catch(console.error);
  // Skip the Telegram reschedule notification if this application is still pending internal
  // approval — the creator will get a Telegram notification anyway when it's approved.
  if (currentStatus !== 'pending') {
    const chatId = await getTelegramChatId(currentRow.telegram);
    if (chatId) {
      sendRescheduledApprovalNotification(updatedRow, chatId, oldDate, oldStartTime, oldEndDate, oldEndTime).catch(console.error);
    }
  }

  return { success: true };
}

// ─── approveRescheduleRequest / rejectRescheduleRequest ──────────────────────

async function approveRescheduleRequest(historyId, force) {
  const historyRow = await db.findById('reschedule_history', historyId);
  if (!historyRow) return { success: false, error: 'Reschedule request not found.' };
  if (String(historyRow.status) !== 'pending') {
    return { success: false, error: 'This request has already been resolved.' };
  }

  const currentRow = await db.findById('creator_applications', historyRow.creatorApplicationId);
  if (!currentRow) return { success: false, error: 'Creator application not found.' };

  const brandApp = await db.findById('brand_applications', currentRow.brandApplicationId);
  const isSellerSite = brandApp && String(brandApp.sellerSiteRequired || '').trim().toLowerCase() === 'true';

  const shopId = brandApp ? String(brandApp.shopId || brandApp.brandId || '') : '';
  let baIdsForShop = [String(currentRow.brandApplicationId)];
  if (shopId) {
    const { data: baRows } = await db.client.from('brand_applications').select('id').eq('shop_id', shopId);
    if (baRows && baRows.length) baIdsForShop = baRows.map(r => String(r.id));
  }

  const { data: conflictRows } = await db.client
    .from('creator_applications')
    .select('id, creator_id, stream_date, stream_time, stream_end_date, stream_end_time, status')
    .in('brand_application_id', baIdsForShop)
    .not('status', 'in', '("rejected","cancelled")')
    .neq('id', currentRow.id);

  const newSlot = {
    date: historyRow.newStreamDate,
    startTime: historyRow.newStreamTime,
    endDate: historyRow.newStreamEndDate || historyRow.newStreamDate,
    endTime: historyRow.newStreamEndTime || '',
  };
  const slotCapacity = isSellerSite ? 1 : 2;

  const overlappingOtherCreatorIds = new Set(
    (conflictRows || [])
      .filter(r => String(r.creator_id) !== String(currentRow.creatorId) &&
        timeslotsOverlap(newSlot, { date: r.stream_date, startTime: r.stream_time, endDate: r.stream_end_date, endTime: r.stream_end_time }))
      .map(r => r.creator_id)
  );

  if (overlappingOtherCreatorIds.size >= slotCapacity && !force) {
    return { success: false, conflict: true, error: 'This timeslot has since been booked by another creator. You can approve anyway (double-book) or reject this request.' };
  }

  const newStartTs = new Date(String(historyRow.newStreamDate) + 'T' + String(historyRow.newStreamTime || '00:00'));
  if (newStartTs.getTime() <= Date.now()) {
    return { success: false, error: 'The requested slot has already passed. Please reject this request so the creator can resubmit.' };
  }

  const updates = {
    streamDate: historyRow.newStreamDate,
    streamTime: historyRow.newStreamTime || '',
    streamEndDate: historyRow.newStreamEndDate || historyRow.newStreamDate,
    streamEndTime: historyRow.newStreamEndTime || '',
  };
  await db.updateById('creator_applications', currentRow.id, updates);
  await db.updateById('reschedule_history', historyId, { status: 'approved', respondedAt: new Date().toISOString() });

  const updatedRow = Object.assign({}, currentRow, updates);

  sendEmailNotification_SlotRescheduled(updatedRow, historyRow.oldStreamDate, historyRow.oldStreamTime, historyRow.oldStreamEndDate, historyRow.oldStreamEndTime, brandApp).catch(console.error);
  sendRescheduleEmailToInternalTeam(updatedRow, historyRow.oldStreamDate, historyRow.oldStreamTime, historyRow.oldStreamEndDate, historyRow.oldStreamEndTime, brandApp).catch(console.error);
  const chatId = await getTelegramChatId(currentRow.telegram);
  if (chatId) {
    sendRescheduledApprovalNotification(updatedRow, chatId, historyRow.oldStreamDate, historyRow.oldStreamTime, historyRow.oldStreamEndDate, historyRow.oldStreamEndTime).catch(console.error);
  }

  return { success: true };
}

async function rejectRescheduleRequest(historyId, reason) {
  const historyRow = await db.findById('reschedule_history', historyId);
  if (!historyRow) return { success: false, error: 'Reschedule request not found.' };
  if (String(historyRow.status) !== 'pending') {
    return { success: false, error: 'This request has already been resolved.' };
  }

  const rejectionReason = String(reason || '').trim();
  if (!rejectionReason) return { success: false, error: 'A rejection reason is required.' };

  await db.updateById('reschedule_history', historyId, {
    status: 'rejected',
    rejectionReason,
    respondedAt: new Date().toISOString(),
  });

  const currentRow = await db.findById('creator_applications', historyRow.creatorApplicationId);
  if (currentRow) {
    const chatId = await getTelegramChatId(currentRow.telegram);
    if (chatId) {
      sendRescheduleRejectionNotification(currentRow, historyRow, rejectionReason).catch(console.error);
    }
  }

  return { success: true };
}

// ─── bulkApproveBrandApplications ────────────────────────────────────────────

async function bulkApproveBrandApplications(ids) {
  const approvedAt = new Date().toISOString();
  const failed = [];
  let approved = 0;
  for (const id of ids) {
    const result = await updateBrandApplication(id, { status: 'approved', approvedAt });
    if (result.success) {
      approved++;
    } else {
      failed.push({ id, error: result.error });
    }
  }
  return { success: true, approved, failed };
}

// ─── bulkRejectBrandApplications ─────────────────────────────────────────────

async function bulkRejectBrandApplications(ids, reason) {
  const rejectionReason = String(reason || '').trim();
  if (!rejectionReason) return { success: false, error: 'A rejection reason is required.' };
  const rejectedAt = new Date().toISOString();
  const failed = [];
  let rejected = 0;
  for (const id of ids) {
    const result = await updateBrandApplication(id, { status: 'rejected', rejectedAt, rejectionReason });
    if (result.success) {
      rejected++;
    } else {
      failed.push({ id, error: result.error });
    }
  }
  return { success: true, rejected, failed };
}

// ─── bulkPauseBrandApplications ──────────────────────────────────────────────

async function bulkPauseBrandApplications(ids, pause) {
  const failed = [];
  let updated = 0;
  for (const id of ids) {
    try {
      await db.updateById('brand_applications', id, { isPaused: String(pause) });
      updated++;
    } catch (e) {
      failed.push({ id, error: e.message });
    }
  }
  return { success: true, updated, failed };
}

// ─── bulkApproveCreatorApplications ──────────────────────────────────────────

async function bulkApproveCreatorApplications(ids) {
  const approvedAt = new Date().toISOString();
  const failed = [];
  let approved = 0;
  for (const id of ids) {
    const result = await updateCreatorApplication(id, { status: 'approved', approvedAt });
    if (result.success) {
      approved++;
    } else {
      failed.push({ id, error: result.error });
    }
  }
  return { success: true, approved, failed };
}

// ─── bulkRejectCreatorApplications ───────────────────────────────────────────

async function bulkRejectCreatorApplications(ids, reason) {
  const rejectionReason = String(reason || '').trim();
  if (!rejectionReason) return { success: false, error: 'A rejection reason is required.' };
  const rejectedAt = new Date().toISOString();
  const failed = [];
  let rejected = 0;
  for (const id of ids) {
    const result = await updateCreatorApplication(id, { status: 'rejected', rejectedAt, rejectionReason });
    if (result.success) {
      rejected++;
    } else {
      failed.push({ id, error: result.error });
    }
  }
  return { success: true, rejected, failed };
}

// ─── Auth / Login ─────────────────────────────────────────────────────────────

async function validateBrandLogin(shopId, shopName) {
  const sellers = await db.all('sellers');
  const byId = sellers.find(s => String(s.id) === String(shopId));
  if (byId) {
    if (String(byId.name).toLowerCase() === String(shopName).toLowerCase()) {
      const { pinHash, pinSalt, ...safeSeller } = byId;
      return { success: true, exists: true, seller: safeSeller, pinSet: !!pinHash };
    }
    return { success: false, error: 'Shop Name does not match the registered Shop ID. Please check your credentials.' };
  }
  const byName = sellers.find(s => String(s.name).toLowerCase() === String(shopName).toLowerCase());
  if (byName) return { success: false, error: 'This Shop Name is already registered under a different Shop ID. Please check your credentials.' };
  return { success: true, exists: false };
}

async function validateCreatorLogin(affiliateId, phone) {
  // Gate check — also pull the authoritative username from managed_affiliates
  const { data: managedRows } = await db.client.from('managed_affiliates').select('affiliate_id, affiliate_name').eq('affiliate_id', String(affiliateId).trim().toLowerCase());
  if (!managedRows || managedRows.length === 0) {
    return { success: false, error: 'Login Unavailable. Please contact Shopee Livestream Talent Management PIC - ' + (process.env.FALLBACK_PIC_NUMBER || '+65 9456 8465') + ' if you have any questions.' };
  }

  const managedName = String(managedRows[0].affiliate_name || '').trim();
  if (!managedName) {
    return { success: false, error: 'Your account is not fully set up yet. Please contact Shopee Livestream Talent Management PIC - ' + (process.env.FALLBACK_PIC_NUMBER || '+65 9456 8465') + '.' };
  }

  const affiliates = await db.all('affiliates');
  const byId = affiliates.find(a => String(a.id).toLowerCase() === String(affiliateId).toLowerCase());

  if (byId) {
    if (String(byId.phone) !== String(phone)) {
      return { success: false, error: 'Phone Number does not match the registered Affiliate ID.' };
    }
    // Sync name from managed_affiliates if it has changed, cascade to all creator applications
    if (String(byId.name) !== managedName) {
      await db.updateById('affiliates', byId.id, { name: managedName });
      await db.client.from('creator_applications').update({ creator_name: managedName, affiliate_username: managedName }).eq('creator_id', String(byId.id));
      byId.name = managedName;
    }
    const { pinHash, pinSalt, ...safeAffiliate } = byId;
    return { success: true, exists: true, affiliate: safeAffiliate, managedName, pinSet: !!pinHash };
  }

  return { success: true, exists: false, managedName };
}

async function validateInternalLogin(password, email) {
  if (String(password) !== INTERNAL_PASSWORD) return { success: false, error: 'Incorrect password. Please try again.' };
  if (!email || !String(email).trim()) return { success: false, error: 'Please enter your email.' };
  const emailStr = String(email).trim().toLowerCase();
  const { data } = await db.client.from('internal_team').select('id, email').ilike('email', emailStr).maybeSingle();
  if (data) {
    const token = await createSession('internal', emailStr);
    return { success: true, member: { id: data.id, email: emailStr }, token };
  }
  return { success: false, error: 'Email not registered. Please contact an administrator.' };
}

// ─── PIN management ───────────────────────────────────────────────────────────

async function setPin(userId, userType, pin) {
  if (!/^\d{6}$/.test(String(pin))) return { success: false, error: 'PIN must be exactly 6 digits' };
  const table = userType === 'brand' ? 'sellers' : 'affiliates';
  const user = await db.findById(table, userId);
  if (!user) return { success: false, error: 'Account not found' };
  // First-time setup only — this has no caller identity check, so allowing it to overwrite an
  // existing PIN would let anyone silently take over any account that already has one set.
  // Changing an existing PIN must go through changePin, which verifies the current PIN first.
  if (user.pinHash) return { success: false, error: 'A PIN is already set for this account. Use "Change PIN" instead.' };
  const salt = randomUUID();
  const hash = hashPin(salt, String(pin));
  await db.updateById(table, userId, { pinSalt: salt, pinHash: hash });
  return { success: true };
}

async function validatePin(userId, userType, pin) {
  const table = userType === 'brand' ? 'sellers' : 'affiliates';
  const user = await db.findById(table, userId);
  if (!user) return { success: false, error: 'User not found' };
  if (!user.pinHash) return { success: false, error: 'No PIN set' };
  const hash = hashPin(String(user.pinSalt), String(pin));
  const valid = hash === String(user.pinHash);
  if (!valid) return { success: true, valid: false };
  const token = await createSession(userType === 'brand' ? 'brand' : 'creator', userId);
  return { success: true, valid: true, token };
}

async function changePin(userId, userType, currentPin, newPin) {
  if (!/^\d{6}$/.test(String(newPin))) return { success: false, error: 'New PIN must be exactly 6 digits' };
  const table = userType === 'brand' ? 'sellers' : 'affiliates';
  const user = await db.findById(table, userId);
  if (!user) return { success: false, error: 'User not found' };
  if (!user.pinHash) return { success: false, error: 'No PIN set for this account' };
  if (hashPin(String(user.pinSalt), String(currentPin)) !== String(user.pinHash)) return { success: false, error: 'Current PIN is incorrect' };
  const newSalt = randomUUID();
  await db.updateById(table, userId, { pinSalt: newSalt, pinHash: hashPin(newSalt, String(newPin)) });
  return { success: true };
}

async function adminResetPin(userId, userType) {
  const table = userType === 'brand' ? 'sellers' : 'affiliates';
  await db.updateById(table, userId, { pinSalt: '', pinHash: '' });
  return { success: true };
}

// ─── Profile updates ──────────────────────────────────────────────────────────

async function updateSellerProfile(shopId, data) {
  const updates = {};
  if (data.name)                     updates.name = data.name;
  if (data.siteAddress !== undefined) updates.siteAddress = data.siteAddress;
  if (data.sitePostalCode !== undefined) updates.sitePostalCode = data.sitePostalCode;

  const seller = await db.findById('sellers', shopId);
  if (!seller) return { success: false, error: 'Seller not found' };

  await db.updateById('sellers', shopId, updates);

  if (data.name) {
    // Cascade name to brand_applications
    await db.client
      .from('brand_applications')
      .update({ brand_name: data.name, shop_name: data.name })
      .eq('brand_id', String(shopId));

    // Cascade name to creator_applications via brand_application_id
    const { data: baRows } = await db.client.from('brand_applications').select('id').eq('brand_id', String(shopId));
    if (baRows && baRows.length) {
      const ids = baRows.map(r => r.id);
      await db.client.from('creator_applications').update({ brand_name: data.name, shop_name: data.name }).in('brand_application_id', ids);
    }
  }

  return { success: true };
}

async function updateAffiliateProfile(affiliateId, data) {
  const affiliates = await db.all('affiliates');
  const current = affiliates.find(a => String(a.id) === String(affiliateId));
  if (!current) return { success: false, error: 'Affiliate not found' };

  if (data.name && String(data.name).toLowerCase() !== String(current.name).toLowerCase()) {
    const dup = affiliates.find(a => String(a.id) !== String(affiliateId) && String(a.name).toLowerCase() === String(data.name).toLowerCase());
    if (dup) return { success: false, error: 'Another creator already uses this username. Please choose a different one.' };
  }
  if (data.id && String(data.id).toLowerCase() !== String(affiliateId).toLowerCase()) {
    const dupId = affiliates.find(a => String(a.id).toLowerCase() === String(data.id).toLowerCase());
    if (dupId) return { success: false, error: 'Another creator is already registered with this Affiliate ID.' };
  }

  const affUpdates = {};
  if (data.id !== undefined)                    affUpdates.id = data.id;
  if (data.name !== undefined)                  affUpdates.name = data.name;
  if (data.phone !== undefined)                 affUpdates.phone = data.phone;
  if (data.shippingAddress !== undefined)       affUpdates.shippingAddress = data.shippingAddress;
  if (data.shippingPostalCode !== undefined)    affUpdates.shippingPostalCode = data.shippingPostalCode;
  if (data.deliveryInstructions !== undefined)  affUpdates.deliveryInstructions = data.deliveryInstructions;
  if (data.shippingRecipientName !== undefined) affUpdates.shippingRecipientName = data.shippingRecipientName;
  if (data.telegram !== undefined && data.telegram !== '') affUpdates.telegram = data.telegram;

  await db.updateById('affiliates', affiliateId, affUpdates);

  // Cascade to creator_applications
  const caUpdates = {};
  if (data.id !== undefined)              caUpdates.creator_id = data.id;
  if (data.name !== undefined)            caUpdates.creator_name = data.name;
  if (data.phone !== undefined)           caUpdates.phone = data.phone;
  if (data.shippingAddress !== undefined) caUpdates.shipping_address = data.shippingAddress;
  if (data.shippingPostalCode !== undefined) caUpdates.shipping_postal_code = data.shippingPostalCode;
  if (data.telegram !== undefined && data.telegram !== '') caUpdates.telegram = data.telegram;
  if (Object.keys(caUpdates).length) {
    await db.client.from('creator_applications').update(caUpdates).eq('creator_id', String(affiliateId));
  }

  // Rename telegram_users row if username changed (keeps chatId intact)
  if (data.telegram !== undefined && data.telegram !== '') {
    const oldClean = String(current.telegram || '').replace('@', '').toLowerCase();
    const newClean = String(data.telegram).replace('@', '').toLowerCase();
    if (oldClean && oldClean !== newClean) {
      await db.client.from('telegram_users').update({ username: newClean }).eq('username', oldClean);
    }
  }

  return { success: true };
}

// ─── File upload (Supabase Storage) ──────────────────────────────────────────

async function uploadBriefFile(fileName, base64Data, mimeType) {
  try {
    const gasUrl = process.env.GAS_URL;
    if (!gasUrl) return { success: false, error: 'GAS_URL not configured' };
    const response = await fetch(gasUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ action: 'uploadBrief', fileName, fileData: base64Data, mimeType }),
      redirect: 'follow',
    });
    const text = await response.text();
    let data;
    try { data = JSON.parse(text); } catch (e) { return { success: false, error: 'Non-JSON response from GAS: ' + text.substring(0, 200) }; }
    if (data && data.success) return { success: true, fileUrl: data.fileUrl };
    return { success: false, error: (data && data.error) || 'Upload failed' };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

// ─── Telegram webhook handler ─────────────────────────────────────────────────

async function handleTelegramUpdate(update) {
  if (update.callback_query) {
    await handleTelegramCallback(update.callback_query);
    return;
  }
  if (update.message && update.message.text) {
    const msg = update.message;
    const chatId = msg.chat.id;
    const text = msg.text.trim();
    const username = (msg.from.username || '').toLowerCase();

    if (text === '/start') {
      const existing = await getTelegramChatId(username);
      if (existing === String(chatId)) return;
      await saveTelegramUser(username, chatId);
      await telegramSend('sendMessage', {
        chat_id: String(chatId),
        text: '✅ Welcome to Shopee Live Creator Match!\n\nYour Telegram is now linked. You will receive notifications here when your applications are approved.\n\nNo further action needed — just keep this chat open.',
      });
      return;
    }
    await telegramSend('sendMessage', {
      chat_id: chatId,
      text: 'Hi! I only send notifications here. Please log in to the Shopee Live Creator Match app to manage your applications.',
    });
  }
}

async function handleTelegramCallback(callback) {
  const data = callback.data;
  const chatId = callback.message.chat.id;

  if (data && data.startsWith('confirm_')) {
    await telegramSend('answerCallbackQuery', { callback_query_id: callback.id, text: 'Your slot has already been confirmed by Shopee — no action needed!', show_alert: true });
  }
  if (data && data.startsWith('reject_')) {
    await telegramSend('answerCallbackQuery', { callback_query_id: callback.id, text: 'Rejection is no longer available. Please use the Shopee Live Creator Match app to reschedule if needed.', show_alert: true });
  }

  if (data && data.startsWith('sample_received_') && !data.startsWith('sample_received_undo_')) {
    await telegramSend('answerCallbackQuery', { callback_query_id: callback.id, text: '' });

    const rowId = data.substring(16);
    const row = await db.findById('creator_applications', rowId);
    if (!row) {
      await telegramSend('sendMessage', { chat_id: chatId, text: '⚠️ Record not found.' });
      return;
    }

    if (!row.sampleSentAt) {
      await telegramSend('editMessageReplyMarkup', { chat_id: chatId, message_id: callback.message.message_id, reply_markup: JSON.stringify({ inline_keyboard: [] }) });
      await telegramSend('sendMessage', { chat_id: chatId, text: '⚠️ This notification is outdated — the sample dispatch was cancelled. You will be notified again once samples are on the way.' });
      return;
    }

    if (row.sampleReceivedAt) {
      await telegramSend('sendMessage', { chat_id: chatId, text: 'ℹ️ You have already confirmed receipt of these samples.' });
      return;
    }

    const receivedAt = new Date().toISOString();
    const confirmedDateStr = new Date().toLocaleDateString('en-SG');

    await telegramSend('editMessageText', {
      chat_id: chatId,
      message_id: callback.message.message_id,
      text: callback.message.text + '\n\n✅ SAMPLES RECEIVED — ' + confirmedDateStr + '\n\nTo undo this, please log in to the app.',
      reply_markup: JSON.stringify({ inline_keyboard: [] }),
    });

    await db.updateById('creator_applications', rowId, { sampleReceivedAt: receivedAt });
  }
}

// ─── Email notification functions ─────────────────────────────────────────────

async function getInternalTeamEmails() {
  const { data } = await db.client.from('internal_team').select('email').eq('send_notif', true);
  return (data || []).map(r => r.email).filter(Boolean);
}

// ─── Email Helper (delegates to Google Apps Script) ──────────────────────

const sendEmailViaGAS = async (to, subject, body, cc = null, htmlBody = null) => {
  try {
    const gasUrl = process.env.GAS_URL;
    if (!gasUrl) {
      console.error('[sendEmailViaGAS] GAS_URL not configured');
      return false;
    }
    const payload = { action: 'sendEmail', to, subject, body, cc };
    if (htmlBody) {
      payload.htmlBody = htmlBody;
    }
    const response = await fetch(gasUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify(payload)
    });
    const result = await response.json();
    if (!result.success) {
      console.error('[sendEmailViaGAS] GAS returned error:', result.error);
    }
    return result.success !== false;
  } catch (err) {
    console.error('[sendEmailViaGAS] Error:', err.message);
    return false;
  }
};

async function sendEmailToSeller_BrandAppApproved(app) {
  if (!app.sellerPicEmail) return;
  const subject = '[Shopee Live Creator Match] Your Application Has Been Approved!';
  const body = 'Hello, ' + (app.shopName || app.brandName) + '!\n\n'
    + 'Great news! Your brand\'s livestream application has been approved!\n\n'
    + 'Stream month: ' + (app.month || '') + '\n'
    + 'Streams Requested: ' + (app.streamCount || '') + '\n\n'
    + 'Creators can now apply to stream for your brand.\n'
    + 'Please note that this does not guarantee that all slots will be taken.\n\n'
    + 'Next steps:\n'
    + '1) You will be notified when a creator confirms a slot.\n'
    + '2) Once confirmed, please ensure that products are sent to the matched creators and AMS commissions have been set up!\n\n'
    + 'Thank you for using Shopee Live Creator Match!\n\n'
    + 'Best regards,\n'
    + 'Shopee Live Team\n\n'
    + '*This email was automatically generated. Please do not reply.';
  const rmEmail = await getRmEmail(app.shopId || app.brandId);
  await sendEmail(app.sellerPicEmail, subject, body, { cc: rmEmail || undefined });
}

async function sendRejectionEmailToBrandApp(app, reason) {
  if (!app.sellerPicEmail) return;
  const contactString = await getInternalPicContactString();
  const subject = '[Shopee Live Creator Match] Brand Application Rejected — ' + (app.shopName || app.brandName || '');
  const appUrl = 'https://creatormatch.shopeelivesg.com/';
  const body = 'Hello, ' + (app.shopName || app.brandName || '') + '!\n\n'
    + 'Unfortunately, your brand\'s livestream application has been rejected by Shopee for the following reason:\n\n'
    + 'Stream month: ' + (app.month || '') + '\n'
    + 'Reason: ' + (reason || '') + '\n\n'
    + 'If the issue is able to be resolved, we encourage you to re-apply.\n\n'
    + 'We apologise for the inconvenience. If you have any questions, please contact ' + contactString + '\n\n'
    + 'Thank you for using Shopee Live Creator Match!\n\n'
    + 'Best regards,\n'
    + 'Shopee Live Team\n\n'
    + '*This email was automatically generated. Please do not reply.';
  const htmlBody = '<p>Hello, ' + (app.shopName || app.brandName || '') + '!</p>\n\n'
    + '<p>Unfortunately, your brand\'s livestream application has been rejected by Shopee for the following reason:</p>\n\n'
    + '<p><strong>Stream month:</strong> ' + (app.month || '') + '<br/>'
    + '<strong>Reason:</strong> ' + (reason || '') + '</p>\n\n'
    + '<p>If the issue is able to be resolved, we encourage you to <a href="' + appUrl + '">re-apply here</a>.</p>\n\n'
    + '<p>We apologise for the inconvenience. If you have any questions, please contact ' + contactString + '</p>\n\n'
    + '<p>Thank you for using Shopee Live Creator Match!</p>\n\n'
    + '<p>Best regards,<br/>Shopee Live Team</p>\n\n'
    + '<p><em>*This email was automatically generated. Please do not reply.</em></p>';
  const rmEmail = await getRmEmail(app.shopId || app.brandId);
  await sendEmail(app.sellerPicEmail, subject, body, { cc: rmEmail || undefined, html: htmlBody });
}

async function sendCancellationEmail_BrandApp(app, reason) {
  if (!app.sellerPicEmail) return;
  const contactString = await getInternalPicContactString();
  const subject = '[Shopee Live Creator Match] Brand Application Cancelled — ' + (app.shopName || app.brandName || '');
  const body = 'Hello, ' + (app.shopName || app.brandName || '') + '!\n\n'
    + 'Unfortunately, your brand\'s livestream application has been cancelled by Shopee for the following reason:\n\n'
    + 'Stream month: ' + (app.month || '') + '\n'
    + 'Reason: ' + (reason || '') + '\n\n'
    + 'We apologise for the inconvenience. If you have any questions, please contact ' + contactString + '\n\n'
    + 'Thank you for using Shopee Live Creator Match!\n\n'
    + 'Best regards,\n'
    + 'Shopee Live Team\n\n'
    + '*This email was automatically generated. Please do not reply.';
  const rmEmail = await getRmEmail(app.shopId || app.brandId);
  await sendEmail(app.sellerPicEmail, subject, body, { cc: rmEmail || undefined });
}

async function sendCancellationEmail_CreatorApp(creatorApp, brandApp, reason) {
  if (!brandApp || !brandApp.sellerPicEmail) return;
  const contactString = await getInternalPicContactString();
  const slotText = (creatorApp.streamDate || '') + (creatorApp.streamTime ? ' ' + creatorApp.streamTime : '') + (creatorApp.streamEndTime ? ' - ' + creatorApp.streamEndTime : '');
  const subject = '[Shopee Live Creator Match] Creator Stream Cancelled - ' + (creatorApp.affiliateUsername || creatorApp.creatorName || '');
  const body = 'Hello, ' + (brandApp.shopName || brandApp.brandName || '') + '!\n\n'
    + 'Unfortunately, your brand\'s livestream has been cancelled by Shopee for the following reason:\n\n'
    + 'Creator: ' + (creatorApp.affiliateUsername || creatorApp.creatorName || '') + '\n'
    + 'Slot: ' + slotText + '\n'
    + 'Reason: ' + (reason || '') + '\n\n'
    + 'We apologise for the inconvenience. If you have any questions, please contact ' + contactString + '\n\n'
    + 'Thank you for using Shopee Live Creator Match!\n\n'
    + 'Best regards,\n'
    + 'Shopee Live Team\n\n'
    + '*This email was automatically generated. Please do not reply.';
  const rmEmail = await getRmEmail(brandApp.shopId || brandApp.brandId);
  await sendEmail(brandApp.sellerPicEmail, subject, body, { cc: rmEmail || undefined });
}

async function sendEmailToSeller_CreatorConfirmed(creatorApp) {
  const brandApp = await db.findById('brand_applications', creatorApp.brandApplicationId);
  if (!brandApp || !brandApp.sellerPicEmail) return;
  const slotText = (creatorApp.streamDate || '') + (creatorApp.streamTime ? ' ' + creatorApp.streamTime : '') + (creatorApp.streamEndTime ? ' – ' + creatorApp.streamEndTime : '');
  const appUrl = 'https://creatormatch.shopeelivesg.com/';
  const subject = '[Shopee Live Creator Match] Creator Approved - ' + (creatorApp.affiliateUsername || creatorApp.creatorName || '');
  const body = 'Hello, ' + (brandApp.shopName || brandApp.brandName || '') + '!\n\n'
    + 'A creator has been approved and confirmed for a livestream slot.\n\n'
    + 'Creator: ' + (creatorApp.affiliateUsername || '') + '\n'
    + 'Telegram: ' + (creatorApp.telegram || '') + '\n'
    + 'Phone: ' + (creatorApp.phone || '') + '\n'
    + 'Slot: ' + slotText + '\n'
    + 'Shipping Recipient Name: ' + (creatorApp.shippingRecipientName || '') + '\n'
    + 'Shipping Address: ' + (creatorApp.shippingAddress || '') + (creatorApp.shippingPostalCode ? ', S' + creatorApp.shippingPostalCode : '') + '\n'
    + (creatorApp.deliveryInstructions ? 'Delivery Instructions: ' + creatorApp.deliveryInstructions + '\n' : '')
    + '\nPlease coordinate with the creator for product sample delivery and input the delivery tracking number/link in the Shopee Live Creator Portal.\n\n'
    + 'Thank you for using Shopee Live Creator Match!\n\n'
    + 'Best regards,\n'
    + 'Shopee Live Team\n\n'
    + '*This email was automatically generated. Please do not reply.';
  const htmlBody = '<p>Hello, ' + (brandApp.shopName || brandApp.brandName || '') + '!</p>\n\n'
    + '<p>A creator has been approved and confirmed for a livestream slot.</p>\n\n'
    + '<p><strong>Creator:</strong> ' + (creatorApp.affiliateUsername || '') + '<br/>'
    + '<strong>Telegram:</strong> ' + (creatorApp.telegram || '') + '<br/>'
    + '<strong>Phone:</strong> ' + (creatorApp.phone || '') + '<br/>'
    + '<strong>Slot:</strong> ' + slotText + '<br/>'
    + '<strong>Shipping Recipient Name:</strong> ' + (creatorApp.shippingRecipientName || '') + '<br/>'
    + '<strong>Shipping Address:</strong> ' + (creatorApp.shippingAddress || '') + (creatorApp.shippingPostalCode ? ', S' + creatorApp.shippingPostalCode : '') + '<br/>'
    + (creatorApp.deliveryInstructions ? '<strong>Delivery Instructions:</strong> ' + creatorApp.deliveryInstructions + '<br/>' : '')
    + '</p>\n\n'
    + '<p>Please coordinate with the creator for product sample delivery and input the delivery tracking number/link in the <a href="' + appUrl + '">Shopee Live Creator Portal</a>.</p>\n\n'
    + '<p>Thank you for using Shopee Live Creator Match!</p>\n\n'
    + '<p>Best regards,<br/>Shopee Live Team</p>\n\n'
    + '<p><em>*This email was automatically generated. Please do not reply.</em></p>';
  const rmEmail = await getRmEmail(brandApp.shopId || brandApp.brandId);
  await sendEmail(brandApp.sellerPicEmail, subject, body, { cc: rmEmail || undefined, html: htmlBody });
}

async function sendEmailNotification_SlotRescheduled(creatorApp, oldDate, oldStartTime, oldEndDate, oldEndTime, brandApp) {
  if (!brandApp || !brandApp.sellerPicEmail) return;
  const oldSlotText = oldDate + (oldStartTime ? ' ' + oldStartTime : '') + (oldEndTime ? ' - ' + oldEndTime : '');
  const newSlotText = (creatorApp.streamDate || '') + (creatorApp.streamTime ? ' ' + creatorApp.streamTime : '') + (creatorApp.streamEndTime ? ' - ' + creatorApp.streamEndTime : '');
  const subject = '[Shopee Live Creator Match] Slot Rescheduled - ' + (creatorApp.affiliateUsername || creatorApp.creatorName || '');
  const body = 'Hello, ' + (brandApp.shopName || brandApp.brandName || '') + '!\n\n'
    + 'A creator has rescheduled their livestream slot for your brand.\n'
    + 'Please take note of the new date below and ensure product samples have been delivered and AMS commissions are set up accordingly.\n\n'
    + 'Creator: ' + (creatorApp.affiliateUsername || creatorApp.creatorName || '') + '\n'
    + 'Old Slot: ' + oldSlotText + '\n'
    + 'New Slot: ' + newSlotText + '\n\n'
    + 'We apologise for the inconvenience.\n\n'
    + 'Thank you for using Shopee Live Creator Match!\n\n'
    + 'Best regards,\n'
    + 'Shopee Live Team\n\n'
    + '*This email was automatically generated. Please do not reply.';
  const rmEmail = await getRmEmail(brandApp.shopId || brandApp.brandId);
  await sendEmail(brandApp.sellerPicEmail, subject, body, { cc: rmEmail || undefined });
}

async function sendRescheduleEmailToInternalTeam(creatorApp, oldDate, oldStartTime, oldEndDate, oldEndTime, brandApp) {
  const emails = await getInternalTeamEmails();
  if (!emails.length) return;
  const oldSlotText = oldDate + (oldStartTime ? ' ' + oldStartTime : '') + (oldEndTime ? ' – ' + oldEndTime : '');
  const newSlotText = (creatorApp.streamDate || '') + (creatorApp.streamTime ? ' ' + creatorApp.streamTime : '') + (creatorApp.streamEndTime ? ' – ' + creatorApp.streamEndTime : '');
  const subject = '[Shopee Live Creator Match] Slot Rescheduled — ' + (creatorApp.affiliateUsername || creatorApp.creatorName || '') + ' / ' + (brandApp?.shopName || brandApp?.brandName || creatorApp.brandName || '');
  const body = 'FYI — a creator has rescheduled their livestream slot.\n\n'
    + 'Creator: ' + (creatorApp.affiliateUsername || creatorApp.creatorName || '') + '\n'
    + 'Brand: ' + (brandApp?.shopName || brandApp?.brandName || creatorApp.brandName || '') + '\n'
    + 'Old Slot: ' + oldSlotText + '\n'
    + 'New Slot: ' + newSlotText + '\n\n'
    + '*This email was automatically generated. Please do not reply.';
  const [to, ...rest] = emails;
  const cc = rest.length ? rest.join(',') : undefined;
  await sendEmail(to, subject, body, { cc });
}

// ─── Helper ───────────────────────────────────────────────────────────────────

function snakeToCamelObj(row) {
  const obj = {};
  for (const [k, v] of Object.entries(row || {})) {
    obj[k.replace(/_([a-z])/g, (_, c) => c.toUpperCase())] = v;
  }
  return obj;
}

async function getSyncAlertTelegramUsername() {
  try {
    const { data } = await supabase
      .from('business_mapping_values')
      .select('code')
      .eq('type', 'SyncAlertsPIC')
      .eq('active', 'ACTIVE')
      .single();
    return data?.code || null;
  } catch (err) {
    console.warn('[getSyncAlertTelegramUsername] Could not fetch config:', err.message);
    return null;
  }
}

// Public, unauthenticated — read by the login/landing page before any login attempt
async function getLoginBanner() {
  try {
    const { data } = await supabase
      .from('business_mapping_values')
      .select('description')
      .eq('type', 'LoginBanner')
      .eq('active', 'ACTIVE')
      .limit(1);
    return data?.[0]?.description ? { message: data[0].description } : null;
  } catch (err) {
    console.warn('[getLoginBanner] Could not fetch banner:', err.message);
    return null;
  }
}

// ─── Sync Managed Data from GAS ────────────────────────────────────────────────

async function syncManagedData() {
  try {
    const GAS_URL = process.env.GAS_URL;
    if (!GAS_URL) throw new Error('GAS_URL not configured');

    console.log('[syncManagedData] Fetching from GAS...');
    const url = `${GAS_URL}?action=getManagedData`;
    const res = await fetch(url, { redirect: 'follow' });
    const data = await res.json();

    // Sync managed_sellers
    const managedSellers = (data.managedSellers || []).map(s => ({
      shop_id: String(s.Shopid || s.shopId || s.shop_id || '').trim(),
      rm_email: String(s['RM email'] || s.rmEmail || s.rm_email || '').trim(),
      cluster: String(s.Cluster || s.cluster || '').trim(),
      category: String(s.Category || s.category || '').trim(),
      username: String(s.Username || s.username || '').trim(),
      shop_name: String(s['Shop Name'] || s.shopName || s.shop_name || '').trim(),
    })).filter(r => r.shop_id);

    // Sync managed_affiliates
    const managedAffiliates = (data.managedAffiliates || []).map(a => ({
      affiliate_id: String(a.affiliate_id || a.affiliateId || '').trim().toLowerCase(),
      affiliate_name: String(a.affiliate_name || a.affiliateName || '').trim(),
    })).filter(r => r.affiliate_id);

    // Validate non-empty data before touching DB
    if (!managedSellers.length || !managedAffiliates.length) {
      throw new Error('GAS returned empty data for sellers or affiliates');
    }

    // Dedupe by primary key — the source sheet can contain duplicate IDs, and a
    // batch insert with a repeated PK fails the whole batch. Last row wins.
    const dedupeBy = (rows, key) => Array.from(new Map(rows.map(r => [r[key], r])).values());
    const sellers = dedupeBy(managedSellers, 'shop_id');
    const affiliates = dedupeBy(managedAffiliates, 'affiliate_id');

    // Idempotent, crash-safe sync: upsert fresh rows first, then prune the ones
    // no longer in the sheet. Never delete-then-insert — a failed insert used to
    // leave the table EMPTY, which locks every creator out of login.
    const syncTable = async (table, key, rows) => {
      const BATCH = 500;
      for (let i = 0; i < rows.length; i += BATCH) {
        const batch = rows.slice(i, i + BATCH);
        const { error } = await supabase.from(table).upsert(batch, { onConflict: key });
        if (error) throw new Error(`Upsert ${table}: ${error.message}`);
      }
      const freshKeys = new Set(rows.map(r => r[key]));
      const existing = [];
      for (let page = 0; ; page++) {
        const { data, error } = await supabase.from(table).select(key).range(page * BATCH, (page + 1) * BATCH - 1);
        if (error) throw new Error(`Read ${table}: ${error.message}`);
        existing.push(...(data || []));
        if (!data || data.length < BATCH) break;
      }
      const stale = existing.map(r => r[key]).filter(k => !freshKeys.has(k));
      for (let i = 0; i < stale.length; i += BATCH) {
        const { error } = await supabase.from(table).delete().in(key, stale.slice(i, i + BATCH));
        if (error) throw new Error(`Prune ${table}: ${error.message}`);
      }
      return rows.length;
    };

    const sellerCount = await syncTable('managed_sellers', 'shop_id', sellers);
    const affiliateCount = await syncTable('managed_affiliates', 'affiliate_id', affiliates);

    console.log(`[syncManagedData] Done. Sellers: ${sellerCount}, Affiliates: ${affiliateCount}`);
    return { success: true, sellerCount, affiliateCount };
  } catch (err) {
    console.error('[syncManagedData]', err.message);
    const alertUsername = await getSyncAlertTelegramUsername();
    if (alertUsername) {
      try {
        await telegramSend(alertUsername, `🚨 *Sync Error*\n*syncManagedData* failed:\n${err.message}`);
      } catch (telegramErr) {
        console.error('[syncManagedData] Failed to send Telegram alert:', telegramErr.message);
      }
    }
    throw err;
  }
}

router.post('/syncManagedData', async (req, res) => {
  try {
    const result = await syncManagedData();
    res.json(result);
  } catch (err) {
    console.error('[POST /syncManagedData]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── Business Mapping Values Config ────────────────────────────────────────────

router.get('/configTable', async (req, res) => {
  if (!isInternal(req.session)) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const { data, error } = await supabase.from('business_mapping_values').select('*');
    if (error) throw error;
    res.json({ success: true, data: data || [] });
  } catch (err) {
    console.error('[GET /configTable]', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.post('/configTable/add', async (req, res) => {
  if (!isInternal(req.session)) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const { type, code, description, active } = req.body;
    const { data, error } = await supabase
      .from('business_mapping_values')
      .insert([{ type, code, description, active }])
      .select();
    if (error) throw error;
    res.json({ success: true, data: data?.[0] });
  } catch (err) {
    console.error('[POST /configTable/add]', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.post('/configTable/update', async (req, res) => {
  if (!isInternal(req.session)) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const { id, type, code, description, active } = req.body;
    const { data, error } = await supabase
      .from('business_mapping_values')
      .update({ type, code, description, active })
      .eq('id', id)
      .select();
    if (error) throw error;
    res.json({ success: true, data: data?.[0] });
  } catch (err) {
    console.error('[POST /configTable/update]', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.post('/configTable/delete', async (req, res) => {
  if (!isInternal(req.session)) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const { id } = req.body;
    const { error } = await supabase
      .from('business_mapping_values')
      .delete()
      .eq('id', id);
    if (error) throw error;
    res.json({ success: true });
  } catch (err) {
    console.error('[POST /configTable/delete]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── Google Sheets Sync ────────────────────────────────────────────────────

// Falls back to the original hardcoded id if DAILY_BACKUP_SHEET_ID isn't set — safe no-op on
// Railway until/unless it's explicitly configured there too (e.g. a separate GCP TEST sheet).
const SHEET_ID = process.env.DAILY_BACKUP_SHEET_ID || '170ruk_B9l3sLvxYCtMDNgpM6ncxqCyPhyVyuvvmzSXI';
const ARCHIVE_SHEET_ID = process.env.ARCHIVE_SHEET_ID;
const getGoogleSheetsClient = async () => {
  const scopes = ['https://www.googleapis.com/auth/spreadsheets'];
  // Prefer a mounted credential file (GCP's recommended pattern) when configured; otherwise fall
  // back to the JSON-blob env var Railway already uses today — same code, platform-appropriate
  // credential source, neither deployment's current setup needs to change to adopt the other.
  const keyFile = process.env.GOOGLE_SERVICE_ACCOUNT_KEY_FILE;
  if (keyFile) {
    const auth = new google.auth.GoogleAuth({ keyFile, scopes });
    return google.sheets({ version: 'v4', auth });
  }
  const credentialsJson = process.env.GOOGLE_SERVICE_ACCOUNT_KEY;
  if (!credentialsJson) {
    throw new Error('Neither GOOGLE_SERVICE_ACCOUNT_KEY_FILE nor GOOGLE_SERVICE_ACCOUNT_KEY is set');
  }
  const credentials = JSON.parse(credentialsJson);
  const auth = new google.auth.GoogleAuth({ credentials, scopes });
  return google.sheets({ version: 'v4', auth });
};

const syncToGoogleSheets = async () => {
  try {
    const sheets = await getGoogleSheetsClient();
    console.log('[syncToGoogleSheets] Starting sync...');

    // Fetch all data from Supabase (8 tables)
    const [brandApps, creatorApps, sellers, affiliates, businessMappings, internalTeam, telegramUsers, rescheduleHistory] = await Promise.all([
      db.all('brand_applications'),
      db.all('creator_applications'),
      db.all('sellers'),
      db.all('affiliates'),
      db.all('business_mapping_values'),
      db.all('internal_team'),
      db.all('telegram_users'),
      db.all('reschedule_history')
    ]);

    // Validate all data is non-null before touching any sheet
    if (!Array.isArray(brandApps) || !Array.isArray(creatorApps) || !Array.isArray(sellers) ||
        !Array.isArray(affiliates) || !Array.isArray(businessMappings) || !Array.isArray(internalTeam) ||
        !Array.isArray(telegramUsers) || !Array.isArray(rescheduleHistory)) {
      throw new Error('Supabase returned corrupted data: not all arrays');
    }

    // Convert data to CSV format (first row = headers)
    const toRows = (data, headers) => {
      if (!data || data.length === 0) return [headers];
      return [
        headers,
        ...data.map(row => headers.map(h => String(row[h] || '').replace(/"/g, '""')))
      ];
    };

    const updates = [
      { range: 'BrandApplications', values: toRows(brandApps, Object.keys(brandApps[0] || {})) },
      { range: 'CreatorApplications', values: toRows(creatorApps, Object.keys(creatorApps[0] || {})) },
      { range: 'Sellers', values: toRows(sellers, Object.keys(sellers[0] || {})) },
      { range: 'Affiliates', values: toRows(affiliates, Object.keys(affiliates[0] || {})) },
      { range: 'BusinessMappingValues', values: toRows(businessMappings, Object.keys(businessMappings[0] || {})) },
      { range: 'InternalTeam', values: toRows(internalTeam, Object.keys(internalTeam[0] || {})) },
      { range: 'TelegramUsers', values: toRows(telegramUsers, Object.keys(telegramUsers[0] || {})) },
      { range: 'RescheduleHistory', values: toRows(rescheduleHistory, Object.keys(rescheduleHistory[0] || {})) }
    ];

    // Clear and update each sheet
    for (const update of updates) {
      await sheets.spreadsheets.values.clear({
        spreadsheetId: SHEET_ID,
        range: update.range
      });
      await sheets.spreadsheets.values.update({
        spreadsheetId: SHEET_ID,
        range: update.range,
        valueInputOption: 'RAW',
        requestBody: { values: update.values }
      });
    }

    console.log('[syncToGoogleSheets] Sync complete');
    return { success: true, synced: updates.length };
  } catch (err) {
    console.error('[syncToGoogleSheets]', err.message);
    const alertUsername = await getSyncAlertTelegramUsername();
    if (alertUsername) {
      try {
        await telegramSend(alertUsername, `🚨 *Sync Error*\n*syncToGoogleSheets* failed:\n${err.message}`);
      } catch (telegramErr) {
        console.error('[syncToGoogleSheets] Failed to send Telegram alert:', telegramErr.message);
      }
    }
    throw err;
  }
};

// Supabase/PostgREST caps unpaginated selects at 1000 rows — page through count+range
// so a large backlog (e.g. the first catch-up run) never gets silently truncated.
async function fetchAllRowsPaginated(buildCountQ, buildPageQ) {
  const { count, error: countErr } = await buildCountQ();
  if (countErr) throw new Error(countErr.message);
  if (!count) return [];
  const PAGE = 1000;
  const numPages = Math.ceil(count / PAGE);
  const results = await Promise.all(
    Array.from({ length: numPages }, (_, i) => buildPageQ(i * PAGE, (i + 1) * PAGE - 1))
  );
  const rows = [];
  for (const { data, error } of results) {
    if (error) throw new Error(error.message);
    rows.push(...(data || []));
  }
  return rows;
}

// Shared lookup: which brand/creator/reschedule rows qualify as "old" at a given cutoff.
// Read-only — used by both the preview and export steps so they always agree on what "old" means.
async function findArchiveCandidates(months) {
  const cutoffDate = new Date();
  cutoffDate.setMonth(cutoffDate.getMonth() - months);
  const cutoffMonthStr = cutoffDate.getFullYear() + '-' + String(cutoffDate.getMonth() + 1).padStart(2, '0');
  const cutoffDateStr = cutoffDate.toISOString().split('T')[0];

  const oldBrandApps = await fetchAllRowsPaginated(
    () => supabase.from('brand_applications').select('*', { count: 'exact', head: true }).lt('month', cutoffMonthStr),
    (from, to) => supabase.from('brand_applications').select('*').lt('month', cutoffMonthStr).range(from, to)
  );
  const oldCreatorApps = await fetchAllRowsPaginated(
    () => supabase.from('creator_applications').select('*', { count: 'exact', head: true }).lt('stream_date', cutoffDateStr),
    (from, to) => supabase.from('creator_applications').select('*').lt('stream_date', cutoffDateStr).range(from, to)
  );

  const oldCreatorAppIds = oldCreatorApps.map(a => a.id);
  let oldRescheduleHistory = [];
  const ID_CHUNK = 500;
  for (let i = 0; i < oldCreatorAppIds.length; i += ID_CHUNK) {
    const chunk = oldCreatorAppIds.slice(i, i + ID_CHUNK);
    const rows = await fetchAllRowsPaginated(
      () => supabase.from('reschedule_history').select('*', { count: 'exact', head: true }).in('creator_application_id', chunk),
      (from, to) => supabase.from('reschedule_history').select('*').in('creator_application_id', chunk).range(from, to)
    );
    oldRescheduleHistory.push(...rows);
  }

  return { cutoffMonthStr, cutoffDateStr, oldBrandApps, oldCreatorApps, oldRescheduleHistory };
}

// Step 1 — read-only preview of what would be archived at this cutoff. No writes.
// Deliberately does NOT reuse findArchiveCandidates — that fetches full row data (needed by
// Export, which actually writes it to Sheets), but Preview only ever needs counts. Using
// head:true counts plus an id-only (not select *) pass keeps every Preview click cheap.
async function previewArchiveCandidates(months) {
  const cutoffDate = new Date();
  cutoffDate.setMonth(cutoffDate.getMonth() - months);
  const cutoffMonthStr = cutoffDate.getFullYear() + '-' + String(cutoffDate.getMonth() + 1).padStart(2, '0');
  const cutoffDateStr = cutoffDate.toISOString().split('T')[0];

  const { count: brandCount } = await supabase.from('brand_applications').select('*', { count: 'exact', head: true }).lt('month', cutoffMonthStr);

  const oldCreatorIds = await fetchAllRowsPaginated(
    () => supabase.from('creator_applications').select('*', { count: 'exact', head: true }).lt('stream_date', cutoffDateStr),
    (from, to) => supabase.from('creator_applications').select('id').lt('stream_date', cutoffDateStr).range(from, to)
  );

  let rescheduleCount = 0;
  const ID_CHUNK = 500;
  for (let i = 0; i < oldCreatorIds.length; i += ID_CHUNK) {
    const chunk = oldCreatorIds.slice(i, i + ID_CHUNK).map(r => r.id);
    const { count } = await supabase.from('reschedule_history').select('*', { count: 'exact', head: true }).in('creator_application_id', chunk);
    rescheduleCount += count || 0;
  }

  return {
    success: true,
    cutoffMonthStr,
    cutoffDateStr,
    counts: {
      brandApplications: brandCount || 0,
      creatorApplications: oldCreatorIds.length,
      rescheduleHistory: rescheduleCount,
    },
  };
}

async function ensureArchiveTabExists(sheets, spreadsheetId, tabName, headers) {
  const meta = await sheets.spreadsheets.get({ spreadsheetId });
  const exists = (meta.data.sheets || []).some(s => s.properties.title === tabName);
  if (!exists) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: { requests: [{ addSheet: { properties: { title: tabName } } }] },
    });
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `${tabName}!A1`,
      valueInputOption: 'RAW',
      requestBody: { values: [headers] },
    });
  }
}

// Step 2 — writes the qualifying rows to the dedicated archive spreadsheet. Does NOT touch Supabase.
// Re-queries at click time (not from a stale preview) so the returned IDs are exactly what got written —
// deleteArchivedApplications must be called with these exact IDs, never a fresh re-query by date.
async function exportArchiveToSheets(months) {
  if (!ARCHIVE_SHEET_ID) throw new Error('ARCHIVE_SHEET_ID environment variable not set');
  const { cutoffMonthStr, cutoffDateStr, oldBrandApps, oldCreatorApps, oldRescheduleHistory } = await findArchiveCandidates(months);
  const archiveSheetUrl = `https://docs.google.com/spreadsheets/d/${ARCHIVE_SHEET_ID}/edit`;

  if (!oldBrandApps.length && !oldCreatorApps.length) {
    return {
      success: true,
      archiveSheetUrl,
      exported: { brandApplicationIds: [], creatorApplicationIds: [], rescheduleHistoryIds: [], counts: { brandApplications: 0, creatorApplications: 0, rescheduleHistory: 0 } },
    };
  }

  const sheets = await getGoogleSheetsClient();

  // Re-running Export before Delete (e.g. you're just checking it works, or didn't finish the
  // delete step yet) must not duplicate rows already sitting in the sheet from a prior export.
  async function getExistingIdsInTab(tabName) {
    try {
      const res = await sheets.spreadsheets.values.get({ spreadsheetId: ARCHIVE_SHEET_ID, range: `${tabName}!A2:A` });
      return new Set((res.data.values || []).map(r => String(r[0])));
    } catch (e) {
      return new Set(); // tab doesn't exist yet — nothing archived so far
    }
  }

  async function appendToTab(tabName, rows) {
    if (!rows.length) return { appended: 0, alreadyPresent: 0 };
    const headers = Object.keys(rows[0]);
    await ensureArchiveTabExists(sheets, ARCHIVE_SHEET_ID, tabName, headers);

    const existingIds = await getExistingIdsInTab(tabName);
    const newRows = rows.filter(row => !existingIds.has(String(row.id)));

    // Write in bounded chunks, not one giant request — a long-neglected first run could carry
    // tens of thousands of rows, which risks the Sheets API's per-request payload/size limits.
    const WRITE_CHUNK = 2000;
    for (let i = 0; i < newRows.length; i += WRITE_CHUNK) {
      const chunk = newRows.slice(i, i + WRITE_CHUNK);
      const values = chunk.map(row => headers.map(h => String(row[h] ?? '')));
      const result = await sheets.spreadsheets.values.append({
        spreadsheetId: ARCHIVE_SHEET_ID,
        range: tabName,
        valueInputOption: 'RAW',
        requestBody: { values },
      });
      if (!result.data || result.status !== 200) throw new Error(`Failed to append to ${tabName}`);
    }
    return { appended: newRows.length, alreadyPresent: rows.length - newRows.length };
  }

  const brandResult = await appendToTab('BrandApplications', oldBrandApps);
  const creatorResult = await appendToTab('CreatorApplications', oldCreatorApps);
  const historyResult = await appendToTab('RescheduleHistory', oldRescheduleHistory);

  return {
    success: true,
    cutoffMonthStr,
    cutoffDateStr,
    archiveSheetUrl,
    exported: {
      // Full current candidate set — this is what deleteArchivedApplications should act on,
      // regardless of whether each row was newly written this time or already in the sheet.
      brandApplicationIds: oldBrandApps.map(a => a.id),
      creatorApplicationIds: oldCreatorApps.map(a => a.id),
      rescheduleHistoryIds: oldRescheduleHistory.map(r => r.id),
      counts: {
        brandApplications: oldBrandApps.length,
        creatorApplications: oldCreatorApps.length,
        rescheduleHistory: oldRescheduleHistory.length,
      },
      newlyAppended: {
        brandApplications: brandResult.appended,
        creatorApplications: creatorResult.appended,
        rescheduleHistory: historyResult.appended,
      },
    },
  };
}

// Step 3 — the only destructive step. Deletes exactly the IDs passed in (from a prior successful
// export response), never re-derives "old" by date itself, so it can never delete anything that
// wasn't already confirmed to be sitting safely in the archive sheet.
async function deleteArchivedApplications(ids) {
  const brandApplicationIds = Array.isArray(ids.brandApplicationIds) ? ids.brandApplicationIds : [];
  const creatorApplicationIds = Array.isArray(ids.creatorApplicationIds) ? ids.creatorApplicationIds : [];
  const rescheduleHistoryIds = Array.isArray(ids.rescheduleHistoryIds) ? ids.rescheduleHistoryIds : [];

  if (!brandApplicationIds.length && !creatorApplicationIds.length && !rescheduleHistoryIds.length) {
    return { success: true, deleted: { brandApplications: 0, creatorApplications: 0, rescheduleHistory: 0 } };
  }

  // Chunk large ID lists — a single .in() call with thousands of IDs risks the query URL
  // length limit, since this is a first catch-up run that can span a large backlog.
  const ID_CHUNK = 300;
  async function deleteByIdsChunked(table, ids) {
    for (let i = 0; i < ids.length; i += ID_CHUNK) {
      const chunk = ids.slice(i, i + ID_CHUNK);
      const { error } = await supabase.from(table).delete().in('id', chunk);
      if (error) throw new Error(`Delete ${table}: ${error.message}`);
    }
  }

  if (rescheduleHistoryIds.length > 0) await deleteByIdsChunked('reschedule_history', rescheduleHistoryIds);
  if (creatorApplicationIds.length > 0) await deleteByIdsChunked('creator_applications', creatorApplicationIds);
  if (brandApplicationIds.length > 0) await deleteByIdsChunked('brand_applications', brandApplicationIds);

  return {
    success: true,
    deleted: {
      brandApplications: brandApplicationIds.length,
      creatorApplications: creatorApplicationIds.length,
      rescheduleHistory: rescheduleHistoryIds.length,
    },
  };
}

router.post('/sync-google-sheets', async (req, res) => {
  try {
    const result = await syncToGoogleSheets();
    res.json(result);
  } catch (err) {
    console.error('[POST /sync-google-sheets]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── Internal Team Management ─────────────────────────────────────────────────
// Gated by the dispatch layer's isInternal(req.session) check — a real internal session already
// proves the password was checked at login, so these no longer need their own password re-check.

async function getInternalTeam() {
  try {
    const { data } = await supabase.from('internal_team').select('*').order('created_at', { ascending: false });
    return { success: true, data: data || [] };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

async function addInternalTeamMember(memberData) {
  try {
    const { error } = await supabase.from('internal_team').insert({
      id: memberData.id,
      email: memberData.email,
      send_notif: memberData.send_notif === true || memberData.send_notif === 'true',
      created_at: new Date().toISOString()
    });
    if (error) throw error;
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

async function updateInternalTeamMember(id, updates) {
  try {
    const { error } = await supabase.from('internal_team').update(updates).eq('id', id);
    if (error) throw error;
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

async function deleteInternalTeamMember(id) {
  try {
    const { error } = await supabase.from('internal_team').delete().eq('id', id);
    if (error) throw error;
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

// ─── Brief Re-upload ──────────────────────────────────────────────────────────

async function searchBrandAppsForBriefReupload(query) {
  try {
    const currentMonth = getCurrentMonthStr();
    let q = supabase.from('brand_applications')
      .select('id, shop_name, brand_name, month, status, livestream_brief')
      .in('status', ['approved', 'pending'])
      .gte('month', currentMonth);

    if (query && query.trim()) {
      const cleanQuery = query.toLowerCase().trim();
      const { data, error } = await q;
      if (error) throw error;
      const filtered = (data || []).filter(app =>
        (app.shop_name && app.shop_name.toLowerCase().includes(cleanQuery)) ||
        (app.brand_name && app.brand_name.toLowerCase().includes(cleanQuery)) ||
        (app.id && app.id.toLowerCase().includes(cleanQuery))
      );
      return { success: true, data: filtered };
    }

    const { data, error } = await q;
    if (error) throw error;
    return { success: true, data: data || [] };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

async function updateBriefLink(appId, briefUrl) {
  try {
    const { error } = await supabase.from('brand_applications')
      .update({ livestream_brief: briefUrl })
      .eq('id', appId);
    if (error) throw error;
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

// ─── Update Shop ID / Affiliate ID ───────────────────────────────────────────

async function updateShopId(oldShopId, newShopId) {
  oldShopId = String(oldShopId || '').trim();
  newShopId = String(newShopId || '').trim();
  if (!oldShopId || !newShopId) return { success: false, error: 'Both old and new Shop ID are required.' };
  if (oldShopId === newShopId) return { success: false, error: 'New Shop ID is the same as the current one.' };

  const existing = await db.findById('sellers', newShopId);
  if (existing) return { success: false, error: 'New Shop ID is already in use by another seller.' };

  const seller = await db.findById('sellers', oldShopId);
  if (!seller) return { success: false, error: 'Seller not found with the given Shop ID.' };

  await db.updateById('sellers', oldShopId, { id: newShopId });

  const [res1, res2] = await Promise.all([
    supabase.from('brand_applications').update({ shop_id: newShopId }).eq('shop_id', oldShopId),
    supabase.from('brand_applications').update({ brand_id: newShopId }).eq('brand_id', oldShopId),
  ]);
  if (res1.error) throw new Error(res1.error.message);
  if (res2.error) throw new Error(res2.error.message);

  const { count } = await supabase
    .from('brand_applications')
    .select('*', { count: 'exact', head: true })
    .eq('shop_id', newShopId);

  return { success: true, brandAppsUpdated: count || 0 };
}

async function updateAffiliateId(oldAffiliateId, newAffiliateId) {
  oldAffiliateId = String(oldAffiliateId || '').trim();
  newAffiliateId = String(newAffiliateId || '').trim();
  if (!oldAffiliateId || !newAffiliateId) return { success: false, error: 'Both old and new Affiliate ID are required.' };
  if (oldAffiliateId === newAffiliateId) return { success: false, error: 'New Affiliate ID is the same as the current one.' };

  const existing = await db.findById('affiliates', newAffiliateId);
  if (existing) return { success: false, error: 'New Affiliate ID is already in use by another creator.' };

  const affiliate = await db.findById('affiliates', oldAffiliateId);
  if (!affiliate) return { success: false, error: 'Affiliate not found with the given ID.' };

  await db.updateById('affiliates', oldAffiliateId, { id: newAffiliateId });

  const { data: updatedCAs, error: caErr } = await supabase
    .from('creator_applications')
    .update({ creator_id: newAffiliateId })
    .eq('creator_id', oldAffiliateId)
    .select('id');
  if (caErr) throw new Error(caErr.message);

  return { success: true, creatorAppsUpdated: (updatedCAs || []).length };
}

module.exports = router;
