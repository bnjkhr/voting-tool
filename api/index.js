const express = require('express');
const cors = require('cors');
const admin = require('firebase-admin');
const path = require('path');
const crypto = require('crypto');
const { Resend } = require('resend');
const fs = require('fs');
const {
  buildAdminCommentResponse,
  buildCommentStats,
  buildPublicCommentResponse,
  isScreenshotDataUrl,
  normalizeCommentData,
  validateCommentScreenshots,
} = require('./comment-utils');
const { compareAdminSuggestions } = require('./admin-suggestion-sort');
const { submitterReplyTo } = require('./reply-to');
const suggestionImport = require('../lib/suggestion-import');
const {
  EMAIL_QUOTA_LOOKBACK_MS,
  isEmailQuotaExceeded,
  requireHumanForm,
  turnstileConfig,
} = require('../lib/bot-protection');
const { deleteDocsInChunks, queryCollectionInChunks } = require('./firestore-chunks');
const {
  LEGACY_PUBLIC_HIDDEN_APP_IDS,
  isLegacyPublicAppVisible,
} = require('./legacy-public-filter');
const {
  ACTIVE_TENANT_STATUS,
  LEGACY_TENANT_ID,
  MEMBER_TENANT_STATUSES,
  PRIVATE_TENANT_STATUS,
  RESERVED_TENANT_SLUGS,
  buildAppSlug,
  getTenantId,
  parseSlugParam,
} = require('./tenant-utils');
const {
  buildTenantProvisionConfig,
  buildTenantProvisionDocuments,
  buildBoardDescription,
  buildTicketPrefix,
} = require('./tenant-provisioning');
const {
  MEMBERSHIP_ROLES,
  MEMBERSHIP_STATUSES,
  buildLoginLinkData,
  buildInviteTokenHash,
  buildInviteToken,
  buildMembershipData,
  SESSION_MAX_AGE_DAYS,
  SESSION_TTL_DAYS,
  toDate,
  buildSessionData,
  buildTenantInviteData,
  buildUserData,
  isInviteExpired,
  isLoginLinkExpired,
  isSessionExpired,
  normalizeInviteEmail,
  normalizeMembershipRole,
} = require('./team-utils');
const { senderAddress, brandButton, wrapEmail, htmlEscape, adminNotificationUrl, tenantBoardEntryUrl } = require('./email-templates');
const {
  API_KEY_SCOPES,
  buildApiKeyData,
  generateApiKeyToken,
  hashApiKeyToken,
  isApiKeyActive,
  normalizeScopes,
  parseApiKeyAuthHeader,
} = require('./api-key-utils');
const { shouldServeAppShell, isBoardDeepLinkQuery, isLegacyBoardHost } = require('./spa-fallback');
const { allowBoardEmbedding } = require('../lib/frame-policy');
const {
  isShareToken, buildSharedBoard, applyShareHeaders, applySharePageHeaders,
} = require('../lib/board-share');
const { canonicalLoginRedirect } = require('../lib/canonical-login-host');
const { buildBoardMeta, injectBoardMeta, requestOrigin } = require('../lib/og-meta');
const { formatTicketNumber } = require('../lib/ticket-number');
// Postgres/Neon-Repositories (nur aktiv wenn DATA_BACKEND='postgres'; sonst Firestore).
const repos = require('../db');
const { usePostgres } = repos.backend;
const billing = require('../lib/billing');
const planLimits = require('../lib/plan-limits');
const feedbackLinks = require('../lib/feedback-links');
const {
  PUSH_MESSAGES, TEST_STATUS, LATER_STATUS, targetFor, decidePush, legacyStatus,
  needsUserSettings, legacyMailAddress, workspaceMailAddress,
} = require('../lib/feedback-push');
const { legacySenderAddress, buildLegacyStatusMail, buildTenantStatusMail } = require('./email-templates');

const BILLING_TERMS_VERSION = '2026-09-01-b2b';
const PRO_PRICE_EUR = 9;
const CHECKOUT_TTL_MS = 31 * 60 * 1000;
const CHECKOUT_INTEGRATION_IDENTIFIER = 'roadlight_qmvkptzr';
const SMALL_BUSINESS_INVOICE_FOOTER = 'Gemäß § 19 UStG wird keine Umsatzsteuer berechnet.';

const app = express();

function loadDotEnvFileIfPresent() {
  // Minimal .env loader to support local development without adding deps.
  // Environment variables already set in the shell take precedence.
  const envPath = path.join(process.cwd(), '.env');
  if (!fs.existsSync(envPath)) return;

  try {
    const content = fs.readFileSync(envPath, 'utf8');
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const rawLine = lines[i];
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;

      const normalized = line.startsWith('export ') ? line.slice('export '.length).trim() : line;
      const eqIdx = normalized.indexOf('=');
      if (eqIdx <= 0) continue;

      const key = normalized.slice(0, eqIdx).trim();
      if (!key || process.env[key] !== undefined) continue;

      let value = normalized.slice(eqIdx + 1).trim();

      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }

      value = value
        .replace(/\\n/g, '\n')
        .replace(/\\r/g, '\r')
        .replace(/\\t/g, '\t');

      process.env[key] = value;
    }
  } catch (err) {
    console.warn('Warning: failed to read .env file:', err?.message || err);
  }
}

loadDotEnvFileIfPresent();

// Middleware
app.use(cors());

// Sicherheits-Baseline-Header auf allen Responses. CSP bewusst ausgelassen
// (braucht sorgfältiges Testen gegen Inline-Skripte/-Styles) -> Folge-Ticket.
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});
// Stripe-Webhook braucht den Roh-Body zur Signaturprüfung -> VOR express.json
// mit dem Raw-Parser bedienen (express.json überspringt danach dank req._body).
app.use('/api/stripe/webhook', express.raw({ type: 'application/json' }));
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// Login läuft auf dem Konsolen-Host, weil die Session im localStorage pro
// Origin liegt (lib/canonical-login-host.js).
app.use((req, res, next) => {
  const target = canonicalLoginRedirect(req.headers, req.originalUrl || req.url);
  if (target) {
    res.setHeader('Cache-Control', 'no-store');
    return res.redirect(302, target);
  }
  return next();
});

// Root-Route liefert die Landingpage. Muss VOR express.static stehen, damit
// nicht die Board-SPA (public/index.html) als Default-Index für "/" greift.
// Board-URLs (/{tenant}, /{tenant}/{board}, ...) laufen weiter über den
// SPA-Fallback am Ende der Datei; /index.html bleibt als Board-Shell erreichbar.
//
// Ausnahme: Query-Deep-Links (?appId=…, ?tenant=…) benennen ein Board. Die
// stecken in ausgelieferten App-Builds und bekommen die Shell, nicht Marketing.

// Link-Vorschau: Die Shell bekommt Titel, Beschreibung und OG-Bild passend zu
// App und Ansicht (lib/og-meta.js). Crawler führen kein JS aus, deshalb hier.
// Der App-Name kommt aus Firestore (Legacy-Apps per ?appId=); ein kurzer Cache
// und ein Zeitlimit halten die Shell schnell, im Zweifel gilt die neutrale
// Vorschau. Pfad-Boards (/{tenant}/{board}) bekommen ebenfalls die neutrale.
const BOARD_SHELL_HTML = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
const OG_APP_CACHE_MS = 10 * 60 * 1000;
const OG_APP_LOOKUP_TIMEOUT_MS = 1500;
const OG_APP_CACHE_MAX = 500; // appId kommt aus der URL: Größe begrenzen
const ogAppCache = new Map();

async function findOgApp(appId) {
  if (typeof appId !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(appId)) return null;
  const cached = ogAppCache.get(appId);
  if (cached && cached.expires > Date.now()) return cached.app;

  let timer;
  const lookup = db.collection('apps').doc(appId).get().then((doc) => {
    const data = doc.exists ? doc.data() : null;
    return data && isLegacyPublicAppVisible(data) ? { name: data.name, slug: data.slug } : null;
  });
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(undefined), OG_APP_LOOKUP_TIMEOUT_MS); });
  try {
    const app = await Promise.race([lookup, timeout]);
    if (app !== undefined) {
      ogAppCache.delete(appId);
      if (ogAppCache.size >= OG_APP_CACHE_MAX) ogAppCache.delete(ogAppCache.keys().next().value);
      ogAppCache.set(appId, { app, expires: Date.now() + OG_APP_CACHE_MS });
    }
    return app || null;
  } catch (error) {
    console.error('OG app lookup failed:', error.message);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function sendBoardShell(req, res) {
  allowBoardEmbedding(res);
  const app = await findOgApp(req.query.appId);
  const meta = buildBoardMeta({
    app,
    view: req.query.view,
    origin: requestOrigin(req.headers),
    url: req.originalUrl,
  });
  // Ohne Validatoren ausliefern (res.end statt res.send, das ein ETag setzt):
  // Mit ETag antwortet der Server auf Revalidierung mit 304, und der Browser
  // behält die gecachten Header — inklusive eines alten X-Frame-Options, das
  // das Einbetten weiter blockiert.
  res.set('Cache-Control', 'public, max-age=0');
  res.type('html').end(injectBoardMeta(BOARD_SHELL_HTML, meta));
}

app.get('/', (req, res) => {
  // Legacy-Domain: "/" ist dort die App-Auswahl des Boards, kein Marketing.
  const isBoard = isBoardDeepLinkQuery(req.query) || isLegacyBoardHost(req.headers);
  if (isBoard) return sendBoardShell(req, res);
  res.sendFile(path.join(__dirname, '../public/landing.html'));
});

const INTERNAL_STATIC_PATHS = new Set([
  '/admin-ux-proposals.html',
  '/kommt-bald.html',
  '/mockup-1-linear.html',
  '/mockup-2-soft.html',
  '/mockup-3-glass.html',
  '/test.html',
]);
app.use((req, res, next) => {
  if (process.env.VERCEL_ENV === 'production' && INTERNAL_STATIC_PATHS.has(req.path)) {
    return res.status(404).json({ error: 'Not found' });
  }
  return next();
});

// Serve static files from public directory
app.use(express.static(path.join(__dirname, '../public'), {
  setHeaders: (res, filePath) => {
    if (path.basename(filePath) === 'index.html') allowBoardEmbedding(res);
    if (/\.(woff2?|ttf|otf|eot)$/i.test(filePath)) {
      // Schriften sind stabil -> aggressiv cachen.
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    } else if (/\.(png|jpe?g|gif|svg|webp|avif|ico)$/i.test(filePath)) {
      // Bilder moderat cachen (1 Woche).
      res.setHeader('Cache-Control', 'public, max-age=604800');
    } else if (/\.(css|js)$/i.test(filePath)) {
      // CSS/JS sind (noch) nicht content-gehasht -> nur revalidieren, damit
      // Deploys sofort greifen. ETag/Last-Modified liefern 304s.
      res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
    }
  },
}));

// Convenience routes (people tend to type /admin instead of /admin.html)
app.get(['/admin', '/admin/'], (req, res) => {
  res.redirect(302, '/admin.html');
});

// Normalisiert einen aus einer Env-Var stammenden PEM-Private-Key robust:
// entfernt umschließende Quotes und wandelt (auch doppelt) escapte Zeilenumbrüche
// in echte um. Fängt die häufigen Vercel/Env-Copy-Paste-Fehler ab, die sonst zu
// "DECODER routines::unsupported" bei der ersten Firestore-Query führen.
function normalizeFirebasePrivateKey(key) {
  if (!key) return key;
  let k = key.trim();
  if ((k.startsWith('"') && k.endsWith('"')) || (k.startsWith("'") && k.endsWith("'"))) {
    k = k.slice(1, -1);
  }
  return k
    .replace(/\\r\\n/g, '\n') // escaptes CRLF (\r\n) zuerst -> LF
    .replace(/\\\\n/g, '\n')  // doppelt escaped (\\n)
    .replace(/\\n/g, '\n')    // einfach escaped (\n)
    .replace(/\\r/g, '')      // übrige escapte \r entfernen
    .replace(/\r\n/g, '\n');  // echte CRLF -> LF
}

// Firebase Admin initialization
if (!admin.apps.length) {
  try {
    if (process.env.FIREBASE_SERVICE_ACCOUNT_BASE64) {
      // Bulletproof: kompletter Service-Account als base64-kodiertes JSON -> keine
      // Newline-/Quote-Probleme möglich.
      const serviceAccount = JSON.parse(
        Buffer.from(process.env.FIREBASE_SERVICE_ACCOUNT_BASE64, 'base64').toString('utf8')
      );
      admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
    } else if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
      admin.initializeApp({
        credential: admin.credential.applicationDefault(),
      });
    } else {
      const projectId = process.env.FIREBASE_PROJECT_ID;
      const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
      const privateKey = normalizeFirebasePrivateKey(process.env.FIREBASE_PRIVATE_KEY);

      if (!projectId || !clientEmail || !privateKey) {
        console.error('Missing required Firebase environment variables');
        throw new Error('Firebase configuration incomplete');
      }

      admin.initializeApp({
        credential: admin.credential.cert({ projectId, clientEmail, privateKey }),
      });
    }
  } catch (error) {
    console.error('Failed to initialize Firebase Admin:', error);
    throw error;
  }
}

const db = admin.firestore();

// Empfänger für Betreiber-Benachrichtigungen aus dem Legacy-Bereich (nicht Tenant-scoped).
// Konfigurierbar über OPERATOR_EMAIL; Fallback erhält das bisherige Verhalten.
const OPERATOR_EMAIL = process.env.OPERATOR_EMAIL || 'ben.kohler@me.com';

const FEATURE_TAGS = ['wird umgesetzt', 'im Test', 'wird nicht umgesetzt', 'wird geprüft', 'ist umgesetzt'];
const BUG_TAGS = ['neu', 'in analyse', 'behoben', 'nicht reproduzierbar'];
const VALID_SUGGESTION_TYPES = ['feature', 'bug', 'ticket'];
const VALID_BUG_SEVERITIES = ['low', 'medium', 'high', 'critical'];
const VALID_PRIORITIES = ['niedrig', 'mittel', 'hoch', 'kritisch'];

const TICKET_STATUSES = ['neu', 'offen', 'in Bearbeitung', 'im Test', 'wartend', 'gelöst', 'geschlossen'];
const FEATURE_STATUSES = ['neu', 'wird geprüft', 'wird umgesetzt', 'im Test', 'ist umgesetzt', 'wird nicht umgesetzt'];
const RESOLVED_STATUSES = ['ist umgesetzt', 'wird nicht umgesetzt', 'gelöst', 'geschlossen'];
const RELEASE_STATUSES = ['geplant', 'in Arbeit', 'veröffentlicht'];
// RL-021: nicht verworfen, nur nicht jetzt. Gibt es nur in privaten Workspaces,
// zählt nicht als offen und mailt nicht. Verknüpfte öffentliche Einträge gehen
// auf „später“ (lib/feedback-push.js).
const DEFERRED_STATUS = 'zurückgestellt';
// Öffentliches Gegenstück ist LATER_STATUS, überall außer in privaten
// Workspaces. Nicht erledigt: bleibt sichtbar und abstimmbar, der Wechsel mailt.

function isLegacyTenantData(data = {}) {
  return getTenantId(data) === LEGACY_TENANT_ID;
}

function isSameTenantScope(left = {}, right = {}) {
  return getTenantId(left) === getTenantId(right);
}

function isActiveTenant(data = {}) {
  return data.status === ACTIVE_TENANT_STATUS;
}

// "Member" = für angemeldete Wege (Konsole, API-Schlüssel, Anmeldung) sichtbar.
// Öffentliche Wege nutzen ausschließlich die Active-Funktionen.
function isMemberTenant(data = {}) {
  return MEMBER_TENANT_STATUSES.includes(data.status);
}

async function findFirestoreTenantBySlug(tenantSlug, isVisible) {
  const snapshot = await db.collection('tenants')
    .where('slug', '==', tenantSlug)
    .limit(2)
    .get();

  if (snapshot.size > 1) {
    throw new Error(`Multiple tenants found for slug "${tenantSlug}"`);
  }

  if (snapshot.empty) {
    return null;
  }

  const doc = snapshot.docs[0];
  const data = doc.data() || {};
  if (!isVisible(data)) {
    return null;
  }

  return { id: doc.id, ...data };
}

async function findActiveTenantBySlug(tenantSlug) {
  if (usePostgres()) {
    return repos.tenants.findActiveBySlug(tenantSlug);
  }
  return findFirestoreTenantBySlug(tenantSlug, isActiveTenant);
}

async function findMemberTenantBySlug(tenantSlug) {
  if (usePostgres()) {
    return repos.tenants.findMemberBySlug(tenantSlug);
  }
  return findFirestoreTenantBySlug(tenantSlug, isMemberTenant);
}

// Backend-bewusstes Gegenstück zur Slug-Suche für den Fall, dass nur die
// Tenant-ID vorliegt (API-Key-Auth, Einladung). Unter Postgres kommt der Tenant
// damit aus derselben Quelle wie sein Plan — der v1-Pfad braucht keinen zweiten
// Plan-Lookup mehr.
async function findTenantById(tenantId, isVisible) {
  if (!tenantId) return null;
  if (usePostgres()) {
    const tenant = await repos.tenants.findById(tenantId);
    return tenant && isVisible(tenant) ? tenant : null;
  }

  const doc = await db.collection('tenants').doc(tenantId).get();
  if (!doc.exists) return null;
  const data = doc.data() || {};
  if (!isVisible(data)) return null;
  return { id: doc.id, ...data };
}

function findActiveTenantById(tenantId) {
  return findTenantById(tenantId, isActiveTenant);
}

function findMemberTenantById(tenantId) {
  return findTenantById(tenantId, isMemberTenant);
}

async function findTenantAppBySlug(tenantId, appSlug) {
  if (usePostgres()) {
    return repos.apps.findBySlug(tenantId, appSlug);
  }
  const snapshot = await db.collection('apps')
    .where('slug', '==', appSlug)
    .get();

  const matches = snapshot.docs
    .map(doc => ({ id: doc.id, ...doc.data() }))
    .filter(appData => getTenantId(appData) === tenantId);

  if (matches.length > 1) {
    throw new Error(`Multiple apps found for tenant "${tenantId}" and slug "${appSlug}"`);
  }

  return matches[0] || null;
}

// Board per ID im Tenant aufloesen. Ein fremdes Board ist damit
// ununterscheidbar von einem nicht existierenden. Gegenstueck zu
// findTenantAppBySlug; die Logik lag bisher nur inline in createTenantRelease.
async function findTenantApp(tenant, appId) {
  if (!appId || !/^[a-zA-Z0-9_-]+$/.test(appId)) return null;
  if (usePostgres()) {
    const appRow = await repos.apps.findById(appId);
    return appRow && appRow.tenantId === tenant.id ? appRow : null;
  }
  const appDoc = await db.collection('apps').doc(appId).get();
  if (!appDoc.exists || getTenantId(appDoc.data() || {}) !== tenant.id) return null;
  return { id: appDoc.id, ...appDoc.data() };
}

async function resolveTenantAndAppBySlug({ tenantSlug, appSlug }) {
  const tenant = await findActiveTenantBySlug(tenantSlug);
  if (!tenant) {
    return { errorStatus: 404, error: 'Tenant not found' };
  }

  const tenantApp = await findTenantAppBySlug(tenant.id, appSlug);
  if (!tenantApp) {
    return { errorStatus: 404, error: 'App not found' };
  }

  return { tenant, tenantApp };
}

// Lädt eine Suggestion und erzwingt dabei die Tenant-Grenze — die eine Stelle,
// an der diese Regel für beide Backends lebt. suggestionDoc ist nur im
// Firestore-Modus gesetzt; Schreibpfade müssen unter Postgres über
// repos.suggestions gehen. suggestionData trägt in beiden Backends die id.
async function loadSuggestionForTenant(tenantId, suggestionId) {
  if (usePostgres()) {
    const suggestionData = await repos.suggestions.findById(suggestionId);
    if (!suggestionData || getTenantId(suggestionData) !== tenantId) {
      return { errorStatus: 404, error: 'Suggestion not found' };
    }
    return { suggestionData, suggestionDoc: null };
  }

  const suggestionDoc = await db.collection('suggestions').doc(suggestionId).get();
  if (!suggestionDoc.exists) {
    return { errorStatus: 404, error: 'Suggestion not found' };
  }
  const suggestionData = { id: suggestionDoc.id, ...suggestionDoc.data() };
  if (getTenantId(suggestionData) !== tenantId) {
    return { errorStatus: 404, error: 'Suggestion not found' };
  }

  return { suggestionDoc, suggestionData };
}

async function resolveTenantSuggestionById(tenantSlug, suggestionId) {
  const tenant = await findActiveTenantBySlug(tenantSlug);
  if (!tenant) {
    return { errorStatus: 404, error: 'Tenant not found' };
  }

  const found = await loadSuggestionForTenant(tenant.id, suggestionId);
  return found.error ? found : { tenant, ...found };
}

// Wie resolveTenantSuggestionById, nur für angemeldete Wege: Der Tenant kommt
// aus requireTenantAccess und darf deshalb auch `private` sein.
async function loadAdminSuggestion(req, suggestionId) {
  const tenant = req.adminTenant;
  const found = await loadSuggestionForTenant(tenant.id, suggestionId);
  return found.error ? found : { tenant, ...found };
}

// comment-utils erwarten ein Firestore-Doc ({ id, data() }). Postgres liefert
// flache Zeilen — dieser Adapter lässt beide Backends durch dieselbe
// Normalisierung (authorType/approvalStatus-Defaults) laufen.
function asCommentDoc(row) {
  return { id: row.id, data: () => row };
}

function buildCommentStatsMap(commentDocs, tenantId) {
  const commentStatsMap = {};

  commentDocs
    .filter(doc => getTenantId(doc.data() || {}) === tenantId)
    .forEach(doc => {
      const suggestionId = doc.data().suggestionId;
      if (!commentStatsMap[suggestionId]) {
        commentStatsMap[suggestionId] = {
          totalCount: 0,
          pendingCount: 0,
          publicCount: 0,
        };
      }

      const stats = buildCommentStats([doc]);
      commentStatsMap[suggestionId].totalCount += stats.totalCount;
      commentStatsMap[suggestionId].pendingCount += stats.pendingCount;
      commentStatsMap[suggestionId].publicCount += stats.publicCount;
    });

  return commentStatsMap;
}

function buildPublicSuggestionResponse(data, commentStatsMap, userVotesSet) {
  const type = normalizeSuggestionType(data.type);
  // Daten der einreichenden Person bleiben intern.
  const { notificationEmail, notificationEnabled, userFingerprint, ...publicData } = data;

  return {
    id: data.id,
    ...publicData,
    type,
    status: data.status || mapLegacyTagToStatus(type, data.tag, data.approved),
    priority: data.priority || 'mittel',
    labels: data.labels || [],
    ticketNumber: data.ticketNumber || null,
    commentCount: commentStatsMap[data.id]?.publicCount || 0,
    hasVoted: type === 'feature' && userVotesSet.has(data.id)
  };
}

function sortPublicSuggestions(suggestions) {
  suggestions.sort((a, b) => {
    const aStatus = a.status || '';
    const bStatus = b.status || '';

    const aImplemented = RESOLVED_STATUSES.includes(aStatus);
    const bImplemented = RESOLVED_STATUSES.includes(bStatus);

    if (aImplemented !== bImplemented) {
      return aImplemented ? 1 : -1;
    }

    const aVotable = !aImplemented && !a.hasVoted;
    const bVotable = !bImplemented && !b.hasVoted;
    if (aVotable !== bVotable) {
      return aVotable ? -1 : 1;
    }

    const aTime = a.createdAt?.toDate?.() || a.createdAt || new Date(0);
    const bTime = b.createdAt?.toDate?.() || b.createdAt || new Date(0);
    if (bTime - aTime !== 0) {
      return bTime - aTime;
    }

    const aVotes = a.votes || 0;
    const bVotes = b.votes || 0;
    if (bVotes !== aVotes) {
      return bVotes - aVotes;
    }

    return (a.title || a.id || '').localeCompare((b.title || b.id || ''));
  });

  return suggestions;
}

// ---------------------------------------------------------------------------
// Screenshots (PR D): im Postgres-Modus liegen sie als attachments-Zeilen
// (bytea) statt base64 im Doc. Beim Schreiben dekodieren wir die data-URLs und
// legen je Bild eine Zeile an; beim Lesen bauen wir Proxy-URLs, die der Client
// unverändert als <img src> rendert.
// ---------------------------------------------------------------------------
const DATA_URL_RE = /^data:([\w.+-]+\/[\w.+-]+);base64,(.+)$/s;
// Nur Raster-Bilder werden akzeptiert/ausgeliefert. SVG ist bewusst NICHT dabei:
// als image/svg+xml von der eigenen Origin serviert könnte es Skript ausführen.
const SERVABLE_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

// Legt eine Suggestion im aktiven Backend an und liefert die vergebene ID.
// Kapselt die Backend-Weiche inkl. Screenshot-Ablage, damit die drei Aufrufer
// (öffentlicher Submit, v1-API) nicht je eine eigene Kopie pflegen müssen:
// Felder ohne Postgres-Spalte (approvedBy, screenshots) filtert der Repo-Create
// beim Destructuring heraus, die Bilder werden zu attachments-Zeilen.
async function createSuggestionRecord(tenantId, suggestion) {
  if (!usePostgres()) {
    const docRef = await db.collection('suggestions').add(suggestion);
    return docRef.id;
  }
  const suggestionId = crypto.randomUUID();
  await repos.suggestions.create({ id: suggestionId, ...suggestion });
  await persistScreenshotAttachments(tenantId, 'suggestion', suggestionId, suggestion.screenshots);
  return suggestionId;
}

// Gegenstück für comments. `comment` ist das Firestore-Shape (inkl. Sentinels
// und base64-screenshots); `row` enthält die Felder, die die Postgres-Tabelle
// kennt. Getrennt, weil die beiden Shapes sich bei den Autor-/Freigabefeldern
// unterscheiden und ein gemeinsames Objekt beide verwässern würde.
// Antwort-Shape fuer einen frisch angelegten Kommentar. Unter Postgres liegen
// die Bilder als attachments-Zeilen — kanonisch sind die Proxy-URLs, die auch
// das GET liefert. Das hochgeladene base64 zurueckzuspiegeln waeren bis zu
// 800 KB, die der Client schon hat, in einer anderen Form als beim naechsten
// GET. admin=true, weil beide Aufrufer (Konsole, v1) auch unfreigegebene
// Kommentare sehen duerfen.
async function buildCreatedCommentResponse(commentId, comment, tenant, commentScope, extra = {}) {
  const created = {
    id: commentId,
    ...normalizeCommentData(comment),
    createdAt: new Date(),
    ...extra,
  };
  if (usePostgres()) {
    await attachScreenshotUrls([created], 'comment', tenant, commentScope);
  }
  return created;
}

async function createCommentRecord(tenantId, comment, row) {
  if (!usePostgres()) {
    const commentRef = await db.collection('comments').add(comment);
    return commentRef.id;
  }
  const commentId = crypto.randomUUID();
  await repos.comments.create({ id: commentId, tenantId, ...row });
  await persistScreenshotAttachments(tenantId, 'comment', commentId, comment.screenshots);
  return commentId;
}

// Zeitstempel für einen Schreibvorgang im jeweils aktiven Backend: Firestore
// setzt ihn serverseitig, Postgres braucht ein echtes Date. Einmal an der
// Quelle wählen statt den Sentinel später wieder herauszupatchen — sonst muss
// jedes neue Zeitstempel-Feld daran denken, und ein vergessenes schreibt ein
// Sentinel-Objekt in eine timestamptz-Spalte.
function writeTimestamp() {
  return usePostgres() ? new Date() : admin.firestore.FieldValue.serverTimestamp();
}

async function persistScreenshotAttachments(tenantId, parentType, parentId, dataUrls) {
  if (!usePostgres() || !Array.isArray(dataUrls) || dataUrls.length === 0) return;
  const rows = [];
  for (const url of dataUrls) {
    const m = DATA_URL_RE.exec(typeof url === 'string' ? url : '');
    if (!m || !SERVABLE_IMAGE_TYPES.has(m[1])) continue;
    rows.push({
      tenantId,
      parentType,
      parentId,
      data: Buffer.from(m[2], 'base64'),
      contentType: m[1],
    });
  }
  // Ein Insert für alle Bilder statt einer pro Bild.
  await repos.attachments.createMany(rows);
}

// Wer die URL abrufen darf, haengt vom Lesepfad ab — deshalb ein benannter
// Scope statt eines admin-Booleans:
//   public  offener Proxy, nur fuer freigegebene Parents
//   admin   Tenant-Konsole (Session), auch unfreigegebene — Moderationsvorschau
//   v1      API-Key (comments:read), tenant-gescopt ueber den Key
// Der v1-Pfad braucht eine eigene Route, weil ein API-Key keine Admin-Session
// hat und der Tenant nicht aus der URL, sondern aus dem Schluessel kommt.
const ATTACHMENT_URL_SCOPES = ['public', 'admin', 'v1'];

function attachmentUrl(tenantSlug, id, scope = 'public') {
  if (!ATTACHMENT_URL_SCOPES.includes(scope)) {
    throw new Error(`Unbekannter Attachment-Scope "${scope}"`);
  }
  if (scope === 'v1') {
    // Kein Tenant im Pfad: der Schluessel bestimmt ihn.
    return `/api/v1/attachments/${id}`;
  }
  const base = scope === 'admin' ? `/api/admin/tenants` : `/api/tenants`;
  return `${base}/${encodeURIComponent(tenantSlug)}/attachments/${id}`;
}

// Setzt item.screenshots auf ein Array von Proxy-URLs (batch, tenant-gescopt).
// `scope` waehlt die Route, die der jeweilige Leser abrufen darf — siehe
// attachmentUrl.
async function attachScreenshotUrls(items, parentType, tenant, scope = 'public') {
  if (!usePostgres() || !Array.isArray(items) || items.length === 0) return items;
  const rows = await repos.attachments.listForParents(parentType, items.map((i) => i.id), tenant.id);
  const byParent = {};
  for (const a of rows) {
    (byParent[a.parentId] = byParent[a.parentId] || []).push(attachmentUrl(tenant.slug, a.id, scope));
  }
  for (const item of items) item.screenshots = byParent[item.id] || [];
  return items;
}

// Gemeinsames Streaming: Raster-Whitelist erzwingen (kein aktives SVG),
// nosniff, unveränderlich cachebar.
function serveAttachmentBytes(res, attachment) {
  const contentType = SERVABLE_IMAGE_TYPES.has(attachment.contentType)
    ? attachment.contentType
    : 'application/octet-stream';
  res.setHeader('Content-Type', contentType);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Length', attachment.data.length);
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  return res.end(attachment.data);
}

async function loadPublicSuggestionsForApp(appId, tenantId, userFingerprint) {
  if (usePostgres()) {
    const suggestions = await repos.suggestions.listPublicForApp(appId);
    if (suggestions.length === 0) return [];
    const suggestionIds = suggestions.map((s) => s.id);
    const [commentStatsMap, votedIds] = await Promise.all([
      repos.comments.statsForSuggestions(suggestionIds, tenantId),
      repos.votes.votedSuggestionIds(userFingerprint, suggestionIds, tenantId),
    ]);
    const userVotesSet = new Set(votedIds);
    return sortPublicSuggestions(
      suggestions.map((data) => buildPublicSuggestionResponse(data, commentStatsMap, userVotesSet))
    );
  }

  const suggestionsSnapshot = await db.collection('suggestions')
    .where('appId', '==', appId)
    .where('approved', '==', true)
    .get();

  const suggestionDocs = suggestionsSnapshot.docs
    .filter(doc => getTenantId(doc.data() || {}) === tenantId);

  if (suggestionDocs.length === 0) {
    return [];
  }

  const suggestionIds = suggestionDocs.map(doc => doc.id);

  const [commentDocs, userVoteDocs] = await Promise.all([
    queryCollectionInChunks(db, {
      collectionName: 'comments',
      fieldName: 'suggestionId',
      values: suggestionIds,
    }),
    queryCollectionInChunks(db, {
      collectionName: 'votes',
      fieldName: 'suggestionId',
      values: suggestionIds,
      applyChunkQuery: query => query.where('userFingerprint', '==', userFingerprint),
    })
  ]);

  const commentStatsMap = buildCommentStatsMap(commentDocs, tenantId);
  const userVotesSet = new Set(
    userVoteDocs
      .filter(doc => getTenantId(doc.data() || {}) === tenantId)
      .map(doc => doc.data().suggestionId)
  );

  return sortPublicSuggestions(
    suggestionDocs
      .map(doc => ({ id: doc.id, ...doc.data() }))
      .map(data => buildPublicSuggestionResponse(data, commentStatsMap, userVotesSet))
  );
}

function parseStatusFilter(statusFilter) {
  if (!statusFilter) {
    return { statusList: null };
  }

  const statusList = statusFilter.split(',').map(s => s.trim()).filter(s => RELEASE_STATUSES.includes(s));
  if (statusList.length === 0) {
    return { error: 'Ungültiger Status-Filter' };
  }

  return { statusList };
}

// Normalisiert ein Datumsfeld zu einem JS-Date. Deckt JS-Date (Postgres),
// Firestore-Timestamp (.toDate) und {_seconds} ab; sonst Epoch 0.
function toDateOrEpoch(v) {
  if (v instanceof Date) return v;
  if (v && typeof v.toDate === 'function') return v.toDate();
  if (v && v._seconds != null) return new Date(v._seconds * 1000);
  return new Date(0);
}

function sortPublicReleases(releases) {
  releases.sort((a, b) => {
    // "in Arbeit" und "geplant" gemeinsam chronologisch nach Datum, "veröffentlicht" separat ans Ende
    const statusOrder = { 'in Arbeit': 0, 'geplant': 0, 'veröffentlicht': 1 };
    const aOrder = statusOrder[a.status] ?? 9;
    const bOrder = statusOrder[b.status] ?? 9;
    if (aOrder !== bOrder) return aOrder - bOrder;

    const aDate = toDateOrEpoch(a.releaseDate);
    const bDate = toDateOrEpoch(b.releaseDate);
    return a.status === 'veröffentlicht' ? bDate - aDate : aDate - bDate;
  });

  return releases;
}

async function loadPublicReleasesForApp(appId, tenantId, statusFilter) {
  const { statusList, error } = parseStatusFilter(statusFilter);
  if (error) {
    return { error };
  }

  if (usePostgres()) {
    let releases = await repos.releases.listByApp(appId, tenantId);
    if (statusList) {
      releases = releases.filter((r) => statusList.includes(r.status));
    }
    const releaseIds = releases.map((r) => r.id);
    const suggestionsByRelease = {};
    if (releaseIds.length > 0) {
      const sugs = await repos.suggestions.listApprovedByReleaseIds(releaseIds, tenantId);
      for (const data of sugs) {
        const rid = data.releaseId;
        if (!suggestionsByRelease[rid]) suggestionsByRelease[rid] = [];
        const type = normalizeSuggestionType(data.type);
        suggestionsByRelease[rid].push({
          id: data.id,
          title: data.title,
          type,
          status: data.status || mapLegacyTagToStatus(type, data.tag, data.approved),
          ticketNumber: data.ticketNumber || null,
        });
      }
    }
    return {
      releases: sortPublicReleases(releases.map((r) => ({
        ...r,
        items: suggestionsByRelease[r.id] || [],
      }))),
    };
  }

  let query = db.collection('releases').where('appId', '==', appId);
  if (statusList && statusList.length === 1) {
    query = query.where('status', '==', statusList[0]);
  }

  const releasesSnapshot = await query.get();

  let releases = releasesSnapshot.docs
    .map(doc => ({
      id: doc.id,
      ...doc.data(),
    }))
    .filter(release => getTenantId(release) === tenantId);

  if (statusList && statusList.length > 1) {
    releases = releases.filter(r => statusList.includes(r.status));
  }

  const releaseIds = releases.map(r => r.id);
  const suggestionsByRelease = {};

  if (releaseIds.length > 0) {
    const suggestionDocs = await queryCollectionInChunks(db, {
      collectionName: 'suggestions',
      fieldName: 'releaseId',
      values: releaseIds,
      applyChunkQuery: query => query.where('approved', '==', true),
    });

    suggestionDocs
      .filter(doc => getTenantId(doc.data() || {}) === tenantId)
      .forEach(doc => {
        const data = doc.data();
        const rid = data.releaseId;
        if (!suggestionsByRelease[rid]) suggestionsByRelease[rid] = [];
        const type = normalizeSuggestionType(data.type);
        suggestionsByRelease[rid].push({
          id: doc.id,
          title: data.title,
          type,
          status: data.status || mapLegacyTagToStatus(type, data.tag, data.approved),
          ticketNumber: data.ticketNumber || null,
        });
      });
  }

  return {
    releases: sortPublicReleases(releases.map(r => ({
      ...r,
      items: suggestionsByRelease[r.id] || [],
    }))),
  };
}

function getValidStatusesForType(type, tenant = null) {
  const statuses = type === 'feature' ? FEATURE_STATUSES : TICKET_STATUSES; // tickets and bugs share the same workflow
  return [...statuses, tenant?.status === PRIVATE_TENANT_STATUS ? DEFERRED_STATUS : LATER_STATUS];
}

function mapStatusToLegacyTag(type, status) {
  if (type === 'feature') {
    // Feature statuses map 1:1 to legacy tags (except 'neu')
    if (status === 'neu') return null;
    return FEATURE_TAGS.includes(status) ? status : null;
  }
  // Bug/ticket status → legacy bug tag
  switch (status) {
    case 'neu': return null;
    case 'offen': return 'neu';
    case 'in Bearbeitung': return 'in analyse';
    case 'im Test': return 'in analyse';
    case 'gelöst': return 'behoben';
    case 'geschlossen': return 'nicht reproduzierbar';
    default: return null;
  }
}

function mapLegacyTagToStatus(type, tag, approved) {
  if (type === 'bug' || type === 'ticket') {
    if (!tag && !approved) return 'neu';
    if (!tag && approved) return 'offen';
    switch ((tag || '').trim().toLowerCase()) {
      case 'neu': return 'offen';
      case 'in analyse': return 'in Bearbeitung';
      case 'behoben': return 'gelöst';
      case 'nicht reproduzierbar': return 'geschlossen';
      default: return approved ? 'offen' : 'neu';
    }
  }
  // feature
  if (!tag && !approved) return 'neu';
  if (!tag && approved) return 'wird geprüft';
  switch ((tag || '').trim().toLowerCase()) {
    case 'wird geprüft': return 'wird geprüft';
    case 'wird umgesetzt': return 'wird umgesetzt';
    case 'ist umgesetzt': return 'ist umgesetzt';
    case 'wird nicht umgesetzt': return 'wird nicht umgesetzt';
    default: return approved ? 'wird geprüft' : 'neu';
  }
}

function mapSeverityToPriority(severity) {
  switch ((severity || '').trim().toLowerCase()) {
    case 'low': return 'niedrig';
    case 'medium': return 'mittel';
    case 'high': return 'hoch';
    case 'critical': return 'kritisch';
    default: return 'mittel';
  }
}

async function generateTicketNumber(appId, tenantId = LEGACY_TENANT_ID) {
  if (usePostgres()) {
    const { ticketNumber } = await repos.apps.nextTicketNumber(appId);
    return ticketNumber;
  }

  const counterRef = db.collection('counters').doc(appId);

  const result = await db.runTransaction(async (transaction) => {
    const counterDoc = await transaction.get(counterRef);

    let prefix, nextNumber;
    let resolvedTenantId = tenantId;
    if (counterDoc.exists) {
      prefix = counterDoc.data().prefix;
      nextNumber = counterDoc.data().nextNumber || 1;
      resolvedTenantId = getTenantId({ tenantId: counterDoc.data().tenantId || tenantId });
    } else {
      // Fallback ohne Counter-Dokument: erst das explizite Prefix des Boards,
      // sonst aus dem Namen ableiten. Dieselbe Regel wie beim Import
      // (createSuggestionWithImportedTicketNumber) — sonst entscheidet je nach
      // Reihenfolge der erste Schreiber, welches Prefix ein Board bekommt.
      const appDoc = await transaction.get(db.collection('apps').doc(appId));
      const appData = appDoc.exists ? appDoc.data() : {};
      const appName = appData.name || 'APP';
      prefix = buildTicketPrefix(appData.ticketPrefix, appName);
      nextNumber = 1;
      resolvedTenantId = getTenantId(appData);
    }

    transaction.set(counterRef, {
      prefix,
      nextNumber: nextNumber + 1,
      tenantId: resolvedTenantId,
    }, { merge: true });

    return formatTicketNumber(prefix, nextNumber);
  });

  return result;
}

async function logActivity(ticketId, action, {
  oldValue = null,
  newValue = null,
  detail = null,
  actor = 'admin',
  tenantId = LEGACY_TENANT_ID,
} = {}) {
  try {
    if (usePostgres()) {
      await repos.activity.log({
        tenantId: getTenantId({ tenantId }), ticketId, action, oldValue, newValue, detail, actor,
      });
      return;
    }
    await db.collection('activity').add({
      tenantId: getTenantId({ tenantId }),
      ticketId,
      action,
      oldValue,
      newValue,
      detail,
      actor,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  } catch (error) {
    console.error('Error logging activity:', error.message);
  }
}

// Normalisiert eine Empfängerliste (String oder Array) zu eindeutigen, gültigen Adressen.
function normalizeRecipientList(to) {
  const list = Array.isArray(to) ? to : (to ? [to] : []);
  return [...new Set(
    list
      .map((email) => (typeof email === 'string' ? email.trim().toLowerCase() : ''))
      .filter((email) => isValidEmail(email))
  )];
}

// Ermittelt die Benachrichtigungs-Empfänger für einen Tenant (aktive Owner/Admins).
// Legacy-Daten gehen an den Betreiber; nie an fremde Tenants.
async function resolveNotificationRecipients(tenantId) {
  if (!tenantId || tenantId === LEGACY_TENANT_ID) {
    return normalizeRecipientList(OPERATOR_EMAIL);
  }
  try {
    if (usePostgres()) {
      const emails = await repos.memberships.adminEmails(tenantId);
      return normalizeRecipientList(emails);
    }
    // Schlank: nur aktive Owner/Admins auflösen (keine invites-Query, keine User-Docs
    // für Nicht-Empfänger) — dieser Pfad läuft bei jedem öffentlichen Submit.
    const membershipsSnapshot = await db.collection('memberships')
      .where('tenantId', '==', tenantId)
      .get();
    const admins = membershipsSnapshot.docs
      .map((doc) => doc.data())
      .filter((member) => (member.status || 'active') === 'active')
      .filter((member) => ['owner', 'admin'].includes(normalizeMembershipRole(member.role)));

    const userDocs = await Promise.all(
      [...new Set(admins.map((member) => member.userId).filter(Boolean))]
        .map((userId) => db.collection('users').doc(userId).get())
    );
    const recipients = userDocs
      .map((doc) => (doc.exists ? doc.data() : null))
      .filter((user) => user && (!user.status || user.status === 'active'))
      .map((user) => user.email);
    return normalizeRecipientList(recipients);
  } catch (error) {
    console.error('Failed to resolve tenant notification recipients:', error);
    return [];
  }
}

// Helper function to send admin notification email
async function sendAdminNotificationEmail(suggestionId, title, description, appName, reportMeta = {}, to = null, tenantSlug = null) {
  if (!process.env.RESEND_API_KEY) {
    console.warn('Email not configured - RESEND_API_KEY missing');
    return;
  }

  const recipients = normalizeRecipientList(to);
  if (recipients.length === 0) {
    console.warn('No notification recipients resolved - skipping admin email');
    return;
  }

  const resend = new Resend(process.env.RESEND_API_KEY);
  const adminUrl = adminNotificationUrl(process.env.BASE_URL, tenantSlug);
  const adminButtonLabel = tenantSlug ? 'Zur Konsole' : 'Zum Admin-Bereich';

  const reportTypeLabels = { bug: 'Bug', ticket: 'Ticket', feature: 'Feature' };
  const reportTypeLabel = reportTypeLabels[reportMeta.type] || 'Feature';
  const severityLine = reportMeta.type === 'bug' && reportMeta.severity
    ? `<p style="margin:4px 0;"><strong>Schweregrad:</strong> ${htmlEscape(reportMeta.severity)}</p>`
    : '';

  const replyLine = reportMeta.replyTo
    ? '<p style="margin:12px 0 4px;">Eine Antwort auf diese Mail geht direkt an die Person, die den Eintrag geschickt hat.</p>'
    : '';

  try {
    const { data, error } = await resend.emails.send({
      from: senderAddress(),
      to: recipients,
      ...(reportMeta.replyTo ? { replyTo: reportMeta.replyTo } : {}),
      subject: `Neuer ${reportTypeLabel}-Eintrag wartet auf Freigabe: ${title}`,
      html: wrapEmail({
        heading: `Neuer ${reportTypeLabel}-Eintrag`,
        bodyHtml: `
          <p style="margin:4px 0;"><strong>App:</strong> ${htmlEscape(appName)}</p>
          <p style="margin:4px 0;"><strong>Typ:</strong> ${reportTypeLabel}</p>
          ${severityLine}
          <p style="margin:4px 0;"><strong>Titel:</strong> ${htmlEscape(title)}</p>
          <p style="margin:4px 0;"><strong>Beschreibung:</strong> ${htmlEscape(description)}</p>
          ${replyLine}
          <p style="margin:20px 0 0;">${brandButton(adminUrl, adminButtonLabel)}</p>`,
      }),
    });

    if (error) {
      console.error('Failed to send admin email:', error);
      return;
    }
    console.log('Admin email sent successfully:', data.id);
  } catch (error) {
    console.error('Failed to send admin email:', error.message);
    throw error;
  }
}

async function sendAdminCommentNotificationEmail(suggestionId, suggestionTitle, commentText, appName, to = null, tenantSlug = null) {
  if (!process.env.RESEND_API_KEY) {
    console.warn('Email not configured - RESEND_API_KEY missing');
    return;
  }

  const recipients = normalizeRecipientList(to);
  if (recipients.length === 0) {
    console.warn('No notification recipients resolved - skipping admin comment email');
    return;
  }

  const resend = new Resend(process.env.RESEND_API_KEY);
  const adminUrl = adminNotificationUrl(process.env.BASE_URL, tenantSlug);
  const adminButtonLabel = tenantSlug ? 'Zur Konsole' : 'Zum Admin-Bereich';

  try {
    const { data, error } = await resend.emails.send({
      from: senderAddress(),
      to: recipients,
      subject: `Neuer Kommentar wartet auf Freigabe: ${suggestionTitle}`,
      html: wrapEmail({
        heading: 'Neuer Kommentar wartet auf Freigabe',
        bodyHtml: `
          <p style="margin:4px 0;"><strong>App:</strong> ${htmlEscape(appName)}</p>
          <p style="margin:4px 0;"><strong>Eintrag:</strong> ${htmlEscape(suggestionTitle)}</p>
          <p style="margin:4px 0;"><strong>Kommentar:</strong> ${htmlEscape(commentText)}</p>
          <p style="margin:20px 0 0;">${brandButton(adminUrl, adminButtonLabel)}</p>`,
      }),
    });

    if (error) {
      console.error('Failed to send admin comment email:', error);
      return;
    }
    console.log('Admin comment email sent successfully:', data.id);
  } catch (error) {
    console.error('Failed to send admin comment email:', error.message);
    throw error;
  }
}

// Helper function to send user notification email
async function sendUserNotificationEmail(userEmail, suggestionId, title, status, comment, appName, entryType = 'feature', entryUrl = null, mail = null) {
  if (!process.env.RESEND_API_KEY) {
    console.warn('Email not configured - RESEND_API_KEY missing');
    return;
  }

  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRegex.test(userEmail)) {
    console.warn('Invalid user email format:', userEmail);
    return;
  }

  const resend = new Resend(process.env.RESEND_API_KEY);
  // Tenant-Boards liefern einen fertigen Deep-Link aufs öffentliche Board;
  // der Legacy-Pfad (kein entryUrl) bleibt beim Anker auf der Legacy-Startseite.
  const suggestionUrl = entryUrl || `${process.env.BASE_URL || 'http://localhost:3000'}/#suggestion-${suggestionId}`;

  const statusTexts = {
    approved: 'Genehmigt',
    rejected: 'Abgelehnt',
    commented: 'Neuer Kommentar',
    tag_updated: 'Status aktualisiert',
  };
  const statusText = statusTexts[status] || 'Status aktualisiert';

  const entryLabels = { bug: 'Bug', ticket: 'Ticket', feature: 'Vorschlag' };
  const entryLabel = entryLabels[entryType] || 'Eintrag';

  try {
    const { data, error } = await resend.emails.send({
      from: senderAddress(),
      to: userEmail,
      subject: mail?.subject ?? `Dein ${entryLabel} "${title}" – ${statusText}`,
      html: mail?.html ?? wrapEmail({
        heading: `Update zu deinem ${entryLabel}`,
        bodyHtml: `
          <p style="margin:0 0 12px;font-weight:bold;color:#E06A3A;">${statusText}</p>
          <p style="margin:4px 0;"><strong>${entryLabel}:</strong> ${htmlEscape(title)}</p>
          <p style="margin:4px 0;"><strong>App:</strong> ${htmlEscape(appName)}</p>
          ${comment ? `<p style="margin:4px 0;"><strong>Kommentar:</strong> ${htmlEscape(comment)}</p>` : ''}
          <p style="margin:20px 0 0;">${brandButton(suggestionUrl, 'Eintrag ansehen')}</p>`,
        footnote: 'Du erhältst diese E-Mail, weil du Benachrichtigungen für diesen Eintrag aktiviert hast.',
      }),
    });

    if (error) {
      console.error('Failed to send user notification email:', error);
      return;
    }
    console.log('User notification email sent successfully:', data.id);
  } catch (error) {
    console.error('Failed to send user notification email:', error.message);
    throw error;
  }
}

function buildRequestBaseUrl(req) {
  // Trust the operator-configured BASE_URL above any request header. Host
  // and X-Forwarded-Host are client-controllable and would otherwise let an
  // attacker poison the origin baked into outgoing email login links.
  if (process.env.BASE_URL) {
    return process.env.BASE_URL.replace(/\/+$/, '');
  }

  const protoHeader = req.headers['x-forwarded-proto'];
  const hostHeader = req.headers['x-forwarded-host'] || req.headers.host;
  const proto = Array.isArray(protoHeader) ? protoHeader[0] : protoHeader;
  const host = Array.isArray(hostHeader) ? hostHeader[0] : hostHeader;

  if (host) {
    return `${proto || req.protocol || 'https'}://${host}`;
  }

  return 'http://localhost:3000';
}

async function sendLoginLinkEmail({ to, loginUrl }) {
  if (!process.env.RESEND_API_KEY) {
    console.warn('Login email not configured - RESEND_API_KEY missing');
    throw new Error('Email delivery not configured');
  }

  const resend = new Resend(process.env.RESEND_API_KEY);

  const { data, error } = await resend.emails.send({
    from: senderAddress(),
    to,
    subject: 'Dein Login-Link für Roadlight',
    html: wrapEmail({
      heading: 'Bei Roadlight einloggen',
      bodyHtml: `
        <p style="margin:0 0 20px;">Klick auf den Button, um dich anzumelden:</p>
        <p style="margin:0;">${brandButton(loginUrl, 'Einloggen')}</p>`,
      footnote: 'Der Link ist 15 Minuten gültig und kann nur einmal verwendet werden. Falls du das nicht angefordert hast, ignoriere diese E-Mail.',
    }),
  });

  if (error) {
    console.error('Failed to send login link email:', error);
    throw new Error('Failed to send login link email');
  }

  console.log('Login link email sent successfully:', data.id);
  return data;
}

async function sendTenantInviteEmail({ to, tenantName, role, acceptUrl }) {
  if (!process.env.RESEND_API_KEY) {
    console.warn('Invite email not configured - RESEND_API_KEY missing');
    throw new Error('Email delivery not configured');
  }

  const resend = new Resend(process.env.RESEND_API_KEY);
  const roleLabel = normalizeMembershipRole(role);

  const { data, error } = await resend.emails.send({
    from: senderAddress(),
    to,
    subject: `Einladung zu ${tenantName} auf Roadlight`,
    html: wrapEmail({
      heading: 'Du wurdest eingeladen',
      bodyHtml: `
        <p style="margin:0 0 20px;">Du wurdest als <strong>${htmlEscape(roleLabel)}</strong> in den Workspace <strong>${htmlEscape(tenantName)}</strong> eingeladen.</p>
        <p style="margin:0;">${brandButton(acceptUrl, 'Einladung annehmen')}</p>`,
      footnote: 'Der Link ist 7 Tage gültig und kann nur einmal verwendet werden.',
    }),
  });

  if (error) {
    console.error('Failed to send tenant invite email:', error);
    throw new Error('Failed to send tenant invite email');
  }

  console.log('Tenant invite email sent successfully:', data.id);
  return data;
}

// Helper function to generate user fingerprint
function generateUserFingerprint(req) {
  const ip = req.headers['x-forwarded-for'] || req.connection.remoteAddress;
  const userAgent = req.headers['user-agent'] || '';
  return `${ip}_${Buffer.from(userAgent).toString('base64').slice(0, 10)}`;
}

async function createUserSession(userId, now = new Date()) {
  const sessionToken = buildInviteToken();
  const sessionData = buildSessionData({
    userId,
    token: sessionToken,
    now,
  });

  let sessionId;
  if (usePostgres()) {
    sessionId = crypto.randomUUID();
    await repos.sessions.create({
      id: sessionId,
      userId,
      tokenHash: sessionData.tokenHash,
      expiresAt: sessionData.expiresAt,
    });
  } else {
    const sessionRef = db.collection('sessions').doc();
    await sessionRef.create(sessionData);
    sessionId = sessionRef.id;
  }
  return {
    sessionToken,
    session: {
      id: sessionId,
      userId,
      expiresAt: sessionData.expiresAt,
    },
  };
}

// Persistiert einen Magic-Link und liefert dessen id (Backend-agnostisch).
async function persistLoginLink(loginLinkData) {
  if (usePostgres()) {
    const id = crypto.randomUUID();
    await repos.loginLinks.create({
      id,
      email: loginLinkData.email,
      tokenHash: loginLinkData.tokenHash,
      redirectUrl: loginLinkData.redirectUrl,
      expiresAt: loginLinkData.expiresAt,
    });
    return id;
  }
  const docRef = await db.collection('loginLinks').add(loginLinkData);
  return docRef.id;
}

async function loadMemberTenants(userId) {
  if (usePostgres()) {
    const memberships = await repos.memberships.listByUser(userId); // nur status='active'
    const tenantIds = [...new Set(memberships.map((m) => m.tenantId).filter(Boolean))];
    const tenants = await Promise.all(tenantIds.map((id) => repos.tenants.findById(id)));
    const tenantsById = {};
    tenants.forEach((t) => { if (t && isMemberTenant(t)) tenantsById[t.id] = t; });
    return memberships
      .filter((m) => tenantsById[m.tenantId])
      .map((m) => {
        const tenant = tenantsById[m.tenantId];
        return {
          membershipId: m.id,
          role: normalizeMembershipRole(m.role),
          tenant: {
            id: tenant.id,
            slug: tenant.slug || tenant.id,
            name: tenant.displayName || tenant.name || tenant.id,
          },
        };
      })
      .sort((a, b) => (a.tenant.name || '').localeCompare(b.tenant.name || ''));
  }

  const membershipsSnapshot = await db.collection('memberships')
    .where('userId', '==', userId)
    .where('status', '==', 'active')
    .get();

  const memberships = membershipsSnapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
  const tenantDocs = await Promise.all(
    [...new Set(memberships.map(membership => membership.tenantId).filter(Boolean))]
      .map(tenantId => db.collection('tenants').doc(tenantId).get())
  );

  const tenantsById = {};
  tenantDocs.forEach(doc => {
    if (doc.exists && isMemberTenant(doc.data() || {})) {
      tenantsById[doc.id] = { id: doc.id, ...doc.data() };
    }
  });

  return memberships
    .filter(membership => tenantsById[membership.tenantId])
    .map(membership => {
      const tenant = tenantsById[membership.tenantId];
      return {
        membershipId: membership.id,
        role: normalizeMembershipRole(membership.role),
        tenant: {
          id: tenant.id,
          slug: tenant.slug || tenant.id,
          name: tenant.displayName || tenant.name || tenant.id,
        },
      };
    })
    .sort((a, b) => (a.tenant.name || '').localeCompare(b.tenant.name || ''));
}

async function resolvePendingInviteByToken(token) {
  const tokenHash = buildInviteTokenHash(token || '');

  if (usePostgres()) {
    const invite = await repos.invites.findByTokenHash(tokenHash);
    if (!invite) {
      return { errorStatus: 404, error: 'Invite not found' };
    }
    if (invite.status !== 'pending') {
      return { errorStatus: 410, error: 'Invite is no longer pending' };
    }
    if (isInviteExpired(invite)) {
      return { errorStatus: 410, error: 'Invite has expired' };
    }
    const tenant = await findActiveTenantById(invite.tenantId);
    if (!tenant) {
      return { errorStatus: 404, error: 'Tenant not found' };
    }
    return { inviteId: invite.id, invite, tenant };
  }

  const snapshot = await db.collection('invites')
    .where('tokenHash', '==', tokenHash)
    .limit(2)
    .get();

  if (snapshot.size > 1) {
    throw new Error('Multiple invites found for token');
  }

  if (snapshot.empty) {
    return { errorStatus: 404, error: 'Invite not found' };
  }

  const inviteDoc = snapshot.docs[0];
  const invite = inviteDoc.data() || {};
  if (invite.status !== 'pending') {
    return { errorStatus: 410, error: 'Invite is no longer pending' };
  }

  if (isInviteExpired(invite)) {
    return { errorStatus: 410, error: 'Invite has expired' };
  }

  const tenant = await findActiveTenantById(invite.tenantId);
  if (!tenant) {
    return { errorStatus: 404, error: 'Tenant not found' };
  }

  return { inviteDoc, invite, tenant };
}

function buildPublicInviteResponse(invite, tenant) {
  return {
    email: invite.email,
    role: normalizeMembershipRole(invite.role),
    expiresAt: invite.expiresAt,
    tenant: {
      id: tenant.id,
      slug: tenant.slug || tenant.id,
      name: tenant.displayName || tenant.name || tenant.id,
    },
  };
}

function buildSignupWorkspaceConfig(body = {}) {
  let email;
  try {
    email = normalizeInviteEmail(body.email);
  } catch (error) {
    throw new Error(error.message || 'Invalid email');
  }

  const tenantName = cleanTenantSettingText(body.workspaceName || body.tenantName, '');
  if (!tenantName) {
    throw new Error('Workspace name is required');
  }

  return buildTenantProvisionConfig({
    tenantName,
    tenantSlug: body.workspaceSlug || body.tenantSlug,
    appName: body.boardName || body.appName || `${tenantName} Board`,
    ticketPrefix: body.ticketPrefix,
  });
}

async function resolvePendingLoginLinkByToken(token) {
  const tokenHash = buildInviteTokenHash(token || '');

  if (usePostgres()) {
    const loginLink = await repos.loginLinks.findByTokenHash(tokenHash); // nur status='pending'
    if (!loginLink) {
      return { errorStatus: 404, error: 'Login link not found' };
    }
    if (isLoginLinkExpired(loginLink)) {
      return { errorStatus: 410, error: 'Login link has expired' };
    }
    const user = await repos.users.findByEmail(loginLink.email);
    if (!user) {
      return { errorStatus: 404, error: 'User not found' };
    }
    if (user.status && user.status !== 'active') {
      return { errorStatus: 403, error: 'User is disabled' };
    }
    return { loginLinkId: loginLink.id, loginLink, user };
  }

  const snapshot = await db.collection('loginLinks')
    .where('tokenHash', '==', tokenHash)
    .limit(2)
    .get();

  if (snapshot.size > 1) {
    throw new Error('Multiple login links found for token');
  }

  if (snapshot.empty) {
    return { errorStatus: 404, error: 'Login link not found' };
  }

  const loginLinkDoc = snapshot.docs[0];
  const loginLink = loginLinkDoc.data() || {};
  if (loginLink.status !== 'pending') {
    return { errorStatus: 410, error: 'Login link is no longer pending' };
  }

  if (isLoginLinkExpired(loginLink)) {
    return { errorStatus: 410, error: 'Login link has expired' };
  }

  const userSnapshot = await db.collection('users')
    .where('email', '==', loginLink.email)
    .limit(1)
    .get();

  if (userSnapshot.empty) {
    return { errorStatus: 404, error: 'User not found' };
  }

  const userDoc = userSnapshot.docs[0];
  const user = { id: userDoc.id, ...userDoc.data() };
  if (user.status && user.status !== 'active') {
    return { errorStatus: 403, error: 'User is disabled' };
  }

  return { loginLinkDoc, loginLink, user };
}

const EMAIL_QUOTA_EXCEEDED = {
  error: 'Für diese E-Mail-Adresse wurden gerade zu viele Login-Links angefordert. Bitte versuche es später erneut.',
  code: 'email_rate_limited',
};

// Limit pro E-Mail-Adresse: zählt die jüngsten login_links in der DB, damit es
// anders als rateLimit() instanzübergreifend greift. Nur Postgres — Firestore
// bedient die Tenant-Anmeldung produktiv nicht mehr.
async function isLoginLinkQuotaExceeded(email) {
  if (!usePostgres()) return false;
  const now = new Date();
  const since = new Date(now.getTime() - EMAIL_QUOTA_LOOKBACK_MS);
  const createdAtList = await repos.loginLinks.listCreatedAtSince(email, since);
  return isEmailQuotaExceeded(createdAtList, now);
}

// Public: Turnstile-Site-Key für die Formulare (null = Turnstile aus)
app.get('/api/auth/bot-protection', (req, res) => {
  // Ändert sich nur mit der Env: CDN-Cache spart den Function-Aufruf pro Seitenaufruf.
  res.set('Cache-Control', 'public, max-age=60, s-maxage=300');
  res.json({ turnstileSiteKey: turnstileConfig()?.siteKey || null });
});

// Logout widerruft die Session serverseitig. Antwortet immer 204, damit
// weder Token-Existenz noch Fehler nach außen sichtbar werden.
app.post('/api/auth/logout', async (req, res) => {
  try {
    const sessionToken = req.headers['x-user-session'];
    if (sessionToken && !Array.isArray(sessionToken)) {
      const tokenHash = buildInviteTokenHash(sessionToken);
      if (usePostgres()) {
        const session = await repos.sessions.findByTokenHash(tokenHash);
        if (session) await repos.sessions.revoke(session.id);
      } else {
        const snapshot = await db.collection('sessions')
          .where('tokenHash', '==', tokenHash)
          .where('status', '==', 'active')
          .limit(2)
          .get();
        await Promise.all(snapshot.docs.map(doc =>
          doc.ref.set({ status: 'revoked', updatedAt: new Date() }, { merge: true })));
      }
    }
  } catch (error) {
    console.error('Error revoking session:', error);
  }
  res.status(204).end();
});

// Public auth: request a one-time login link for an existing invited user
app.post('/api/auth/login-links', rateLimit(60000, 5), requireHumanForm({ minFillMs: 1500, action: 'login' }), async (req, res) => {
  try {
    let email;
    try {
      email = normalizeInviteEmail(req.body?.email);
    } catch (error) {
      return res.status(400).json({ error: error.message || 'Invalid email' });
    }

    let user;
    if (usePostgres()) {
      user = await repos.users.findByEmail(email);
    } else {
      const userSnapshot = await db.collection('users').where('email', '==', email).limit(1).get();
      user = userSnapshot.empty ? null : { id: userSnapshot.docs[0].id, ...userSnapshot.docs[0].data() };
    }

    if (!user) {
      return res.status(404).json({ error: 'No user found for this email' });
    }
    if (user.status && user.status !== 'active') {
      return res.status(403).json({ error: 'User is disabled' });
    }
    if (await isLoginLinkQuotaExceeded(email)) {
      return res.status(429).json(EMAIL_QUOTA_EXCEEDED);
    }

    const token = buildInviteToken();
    const loginLinkData = buildLoginLinkData({
      email,
      token,
      redirectUrl: req.body?.redirectUrl,
      now: new Date(),
    });

    const loginLinkId = await persistLoginLink(loginLinkData);
    const loginUrl = `${buildRequestBaseUrl(req)}/login.html?token=${encodeURIComponent(token)}`;
    await sendLoginLinkEmail({ to: email, loginUrl });

    res.status(201).json({
      id: loginLinkId,
      email,
      expiresAt: loginLinkData.expiresAt,
      delivery: 'email',
    });
  } catch (error) {
    console.error('Error creating login link:', error);
    res.status(500).json({ error: 'Failed to create login link' });
  }
});

// Public signup: create a new workspace and send the owner a magic login link
app.post('/api/signup/workspaces', rateLimit(60000, 3), requireHumanForm({ minFillMs: 3000, action: 'signup' }), async (req, res) => {
  try {
    if (req.body?.confirmBusinessCustomer !== true) {
      return res.status(400).json({
        error: 'Roadlight richtet sich ausschließlich an Unternehmer. Bitte bestätige die geschäftliche Nutzung.',
        code: 'business_customer_required',
      });
    }
    let email;
    let config;
    try {
      email = normalizeInviteEmail(req.body?.email);
      config = buildSignupWorkspaceConfig(req.body || {});
    } catch (error) {
      return res.status(400).json({ error: error.message || 'Invalid signup data' });
    }
    if (await isLoginLinkQuotaExceeded(email)) {
      return res.status(429).json(EMAIL_QUOTA_EXCEEDED);
    }

    const now = new Date();
    let appId, userId, membershipId;

    if (usePostgres()) {
      // Fast-Path-Checks für freundliche 409 (die Transaktion ist die autoritäre
      // Absicherung gegen Races).
      const [byId, bySlug, existingUser] = await Promise.all([
        repos.tenants.findById(config.tenantId),
        repos.tenants.findBySlug(config.tenantSlug),
        repos.users.findByEmail(email),
      ]);
      if (byId || bySlug) {
        return res.status(409).json({ error: 'Workspace slug already exists' });
      }
      if (existingUser) {
        const memberships = await repos.memberships.listByUser(existingUser.id); // nur active
        if (memberships.length > 0) {
          return res.status(409).json({ error: 'A workspace already exists for this email' });
        }
      }

      appId = crypto.randomUUID();
      membershipId = crypto.randomUUID();
      try {
        // Atomar; löst User auf + erzwingt "ein Workspace pro E-Mail" in der Transaktion.
        const provisioned = await repos.provisioning.provisionWorkspace({
          tenantId: config.tenantId,
          tenantName: config.tenantName,
          tenantSlug: config.tenantSlug,
          appId,
          appName: config.appName,
          appDescription: buildBoardDescription(config.tenantName),
          appSlug: config.appSlug,
          ticketPrefix: config.ticketPrefix,
          email,
          membershipId,
          businessCustomerConfirmedBy: email,
        });
        userId = provisioned.userId;
      } catch (error) {
        if (error.code === 'WORKSPACE_EXISTS') {
          return res.status(409).json({ error: 'A workspace already exists for this email' });
        }
        if (error.code === '23505') { // unique_violation (Tenant-Slug/E-Mail-Race)
          return res.status(409).json({ error: 'Workspace slug already exists' });
        }
        throw error;
      }
    } else {
      const [tenantDoc, slugSnapshot, existingUserSnapshot] = await Promise.all([
        db.collection('tenants').doc(config.tenantId).get(),
        db.collection('tenants').where('slug', '==', config.tenantSlug).limit(1).get(),
        db.collection('users').where('email', '==', email).limit(1).get(),
      ]);

      if (tenantDoc.exists || !slugSnapshot.empty) {
        return res.status(409).json({ error: 'Workspace slug already exists' });
      }

      if (!existingUserSnapshot.empty) {
        const existingUserId = existingUserSnapshot.docs[0].id;
        const existingMemberships = await db.collection('memberships')
          .where('userId', '==', existingUserId)
          .where('status', '==', 'active')
          .limit(1)
          .get();

        if (!existingMemberships.empty) {
          return res.status(409).json({ error: 'A workspace already exists for this email' });
        }
      }

      const timestamp = admin.firestore.FieldValue.serverTimestamp();
      const docs = buildTenantProvisionDocuments(config, timestamp);
      docs.tenant.businessCustomerConfirmedAt = timestamp;
      docs.tenant.businessCustomerConfirmedBy = email;
      const tenantRef = db.collection('tenants').doc(config.tenantId);
      const appRef = db.collection('apps').doc();
      const counterRef = db.collection('counters').doc(appRef.id);
      const userRef = existingUserSnapshot.empty
        ? db.collection('users').doc()
        : existingUserSnapshot.docs[0].ref;
      const membershipRef = db.collection('memberships').doc();

      const batch = db.batch();
      batch.create(tenantRef, docs.tenant);
      batch.create(appRef, docs.app);
      batch.create(counterRef, docs.counter);

      if (existingUserSnapshot.empty) {
        batch.create(userRef, buildUserData({ email, displayName: email, now }));
      } else {
        batch.set(userRef, { status: 'active', updatedAt: now }, { merge: true });
      }

      batch.create(membershipRef, {
        ...buildMembershipData({ tenantId: config.tenantId, userId: userRef.id, role: 'owner', now }),
        email,
      });
      await batch.commit();

      appId = appRef.id;
      userId = userRef.id;
      membershipId = membershipRef.id;
    }

    const token = buildInviteToken();
    const loginLinkData = buildLoginLinkData({
      email,
      token,
      redirectUrl: `/tenant-admin.html?tenant=${encodeURIComponent(config.tenantSlug)}&onboarding=1`,
      now,
    });
    const loginLinkId = await persistLoginLink(loginLinkData);
    const signupLoginUrl = `${buildRequestBaseUrl(req)}/login.html?token=${encodeURIComponent(token)}`;
    // Der Workspace ist an diesem Punkt bereits atomar angelegt. Scheitert nur
    // der Mailversand, darf der Signup NICHT in einen 500 kippen — sonst
    // existiert ein Workspace, den der Nutzer für gescheitert hält und (wegen
    // "ein Workspace pro E-Mail") nicht per Re-Signup wiederholen kann. Wir
    // liefern 201 mit delivery:'failed'; der Nutzer holt den Login-Link dann
    // über "Anmelden".
    let emailDelivered = true;
    try {
      await sendLoginLinkEmail({ to: email, loginUrl: signupLoginUrl });
    } catch (mailError) {
      emailDelivered = false;
      console.error('Signup: Login-Mail konnte nicht gesendet werden:', mailError.message);
    }
    const delivery = emailDelivered ? 'email' : 'failed';

    res.status(201).json({
      tenant: {
        id: config.tenantId,
        slug: config.tenantSlug,
        name: config.tenantName,
      },
      app: {
        id: appId,
        slug: config.appSlug,
        name: config.appName,
      },
      user: {
        id: userId,
        email,
      },
      membership: {
        id: membershipId,
        role: 'owner',
      },
      loginLink: {
        id: loginLinkId,
        expiresAt: loginLinkData.expiresAt,
        delivery,
      },
      urls: {
        tenantAdmin: `/tenant-admin.html?tenant=${encodeURIComponent(config.tenantSlug)}`,
      },
      delivery,
    });
  } catch (error) {
    console.error('Error creating signup workspace:', error);
    res.status(500).json({ error: 'Failed to create workspace' });
  }
});

// Public auth: consume a one-time login link and create a user session
app.post('/api/auth/login-links/:token/consume', rateLimit(60000, 10), async (req, res) => {
  try {
    const resolved = await resolvePendingLoginLinkByToken(req.params.token);
    if (resolved.error) {
      return res.status(resolved.errorStatus).json({ error: resolved.error });
    }

    const now = new Date();
    // Session zuerst, dann den Link atomar claimen. So bleibt der Link bei einem
    // Fehler der Session-Erzeugung pending (retrybar); ein konkurrierender
    // Request, der den Link zuerst claimt, führt hier zu 410 + Rücknahme der
    // gerade erzeugten (verwaisten) Session.
    const { sessionToken, session } = await createUserSession(resolved.user.id, now);
    if (usePostgres()) {
      const claimed = await repos.loginLinks.consume(resolved.loginLinkId);
      if (!claimed) {
        await repos.sessions.revoke(session.id);
        return res.status(410).json({ error: 'Login link is no longer pending' });
      }
    } else {
      await resolved.loginLinkDoc.ref.set({
        status: 'consumed',
        consumedAt: now,
        updatedAt: now,
        consumedUserId: resolved.user.id,
      }, { merge: true });
    }

    const tenants = await loadMemberTenants(resolved.user.id);
    const firstTenant = tenants[0]?.tenant || null;
    const redirectUrl = resolved.loginLink.redirectUrl || (
      firstTenant
        ? `/tenant-admin.html?tenant=${encodeURIComponent(firstTenant.slug || firstTenant.id)}`
        : null
    );

    res.json({
      success: true,
      sessionToken,
      session,
      user: {
        id: resolved.user.id,
        email: resolved.user.email,
        displayName: resolved.user.displayName || resolved.user.email,
      },
      tenants,
      urls: {
        tenantAdmin: redirectUrl,
      },
    });
  } catch (error) {
    console.error('Error consuming login link:', error);
    res.status(500).json({ error: 'Failed to consume login link' });
  }
});

// Public auth: describe the current admin/session context for role-aware UI
app.get('/api/auth/session', async (req, res) => {
  try {
    const sessionAuth = await resolveSessionAuth(req);
    if (sessionAuth) {
      const tenants = await loadMemberTenants(sessionAuth.user.id);
      return res.json({
        authType: 'user',
        platformRole: null,
        user: {
          id: sessionAuth.user.id,
          email: sessionAuth.user.email,
          displayName: sessionAuth.user.displayName || sessionAuth.user.email,
        },
        memberships: tenants.map(item => ({
          membershipId: item.membershipId,
          role: item.role,
          tenantId: item.tenant.id,
          tenantSlug: item.tenant.slug || item.tenant.id,
          tenantName: item.tenant.name,
        })),
      });
    }

    if (hasValidAdminPassword(req)) {
      return res.json({
        authType: 'platform',
        platformRole: 'super_admin',
        user: {
          id: 'platform-admin',
          email: 'platform-admin',
          displayName: 'Platform Admin',
        },
        memberships: [],
      });
    }

    return res.status(401).json({ error: 'Unauthorized - Session required' });
  } catch (error) {
    console.error('Error loading auth session:', error);
    res.status(500).json({ error: 'Failed to load auth session' });
  }
});

// Public invite: inspect a pending invite token
app.get('/api/invites/:token', async (req, res) => {
  try {
    const resolved = await resolvePendingInviteByToken(req.params.token);
    if (resolved.error) {
      return res.status(resolved.errorStatus).json({ error: resolved.error });
    }

    res.json(buildPublicInviteResponse(resolved.invite, resolved.tenant));
  } catch (error) {
    console.error('Error resolving invite:', error);
    res.status(500).json({ error: 'Failed to resolve invite' });
  }
});

// Public invite: accept a pending invite token
app.post('/api/invites/:token/accept', rateLimit(60000, 10), async (req, res) => {
  try {
    const resolved = await resolvePendingInviteByToken(req.params.token);
    if (resolved.error) {
      return res.status(resolved.errorStatus).json({ error: resolved.error });
    }

    const { inviteDoc, invite, tenant } = resolved;
    const now = new Date();
    const displayName = typeof req.body?.displayName === 'string'
      ? req.body.displayName.trim().replace(/\s+/g, ' ')
      : '';

    const membershipRole = normalizeMembershipRole(invite.role);
    let userId, membershipId;

    if (usePostgres()) {
      // Atomar (Invite-Claim + User-Upsert + Membership-Upsert) — in db/ gekapselt.
      // Reaktiviert einen ggf. deaktivierten User, damit die Session gültig ist.
      let accepted;
      try {
        accepted = await repos.provisioning.acceptInvite({
          tenantId: tenant.id,
          inviteId: resolved.inviteId,
          email: invite.email,
          displayName,
          role: membershipRole,
        });
      } catch (error) {
        if (error.code === 'INVITE_NOT_PENDING') {
          return res.status(410).json({ error: 'Invite is no longer pending' });
        }
        throw error;
      }
      userId = accepted.userId;
      membershipId = accepted.membershipId;
    } else {
      const existingUser = await db.collection('users')
        .where('email', '==', invite.email)
        .limit(1)
        .get();

      const userRef = existingUser.empty
        ? db.collection('users').doc()
        : existingUser.docs[0].ref;
      userId = userRef.id;

      const existingMembership = await db.collection('memberships')
        .where('tenantId', '==', tenant.id)
        .where('userId', '==', userId)
        .limit(1)
        .get();

      const membershipRef = existingMembership.empty
        ? db.collection('memberships').doc()
        : existingMembership.docs[0].ref;

      const batch = db.batch();
      if (existingUser.empty) {
        batch.create(userRef, buildUserData({ email: invite.email, displayName, now }));
      } else if (displayName && !existingUser.docs[0].data()?.displayName) {
        batch.set(userRef, { displayName, updatedAt: now }, { merge: true });
      }

      const membershipData = buildMembershipData({ tenantId: tenant.id, userId, role: invite.role, now });
      if (existingMembership.empty) {
        batch.create(membershipRef, membershipData);
      } else {
        batch.set(membershipRef, { role: membershipData.role, status: 'active', updatedAt: now }, { merge: true });
      }

      batch.set(inviteDoc.ref, {
        status: 'accepted',
        acceptedAt: now,
        updatedAt: now,
        acceptedUserId: userId,
      }, { merge: true });

      await batch.commit();
      membershipId = membershipRef.id;
    }

    const { sessionToken, session } = await createUserSession(userId, new Date());

    res.json({
      success: true,
      sessionToken,
      session,
      user: {
        id: userId,
        email: invite.email,
        displayName: displayName || invite.email,
      },
      membership: {
        id: membershipId,
        tenantId: tenant.id,
        role: membershipRole,
        status: 'active',
      },
      tenant: {
        id: tenant.id,
        slug: tenant.slug || tenant.id,
        name: tenant.displayName || tenant.name || tenant.id,
      },
      urls: {
        tenantAdmin: `/tenant-admin.html?tenant=${encodeURIComponent(tenant.slug || tenant.id)}`,
      },
    });
  } catch (error) {
    console.error('Error accepting invite:', error);
    res.status(500).json({ error: 'Failed to accept invite' });
  }
});

// SaaS public: resolve an active tenant by slug
app.get('/api/tenants/:tenantSlug', async (req, res) => {
  try {
    const tenantSlug = parseSlugParam(req.params.tenantSlug);
    if (!tenantSlug) {
      return res.status(400).json({ error: 'Invalid tenant slug' });
    }

    const tenant = await findActiveTenantBySlug(tenantSlug);
    if (!tenant) {
      return res.status(404).json({ error: 'Tenant not found' });
    }

    // Reduziertes, öffentliches Shape — Billing-/Stripe-Felder (Kunden-/Abo-IDs
    // und -Status) gehören NICHT in eine öffentliche Antwort.
    // Badge nur, wenn Premium live ist UND der Workspace nicht Pro ist — dieselbe
    // Gate-Logik wie die übrigen Pro-Features (respektiert BILLING_ENFORCED), also
    // in der Beta kein Badge.
    res.json({
      id: tenant.id,
      name: tenant.name,
      displayName: tenant.displayName,
      slug: tenant.slug,
      status: tenant.status,
      plan: tenant.plan || 'free',
      showBadge: billing.requiresProUpgrade(tenant, { postgres: usePostgres() }),
    });
  } catch (error) {
    console.error('Error fetching tenant:', error);
    res.status(500).json({ error: 'Failed to fetch tenant' });
  }
});

// SaaS public: get apps for an active tenant
app.get('/api/tenants/:tenantSlug/apps', async (req, res) => {
  try {
    const tenantSlug = parseSlugParam(req.params.tenantSlug);
    if (!tenantSlug) {
      return res.status(400).json({ error: 'Invalid tenant slug' });
    }

    const tenant = await findActiveTenantBySlug(tenantSlug);
    if (!tenant) {
      return res.status(404).json({ error: 'Tenant not found' });
    }

    const apps = await loadTenantApps(tenant.id);
    res.json(apps);
  } catch (error) {
    console.error('Error fetching tenant apps:', error);
    res.status(500).json({ error: 'Failed to fetch tenant apps' });
  }
});

// SaaS public: resolve one tenant app by slug
app.get('/api/tenants/:tenantSlug/apps/:appSlug', async (req, res) => {
  try {
    const tenantSlug = parseSlugParam(req.params.tenantSlug);
    const appSlug = parseSlugParam(req.params.appSlug);
    if (!tenantSlug || !appSlug) {
      return res.status(400).json({ error: 'Invalid tenant or app slug' });
    }

    const tenant = await findActiveTenantBySlug(tenantSlug);
    if (!tenant) {
      return res.status(404).json({ error: 'Tenant not found' });
    }

    const tenantApp = await findTenantAppBySlug(tenant.id, appSlug);
    if (!tenantApp) {
      return res.status(404).json({ error: 'App not found' });
    }

    res.json(tenantApp);
  } catch (error) {
    console.error('Error fetching tenant app:', error);
    res.status(500).json({ error: 'Failed to fetch tenant app' });
  }
});

// SaaS public: get suggestions for a tenant app slug
app.get('/api/tenants/:tenantSlug/apps/:appSlug/suggestions', async (req, res) => {
  try {
    const tenantSlug = parseSlugParam(req.params.tenantSlug);
    const appSlug = parseSlugParam(req.params.appSlug);
    if (!tenantSlug || !appSlug) {
      return res.status(400).json({ error: 'Invalid tenant or app slug' });
    }

    const { tenant, tenantApp, errorStatus, error } = await resolveTenantAndAppBySlug({ tenantSlug, appSlug });
    if (error) {
      return res.status(errorStatus).json({ error });
    }

    const suggestions = await loadPublicSuggestionsForApp(
      tenantApp.id,
      tenant.id,
      generateUserFingerprint(req)
    );
    await attachScreenshotUrls(suggestions, 'suggestion', tenant);

    res.json(suggestions);
  } catch (error) {
    console.error('Error fetching tenant suggestions:', error);
    res.status(500).json({ error: 'Failed to fetch tenant suggestions' });
  }
});

// SaaS public: create a suggestion for a tenant app slug
app.post('/api/tenants/:tenantSlug/apps/:appSlug/suggestions', rateLimit(60000, 3), async (req, res) => {
  try {
    const tenantSlug = parseSlugParam(req.params.tenantSlug);
    const appSlug = parseSlugParam(req.params.appSlug);
    if (!tenantSlug || !appSlug) {
      return res.status(400).json({ error: 'Invalid tenant or app slug' });
    }

    const { tenant, tenantApp, errorStatus, error } = await resolveTenantAndAppBySlug({ tenantSlug, appSlug });
    if (error) {
      return res.status(errorStatus).json({ error });
    }

    const userFingerprint = generateUserFingerprint(req);
    const { suggestion, error: suggestionError } = buildSuggestionFromRequest(
      req.body,
      tenantApp.id,
      userFingerprint,
      tenant.id
    );
    if (suggestionError) {
      return res.status(400).json({ error: suggestionError });
    }

    suggestion.ticketNumber = await generateTicketNumber(tenantApp.id, tenant.id);

    const suggestionId = await createSuggestionRecord(tenant.id, suggestion);

    await logActivity(suggestionId, 'created', {
      detail: `${suggestion.type === 'bug' ? 'Bug' : suggestion.type === 'ticket' ? 'Ticket' : 'Vorschlag'} "${suggestion.title}" erstellt`,
      actor: `user:${userFingerprint}`,
      tenantId: tenant.id,
    });

    try {
      const recipients = await resolveNotificationRecipients(tenant.id);
      await sendAdminNotificationEmail(
        suggestionId,
        suggestion.title,
        suggestion.description,
        tenantApp.name,
        { type: suggestion.type, severity: suggestion.severity || null, replyTo: submitterReplyTo(suggestion) },
        recipients,
        tenantSlug
      );
    } catch (emailError) {
      console.error('Error sending notification email:', emailError);
    }

    const typeMessages = {
      bug: 'Bug erfolgreich gemeldet. Er wird geprüft und dann freigegeben.',
      ticket: 'Ticket erfolgreich erstellt. Es wird geprüft und dann freigegeben.',
      feature: 'Vorschlag erfolgreich eingereicht. Er wird geprüft und dann freigegeben.',
    };

    res.status(201).json({
      id: suggestionId,
      ...suggestion,
      createdAt: new Date(),
      message: typeMessages[suggestion.type] || typeMessages.feature
    });
  } catch (error) {
    console.error('Error creating tenant suggestion:', error);
    res.status(500).json({ error: 'Failed to create suggestion' });
  }
});

// SaaS public: get releases for a tenant app slug
app.get('/api/tenants/:tenantSlug/apps/:appSlug/releases', async (req, res) => {
  try {
    const tenantSlug = parseSlugParam(req.params.tenantSlug);
    const appSlug = parseSlugParam(req.params.appSlug);
    if (!tenantSlug || !appSlug) {
      return res.status(400).json({ error: 'Invalid tenant or app slug' });
    }

    const tenant = await findActiveTenantBySlug(tenantSlug);
    if (!tenant) {
      return res.status(404).json({ error: 'Tenant not found' });
    }

    const tenantApp = await findTenantAppBySlug(tenant.id, appSlug);
    if (!tenantApp) {
      return res.status(404).json({ error: 'App not found' });
    }

    const { releases, error } = await loadPublicReleasesForApp(
      tenantApp.id,
      tenant.id,
      req.query.status
    );

    if (error) {
      return res.status(400).json({ error });
    }

    res.json(releases);
  } catch (error) {
    console.error('Error fetching tenant releases:', error);
    res.status(500).json({ error: 'Failed to fetch tenant releases' });
  }
});

// SaaS public: get public comments for a tenant suggestion
app.get('/api/tenants/:tenantSlug/suggestions/:suggestionId/comments', async (req, res) => {
  try {
    const tenantSlug = parseSlugParam(req.params.tenantSlug);
    const { suggestionId } = req.params;
    if (!tenantSlug) {
      return res.status(400).json({ error: 'Invalid tenant slug' });
    }
    if (!/^[a-zA-Z0-9_-]+$/.test(suggestionId)) {
      return res.status(400).json({ error: 'Invalid suggestion ID format' });
    }

    const tenant = await findActiveTenantBySlug(tenantSlug);
    if (!tenant) {
      return res.status(404).json({ error: 'Tenant not found' });
    }

    let comments;
    if (usePostgres()) {
      const suggestionData = await repos.suggestions.findById(suggestionId);
      if (!suggestionData || !suggestionData.approved || getTenantId(suggestionData) !== tenant.id) {
        return res.status(404).json({ error: 'Suggestion not found' });
      }
      const rows = await repos.comments.listForSuggestion(suggestionId);
      comments = rows
        .filter((c) => c.tenantId === tenant.id)
        .map(asCommentDoc)
        // buildPublicCommentResponse verwirft nicht freigegebene Kommentare
        // selbst (isCommentVisibleToPublic) — dieselbe Regel wie im
        // Firestore-Zweig, statt sie hier ein zweites Mal zu formulieren.
        .map(buildPublicCommentResponse)
        .filter(Boolean);
      await attachScreenshotUrls(comments, 'comment', tenant);
    } else {
      const suggestionDoc = await db.collection('suggestions').doc(suggestionId).get();
      const suggestionData = suggestionDoc.exists ? suggestionDoc.data() : null;
      if (
        !suggestionDoc.exists ||
        !suggestionData.approved ||
        getTenantId(suggestionData) !== tenant.id
      ) {
        return res.status(404).json({ error: 'Suggestion not found' });
      }

      const commentsSnapshot = await db.collection('comments')
        .where('suggestionId', '==', suggestionId)
        .get();

      comments = commentsSnapshot.docs
        .filter(doc => getTenantId(doc.data() || {}) === tenant.id)
        .map(buildPublicCommentResponse)
        .filter(Boolean);
    }

    comments.sort((a, b) => toDateOrEpoch(b.createdAt) - toDateOrEpoch(a.createdAt));

    res.json(comments);
  } catch (error) {
    console.error('Error fetching tenant comments:', error);
    res.status(500).json({ error: 'Failed to fetch tenant comments' });
  }
});

const ATTACHMENT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Prüft, ob der Parent eines Attachments öffentlich sichtbar ist (approved).
// Verhindert, dass eine geleakte URL eines noch nicht freigegebenen
// Suggestion/Comment-Screenshots öffentlich abrufbar wird.
async function isAttachmentParentPublic(attachment, tenantId) {
  if (attachment.parentType === 'suggestion') {
    const s = await repos.suggestions.findById(attachment.parentId);
    return !!s && s.tenantId === tenantId && s.approved === true;
  }
  if (attachment.parentType === 'comment') {
    const c = await repos.comments.findById(attachment.parentId);
    if (!c || c.tenantId !== tenantId || c.approvalStatus !== 'approved') return false;
    // Auch die Suggestion muss freigegeben sein — ein approved Kommentar auf
    // einer noch unmoderierten Suggestion ist öffentlich nicht sichtbar.
    const s = await repos.suggestions.findById(c.suggestionId);
    return !!s && s.tenantId === tenantId && s.approved === true;
  }
  return false;
}

// SaaS public: serve a screenshot attachment (proxy für die in Postgres
// gehaltenen Bytes). tenant-gescopt UND nur für freigegebene Parents — eine
// geleakte URL darf keinen unmoderierten Inhalt öffentlich machen. Nur im
// Postgres-Modus aktiv.
app.get('/api/tenants/:tenantSlug/attachments/:attachmentId', async (req, res) => {
  try {
    if (!usePostgres()) {
      return res.status(404).json({ error: 'Not found' });
    }
    const tenantSlug = parseSlugParam(req.params.tenantSlug);
    const { attachmentId } = req.params;
    if (!tenantSlug || !ATTACHMENT_UUID_RE.test(attachmentId)) {
      return res.status(400).json({ error: 'Invalid request' });
    }
    const tenant = await findActiveTenantBySlug(tenantSlug);
    if (!tenant) {
      return res.status(404).json({ error: 'Tenant not found' });
    }
    const attachment = await repos.attachments.findWithData(attachmentId, tenant.id);
    if (!attachment || !attachment.data) {
      return res.status(404).json({ error: 'Not found' });
    }
    if (!(await isAttachmentParentPublic(attachment, tenant.id))) {
      return res.status(404).json({ error: 'Not found' });
    }
    return serveAttachmentBytes(res, attachment);
  } catch (error) {
    console.error('Error serving attachment:', error);
    return res.status(500).json({ error: 'Failed to load attachment' });
  }
});

// Tenant Admin: serve any attachment of the tenant (auch unfreigegebene) für die
// Moderations-Vorschau. Authentifiziert via requireTenantAccess.
app.get('/api/admin/tenants/:tenantSlug/attachments/:attachmentId', requireTenantAccess(), async (req, res) => {
  try {
    if (!usePostgres()) {
      return res.status(404).json({ error: 'Not found' });
    }
    const { attachmentId } = req.params;
    if (!ATTACHMENT_UUID_RE.test(attachmentId)) {
      return res.status(400).json({ error: 'Invalid request' });
    }
    const tenant = await resolveAdminTenantFromParam(req, res);
    if (!tenant) return;
    const attachment = await repos.attachments.findWithData(attachmentId, tenant.id);
    if (!attachment || !attachment.data) {
      return res.status(404).json({ error: 'Not found' });
    }
    return serveAttachmentBytes(res, attachment);
  } catch (error) {
    console.error('Error serving admin attachment:', error);
    return res.status(500).json({ error: 'Failed to load attachment' });
  }
});

// SaaS public: vote for a tenant suggestion
app.post('/api/tenants/:tenantSlug/suggestions/:suggestionId/vote', rateLimit(60000, 5), async (req, res) => {
  try {
    const tenantSlug = parseSlugParam(req.params.tenantSlug);
    const { suggestionId } = req.params;
    const userFingerprint = generateUserFingerprint(req);

    if (!tenantSlug) {
      return res.status(400).json({ error: 'Invalid tenant slug' });
    }
    if (!/^[a-zA-Z0-9_-]+$/.test(suggestionId)) {
      return res.status(400).json({ error: 'Invalid suggestion ID' });
    }

    const { tenant, suggestionData, errorStatus, error } = await resolveTenantSuggestionById(tenantSlug, suggestionId);
    if (error) {
      return res.status(errorStatus).json({ error });
    }

    if (!suggestionData.approved) {
      return res.status(404).json({ error: 'Suggestion not found' });
    }

    const suggestionType = normalizeSuggestionType(suggestionData.type);
    if (suggestionType !== 'feature') {
      return res.status(400).json({ error: 'Voting is only supported for feature suggestions' });
    }

    if (usePostgres()) {
      const result = await repos.votes.cast({
        id: crypto.randomUUID(), tenantId: tenant.id, suggestionId, userFingerprint,
      });
      if (!result.created) {
        return res.status(400).json({ error: 'You have already voted for this suggestion' });
      }
      return res.json({ success: true, message: 'Vote recorded successfully' });
    }

    const existingVote = await db.collection('votes')
      .where('tenantId', '==', tenant.id)
      .where('suggestionId', '==', suggestionId)
      .where('userFingerprint', '==', userFingerprint)
      .limit(1)
      .get();

    if (!existingVote.empty) {
      return res.status(400).json({ error: 'You have already voted for this suggestion' });
    }

    const batch = db.batch();
    const voteRef = db.collection('votes').doc();
    batch.set(voteRef, {
      tenantId: tenant.id,
      suggestionId,
      userFingerprint,
      timestamp: admin.firestore.FieldValue.serverTimestamp(),
      ip: req.headers['x-forwarded-for'] || req.connection.remoteAddress
    });

    batch.update(db.collection('suggestions').doc(suggestionId), {
      votes: admin.firestore.FieldValue.increment(1)
    });

    await batch.commit();

    res.json({ success: true, message: 'Vote recorded successfully' });
  } catch (error) {
    console.error('Error recording tenant vote:', error);
    res.status(500).json({ error: 'Failed to record vote' });
  }
});

// SaaS public: remove vote for a tenant suggestion
app.delete('/api/tenants/:tenantSlug/suggestions/:suggestionId/vote', rateLimit(60000, 5), async (req, res) => {
  try {
    const tenantSlug = parseSlugParam(req.params.tenantSlug);
    const { suggestionId } = req.params;
    const userFingerprint = generateUserFingerprint(req);

    if (!tenantSlug) {
      return res.status(400).json({ error: 'Invalid tenant slug' });
    }
    if (!/^[a-zA-Z0-9_-]+$/.test(suggestionId)) {
      return res.status(400).json({ error: 'Invalid suggestion ID' });
    }

    const { tenant, suggestionData, errorStatus, error } = await resolveTenantSuggestionById(tenantSlug, suggestionId);
    if (error) {
      return res.status(errorStatus).json({ error });
    }

    if (!suggestionData.approved) {
      return res.status(404).json({ error: 'Suggestion not found' });
    }

    const suggestionType = normalizeSuggestionType(suggestionData.type);
    if (suggestionType !== 'feature') {
      return res.status(400).json({ error: 'Voting is only supported for feature suggestions' });
    }

    if (usePostgres()) {
      const result = await repos.votes.uncast({ tenantId: tenant.id, suggestionId, userFingerprint });
      if (!result.removed) {
        return res.status(400).json({ error: 'You have not voted for this suggestion' });
      }
      return res.json({ success: true, message: 'Vote removed successfully' });
    }

    const existingVote = await db.collection('votes')
      .where('tenantId', '==', tenant.id)
      .where('suggestionId', '==', suggestionId)
      .where('userFingerprint', '==', userFingerprint)
      .limit(1)
      .get();

    if (existingVote.empty) {
      return res.status(400).json({ error: 'You have not voted for this suggestion' });
    }

    const batch = db.batch();
    batch.delete(existingVote.docs[0].ref);
    batch.update(db.collection('suggestions').doc(suggestionId), {
      votes: Math.max(0, (suggestionData.votes || 0) - 1)
    });

    await batch.commit();

    res.json({ success: true, message: 'Vote removed successfully' });
  } catch (error) {
    console.error('Error removing tenant vote:', error);
    res.status(500).json({ error: 'Failed to remove vote' });
  }
});

// SaaS public: check whether current user voted for a tenant suggestion
app.get('/api/tenants/:tenantSlug/suggestions/:suggestionId/voted', async (req, res) => {
  try {
    const tenantSlug = parseSlugParam(req.params.tenantSlug);
    const { suggestionId } = req.params;
    const userFingerprint = generateUserFingerprint(req);

    if (!tenantSlug) {
      return res.status(400).json({ error: 'Invalid tenant slug' });
    }
    if (!/^[a-zA-Z0-9_-]+$/.test(suggestionId)) {
      return res.status(400).json({ error: 'Invalid suggestion ID' });
    }

    const { tenant, suggestionData, errorStatus, error } = await resolveTenantSuggestionById(tenantSlug, suggestionId);
    if (error) {
      return res.status(errorStatus).json({ error });
    }

    if (!suggestionData.approved) {
      return res.status(404).json({ error: 'Suggestion not found' });
    }

    if (usePostgres()) {
      const voted = await repos.votes.hasVoted(suggestionId, userFingerprint, tenant.id);
      return res.json({ voted });
    }

    const voteSnapshot = await db.collection('votes')
      .where('tenantId', '==', tenant.id)
      .where('suggestionId', '==', suggestionId)
      .where('userFingerprint', '==', userFingerprint)
      .limit(1)
      .get();

    res.json({ voted: !voteSnapshot.empty });
  } catch (error) {
    console.error('Error checking tenant vote status:', error);
    res.status(500).json({ error: 'Failed to check vote status' });
  }
});

// SaaS public: submit comment for an approved tenant suggestion
app.post('/api/tenants/:tenantSlug/suggestions/:suggestionId/comments', rateLimit(60000, 3), async (req, res) => {
  try {
    const tenantSlug = parseSlugParam(req.params.tenantSlug);
    const { suggestionId } = req.params;
    const { text, screenshots } = req.body;
    const userFingerprint = generateUserFingerprint(req);

    if (!tenantSlug) {
      return res.status(400).json({ error: 'Invalid tenant slug' });
    }
    if (!/^[a-zA-Z0-9_-]+$/.test(suggestionId)) {
      return res.status(400).json({ error: 'Invalid suggestion ID format' });
    }

    const validText = validateInput(text, 2000);
    if (!validText) {
      return res.status(400).json({ error: 'Invalid comment text' });
    }

    const screenshotValidation = validateCommentScreenshots(screenshots);
    if (screenshotValidation.error) {
      return res.status(400).json({ error: screenshotValidation.error });
    }

    const { tenant, suggestionData, errorStatus, error } = await resolveTenantSuggestionById(tenantSlug, suggestionId);
    if (error) {
      return res.status(errorStatus).json({ error });
    }

    if (!suggestionData.approved) {
      return res.status(404).json({ error: 'Suggestion not found' });
    }

    const comment = {
      tenantId: tenant.id,
      suggestionId,
      text: validText,
      screenshots: screenshotValidation.screenshots,
      authorType: 'user',
      authorFingerprint: userFingerprint,
      approvalStatus: 'pending',
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    };

    const commentId = await createCommentRecord(tenant.id, comment, {
      suggestionId,
      text: validText,
      authorType: 'user',
      authorFingerprint: userFingerprint,
      approvalStatus: 'pending',
    });

    await logActivity(suggestionId, 'comment_submitted', {
      detail: `Benutzer-Kommentar eingereicht: "${validText.slice(0, 80)}${validText.length > 80 ? '...' : ''}"`,
      actor: `user:${userFingerprint}`,
      tenantId: tenant.id,
    });

    try {
      let appName = 'Unbekannte App';
      if (usePostgres()) {
        const app = await repos.apps.findById(suggestionData.appId);
        if (app) appName = app.name;
      } else {
        const appDoc = await db.collection('apps').doc(suggestionData.appId).get();
        if (appDoc.exists) appName = appDoc.data().name;
      }
      const recipients = await resolveNotificationRecipients(tenant.id);
      await sendAdminCommentNotificationEmail(suggestionId, suggestionData.title, validText, appName, recipients, tenantSlug);
    } catch (notificationError) {
      console.error('Error sending admin comment notification:', notificationError);
    }

    res.status(201).json({
      id: commentId,
      message: 'Kommentar erfolgreich eingereicht und zur Freigabe vorgemerkt'
    });
  } catch (error) {
    console.error('Error submitting tenant public comment:', error);
    res.status(500).json({ error: 'Failed to submit comment' });
  }
});

// Get all apps (legacy public board: only legacy-tenant apps, no test/hidden/blacklisted ones)
app.get('/api/apps', async (req, res) => {
  try {
    const appsSnapshot = await db.collection('apps').get();
    const apps = appsSnapshot.docs
      .map(doc => ({ id: doc.id, ...doc.data() }))
      .filter(appData => isLegacyPublicAppVisible(appData));

    apps.sort((a, b) => (a.name || '').localeCompare(b.name || ''));

    res.json(apps);
  } catch (error) {
    console.error('Error fetching apps:', error);
    res.status(500).json({ error: 'Failed to fetch apps' });
  }
});

// Get suggestions for an app (only approved ones)
app.get('/api/apps/:appId/suggestions', async (req, res) => {
  try {
    const { appId } = req.params;
    const userFingerprint = generateUserFingerprint(req);

    // Validate appId format
    if (!/^[a-zA-Z0-9_-]+$/.test(appId)) {
      return res.status(400).json({ error: 'Invalid app ID format' });
    }

    const appDoc = await db.collection('apps').doc(appId).get();
    if (!appDoc.exists || !isLegacyPublicAppVisible({ id: appId, ...appDoc.data() })) {
      return res.status(404).json({ error: 'App not found' });
    }

    // Get suggestions for this app
    const suggestionsSnapshot = await db.collection('suggestions')
      .where('appId', '==', appId)
      .where('approved', '==', true)
      .get();

    if (suggestionsSnapshot.empty) {
      return res.json([]);
    }

    const suggestionIds = suggestionsSnapshot.docs.map(doc => doc.id);

    // Batch load comments and votes for these suggestions in Firestore-safe chunks.
    const [commentDocs, userVoteDocs] = await Promise.all([
      queryCollectionInChunks(db, {
        collectionName: 'comments',
        fieldName: 'suggestionId',
        values: suggestionIds,
      }),
      queryCollectionInChunks(db, {
        collectionName: 'votes',
        fieldName: 'suggestionId',
        values: suggestionIds,
        applyChunkQuery: query => query.where('userFingerprint', '==', userFingerprint),
      })
    ]);

    // Create maps
    const commentStatsMap = {};
    commentDocs.forEach(doc => {
      const suggestionId = doc.data().suggestionId;
      if (!commentStatsMap[suggestionId]) {
        commentStatsMap[suggestionId] = {
          totalCount: 0,
          pendingCount: 0,
          publicCount: 0,
        };
      }

      const stats = buildCommentStats([doc]);
      commentStatsMap[suggestionId].totalCount += stats.totalCount;
      commentStatsMap[suggestionId].pendingCount += stats.pendingCount;
      commentStatsMap[suggestionId].publicCount += stats.publicCount;
    });

    const userVotesSet = new Set(
      userVoteDocs.map(doc => doc.data().suggestionId)
    );

    const suggestions = suggestionsSnapshot.docs
      .map(doc => ({ id: doc.id, ...doc.data() }))
      .filter(data => isLegacyTenantData(data))
      .map(data => buildPublicSuggestionResponse(data, commentStatsMap, userVotesSet));

    // Sort: resolved/implemented items sink to the bottom, votable first, then newest
    suggestions.sort((a, b) => {
      const aStatus = a.status || '';
      const bStatus = b.status || '';

      const resolvedStatuses = RESOLVED_STATUSES;
      const aImplemented = resolvedStatuses.includes(aStatus);
      const bImplemented = resolvedStatuses.includes(bStatus);

      if (aImplemented !== bImplemented) {
        return aImplemented ? 1 : -1; // implemented last
      }

      const aVotable = !aImplemented && !a.hasVoted;
      const bVotable = !bImplemented && !b.hasVoted;
      if (aVotable !== bVotable) {
        return aVotable ? -1 : 1; // votable first
      }

      // Then: newest first
      const aTime = a.createdAt?.toDate?.() || a.createdAt || new Date(0);
      const bTime = b.createdAt?.toDate?.() || b.createdAt || new Date(0);
      if (bTime - aTime !== 0) {
        return bTime - aTime;
      }

      // Then: most votes first (stable-ish fallback)
      const aVotes = a.votes || 0;
      const bVotes = b.votes || 0;
      if (bVotes !== aVotes) {
        return bVotes - aVotes;
      }

      return (a.title || a.id || '').localeCompare((b.title || b.id || ''));
    });

    res.json(suggestions);
  } catch (error) {
    console.error('Error fetching suggestions:', error);
    res.status(500).json({ error: 'Failed to fetch suggestions' });
  }
});

// Create new suggestion
app.post('/api/apps/:appId/suggestions', rateLimit(60000, 3), async (req, res) => {
  try {
    const { appId } = req.params;
    const userFingerprint = generateUserFingerprint(req);

    // Check if app exists and is publicly visible on the legacy board
    const appDoc = await db.collection('apps').doc(appId).get();
    if (!appDoc.exists || !isLegacyPublicAppVisible({ id: appId, ...appDoc.data() })) {
      return res.status(404).json({ error: 'App not found' });
    }

    const appData = appDoc.data() || {};
    const tenantId = getTenantId(appData);

    const { suggestion, error } = buildSuggestionFromRequest(req.body, appId, userFingerprint, tenantId);
    if (error) {
      return res.status(400).json({ error });
    }

    // Generate ticket number
    const ticketNumber = await generateTicketNumber(appId, tenantId);
    suggestion.ticketNumber = ticketNumber;

    const docRef = await db.collection('suggestions').add(suggestion);

    // Log activity
    await logActivity(docRef.id, 'created', {
      detail: `${suggestion.type === 'bug' ? 'Bug' : suggestion.type === 'ticket' ? 'Ticket' : 'Vorschlag'} "${suggestion.title}" erstellt`,
      actor: `user:${userFingerprint}`,
      tenantId,
    });

    // Send email notification to admin
    try {
      const recipients = await resolveNotificationRecipients(tenantId);
      await sendAdminNotificationEmail(
        docRef.id,
        suggestion.title,
        suggestion.description,
        appData.name,
        { type: suggestion.type, severity: suggestion.severity || null, replyTo: submitterReplyTo(suggestion) },
        recipients
      );
    } catch (emailError) {
      console.error('Error sending notification email:', emailError);
      // Continue even if email fails
    }

    const typeMessages = {
      bug: 'Bug erfolgreich gemeldet. Er wird geprüft und dann freigegeben.',
      ticket: 'Ticket erfolgreich erstellt. Es wird geprüft und dann freigegeben.',
      feature: 'Vorschlag erfolgreich eingereicht. Er wird geprüft und dann freigegeben.',
    };

    res.status(201).json({
      id: docRef.id,
      ...suggestion,
      createdAt: new Date(),
      message: typeMessages[suggestion.type] || typeMessages.feature
    });
  } catch (error) {
    console.error('Error creating suggestion:', error);
    res.status(500).json({ error: 'Failed to create suggestion' });
  }
});

// Vote for a suggestion
app.post('/api/suggestions/:suggestionId/vote', rateLimit(60000, 5), async (req, res) => {
  try {
    const { suggestionId } = req.params;
    const userFingerprint = generateUserFingerprint(req);

    // Validate suggestionId format
    if (!/^[a-zA-Z0-9_-]+$/.test(suggestionId)) {
      return res.status(400).json({ error: 'Invalid suggestion ID' });
    }

    // Check if suggestion exists
    const suggestionDoc = await db.collection('suggestions').doc(suggestionId).get();
    if (!suggestionDoc.exists || !isLegacyTenantData(suggestionDoc.data() || {})) {
      return res.status(404).json({ error: 'Suggestion not found' });
    }
    const suggestionData = suggestionDoc.data() || {};
    if (!isLegacyTenantData(suggestionData)) {
      return res.status(404).json({ error: 'Suggestion not found' });
    }
    const suggestionType = normalizeSuggestionType(suggestionData.type);
    if (suggestionType !== 'feature') {
      return res.status(400).json({ error: 'Voting is only supported for feature suggestions' });
    }

    // Check if user already voted
    const existingVote = await db.collection('votes')
      .where('suggestionId', '==', suggestionId)
      .where('userFingerprint', '==', userFingerprint)
      .limit(1)
      .get();

    if (!existingVote.empty) {
      return res.status(400).json({ error: 'You have already voted for this suggestion' });
    }

    // Add vote and increment suggestion vote count
    const batch = db.batch();

    const voteRef = db.collection('votes').doc();
    batch.set(voteRef, {
      tenantId: getTenantId(suggestionData),
      suggestionId,
      userFingerprint,
      timestamp: admin.firestore.FieldValue.serverTimestamp(),
      ip: req.headers['x-forwarded-for'] || req.connection.remoteAddress
    });

    const suggestionRef = db.collection('suggestions').doc(suggestionId);
    batch.update(suggestionRef, {
      votes: admin.firestore.FieldValue.increment(1)
    });

    await batch.commit();

    res.json({ success: true, message: 'Vote recorded successfully' });
  } catch (error) {
    console.error('Error recording vote:', error);
    res.status(500).json({ error: 'Failed to record vote' });
  }
});

// Remove vote for a suggestion (unvote)
app.delete('/api/suggestions/:suggestionId/vote', rateLimit(60000, 5), async (req, res) => {
  try {
    const { suggestionId } = req.params;
    const userFingerprint = generateUserFingerprint(req);

    // Validate suggestionId format
    if (!/^[a-zA-Z0-9_-]+$/.test(suggestionId)) {
      return res.status(400).json({ error: 'Invalid suggestion ID' });
    }

    // Check if suggestion exists
    const suggestionDoc = await db.collection('suggestions').doc(suggestionId).get();
    if (!suggestionDoc.exists || !isLegacyTenantData(suggestionDoc.data() || {})) {
      return res.status(404).json({ error: 'Suggestion not found' });
    }
    const suggestionType = normalizeSuggestionType(suggestionDoc.data()?.type);
    if (!isLegacyTenantData(suggestionDoc.data() || {})) {
      return res.status(404).json({ error: 'Suggestion not found' });
    }
    if (suggestionType !== 'feature') {
      return res.status(400).json({ error: 'Voting is only supported for feature suggestions' });
    }

    // Check if user has voted
    const existingVote = await db.collection('votes')
      .where('suggestionId', '==', suggestionId)
      .where('userFingerprint', '==', userFingerprint)
      .limit(1)
      .get();

    if (existingVote.empty) {
      return res.status(400).json({ error: 'You have not voted for this suggestion' });
    }

    // Remove vote and decrement suggestion vote count
    const batch = db.batch();

    // Delete the vote
    const voteDoc = existingVote.docs[0];
    batch.delete(voteDoc.ref);

    // Decrement suggestion vote count (ensure it doesn't go below 0)
    const suggestionRef = db.collection('suggestions').doc(suggestionId);
    const currentSuggestion = await suggestionRef.get();
    const currentVotes = currentSuggestion.data()?.votes || 0;

    batch.update(suggestionRef, {
      votes: Math.max(0, currentVotes - 1)
    });

    await batch.commit();

    res.json({ success: true, message: 'Vote removed successfully' });
  } catch (error) {
    console.error('Error removing vote:', error);
    res.status(500).json({ error: 'Failed to remove vote' });
  }
});

// Check if user has voted for a suggestion
app.get('/api/suggestions/:suggestionId/voted', async (req, res) => {
  try {
    const { suggestionId } = req.params;
    const userFingerprint = generateUserFingerprint(req);

    const suggestionDoc = await db.collection('suggestions').doc(suggestionId).get();
    if (!suggestionDoc.exists || !isLegacyTenantData(suggestionDoc.data() || {})) {
      return res.status(404).json({ error: 'Suggestion not found' });
    }

    const voteSnapshot = await db.collection('votes')
      .where('suggestionId', '==', suggestionId)
      .where('userFingerprint', '==', userFingerprint)
      .limit(1)
      .get();

    res.json({ voted: !voteSnapshot.empty });
  } catch (error) {
    console.error('Error checking vote status:', error);
    res.status(500).json({ error: 'Failed to check vote status' });
  }
});

// ADMIN ENDPOINTS

// Input validation helper
function validateInput(text, maxLength = 500) {
  if (!text || typeof text !== 'string') {
    return null;
  }

  const cleaned = text.trim();
  if (cleaned.length === 0 || cleaned.length > maxLength) {
    return null;
  }

  // Basic XSS prevention
  const sanitized = cleaned.replace(/<[^>]*>/g, '');
  return sanitized;
}

function normalizeSuggestionType(type) {
  const normalized = (type || '').toString().trim().toLowerCase();
  return VALID_SUGGESTION_TYPES.includes(normalized) ? normalized : 'feature';
}

function isValidEmail(email) {
  if (!email || typeof email !== 'string') return false;
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  return emailRegex.test(email.trim());
}

function buildSuggestionFromRequest(body, appId, userFingerprint, tenantId = LEGACY_TENANT_ID) {
  const type = normalizeSuggestionType(body.type);
  const validTitle = validateInput(body.title, 100);
  const validDescription = validateInput(body.description, 1000);

  if (!validTitle || !validDescription) {
    return { error: 'Invalid title or description' };
  }

  const suggestion = {
    tenantId: getTenantId({ tenantId }),
    appId,
    type,
    title: validTitle,
    description: validDescription,
    notificationEnabled: Boolean(body.notificationEnabled),
    notificationEmail: null,
    votes: 0,
    approved: false,
    status: 'neu',
    priority: 'mittel',
    labels: [],
    userFingerprint,
    // Backend-abhaengig: Postgres bekommt ein Date, Firestore den Sentinel. Der
    // Sentinel ist ein opakes Objekt und wuerde in timestamptz als "{}" landen.
    createdAt: writeTimestamp(),
  };

  if (suggestion.notificationEnabled) {
    if (!isValidEmail(body.notificationEmail)) {
      return { error: 'Valid notification email is required when notifications are enabled' };
    }
    suggestion.notificationEmail = body.notificationEmail.trim();
  }

  if (type === 'bug') {
    const severity = (body.severity || '').toString().trim().toLowerCase();
    const stepsToReproduce = validateInput(body.stepsToReproduce, 2000);
    const expectedBehavior = validateInput(body.expectedBehavior, 1000);
    const actualBehavior = validateInput(body.actualBehavior, 1000);

    if (!VALID_BUG_SEVERITIES.includes(severity)) {
      return { error: 'Invalid bug severity' };
    }

    if (!stepsToReproduce || !expectedBehavior || !actualBehavior) {
      return { error: 'Missing required bug details' };
    }

    suggestion.severity = severity;
    suggestion.stepsToReproduce = stepsToReproduce;
    suggestion.expectedBehavior = expectedBehavior;
    suggestion.actualBehavior = actualBehavior;
    suggestion.environment = {
      appVersion: validateInput(body?.environment?.appVersion, 100) || null,
      platform: validateInput(body?.environment?.platform, 100) || null,
      browser: validateInput(body?.environment?.browser, 100) || null
    };
    // Map bug severity to unified priority
    suggestion.priority = mapSeverityToPriority(severity);

    // Bug screenshots (optional)
    if (body.screenshots && Array.isArray(body.screenshots)) {
      const validScreenshots = body.screenshots
        .filter(s => isScreenshotDataUrl(s) && s.length < 300000)
        .slice(0, 3);
      const totalSize = validScreenshots.reduce((sum, s) => sum + s.length, 0);
      if (totalSize <= 800000) {
        suggestion.screenshots = validScreenshots;
      }
    }
  }

  if (type === 'ticket') {
    const priority = (body.priority || '').toString().trim().toLowerCase();
    if (priority && VALID_PRIORITIES.includes(priority)) {
      suggestion.priority = priority;
    }
  }

  return { suggestion };
}

// Rate limiting store (in production use Redis)
const rateLimitStore = new Map();

// Rate limiting middleware
// Ohne eigenen `store` teilen sich alle Routen einen Zähler je IP.
function rateLimit(windowMs = 60000, maxRequests = 10, ownStore = null) {
  return (req, res, next) => {
    // Erst hier gelesen: Frühere Routen rufen rateLimit() vor der Deklaration auf.
    const store = ownStore || rateLimitStore;
    const ip = req.headers['x-forwarded-for'] || req.connection.remoteAddress;
    const now = Date.now();
    const windowStart = now - windowMs;

    if (!store.has(ip)) {
      store.set(ip, []);
    }

    const requests = store.get(ip).filter(time => time > windowStart);

    if (requests.length >= maxRequests) {
      return res.status(429).json({ error: 'Too many requests. Please try again later.' });
    }

    requests.push(now);
    store.set(ip, requests);
    next();
  };
}

// Enhanced admin authentication middleware
function requireAdminAuth(req, res, next) {
  if (hasValidAdminPassword(req)) {
    return next();
  }

  return res.status(401).json({ error: 'Unauthorized - Invalid credentials' });
}

function hasValidAdminPassword(req) {
  const authHeader = req.headers.authorization;
  const adminPassword = process.env.ADMIN_PASSWORD;

  // Require admin password to be set
  if (!adminPassword) {
    console.error('ADMIN_PASSWORD environment variable not set');
    return false;
  }

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return false;
  }

  const token = authHeader.substring(7);
  return safeCompareSecret(token, adminPassword);
}

// Konstantzeitiger Vergleich, um Timing-Angriffe auf das Admin-Passwort zu verhindern.
// Über SHA-256-Digests verglichen, damit auch falsch-lange Tokens denselben Pfad
// nehmen und die Passwortlänge nicht übers Timing durchsickert.
function safeCompareSecret(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const digestA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const digestB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

async function resolveSessionAuth(req) {
  const sessionToken = req.headers['x-user-session'];
  if (!sessionToken || Array.isArray(sessionToken)) return null;
  const tokenHash = buildInviteTokenHash(sessionToken);

  if (usePostgres()) {
    const session = await repos.sessions.findByTokenHash(tokenHash);
    if (!session || isSessionExpired(session)) return null;
    const user = await repos.users.findById(session.userId);
    if (!user) return null;
    if (user.status && user.status !== 'active') return null;
    await repos.sessions.touch(session.id, SESSION_TTL_DAYS, SESSION_MAX_AGE_DAYS);
    return { type: 'session', session, user };
  }

  const sessionSnapshot = await db.collection('sessions')
    .where('tokenHash', '==', tokenHash)
    .where('status', '==', 'active')
    .limit(2)
    .get();

  if (sessionSnapshot.size !== 1) return null;

  const sessionDoc = sessionSnapshot.docs[0];
  const session = { id: sessionDoc.id, ...sessionDoc.data() };
  if (isSessionExpired(session)) return null;

  const userDoc = await db.collection('users').doc(session.userId).get();
  if (!userDoc.exists) return null;

  const user = { id: userDoc.id, ...userDoc.data() };
  if (user.status && user.status !== 'active') return null;

  const usedAt = new Date();
  let renewedExpiresAt = new Date(usedAt);
  renewedExpiresAt.setDate(renewedExpiresAt.getDate() + SESSION_TTL_DAYS);
  const createdAt = toDate(session.createdAt);
  if (createdAt) {
    const hardLimit = new Date(createdAt);
    hardLimit.setDate(hardLimit.getDate() + SESSION_MAX_AGE_DAYS);
    if (hardLimit < renewedExpiresAt) renewedExpiresAt = hardLimit;
  }
  await sessionDoc.ref.set({ lastUsedAt: usedAt, expiresAt: renewedExpiresAt }, { merge: true });
  return { type: 'session', session, user };
}

async function resolveAdminTenantFromParam(req, res) {
  if (req.adminTenant) return req.adminTenant;

  const tenantSlug = parseSlugParam(req.params.tenantSlug);
  if (!tenantSlug) {
    res.status(400).json({ error: 'Invalid tenant slug' });
    return null;
  }

  const tenant = await findMemberTenantBySlug(tenantSlug);
  if (!tenant) {
    res.status(404).json({ error: 'Tenant not found' });
    return null;
  }

  return tenant;
}

function requireTenantAccess(allowedRoles = MEMBERSHIP_ROLES) {
  return async (req, res, next) => {
    try {
      const tenant = await resolveAdminTenantFromParam(req, res);
      if (!tenant) return;

      const sessionAuth = await resolveSessionAuth(req);
      if (sessionAuth) {
        let membership;
        if (usePostgres()) {
          membership = await repos.memberships.findByTenantAndUser(tenant.id, sessionAuth.user.id);
          if (!membership || (membership.status && membership.status !== 'active')) {
            return res.status(403).json({ error: 'Forbidden - Tenant membership required' });
          }
        } else {
          const membershipSnapshot = await db.collection('memberships')
            .where('tenantId', '==', tenant.id)
            .where('userId', '==', sessionAuth.user.id)
            .where('status', '==', 'active')
            .limit(1)
            .get();

          if (membershipSnapshot.empty) {
            return res.status(403).json({ error: 'Forbidden - Tenant membership required' });
          }
          membership = { id: membershipSnapshot.docs[0].id, ...membershipSnapshot.docs[0].data() };
        }
        const role = normalizeMembershipRole(membership.role);
        if (!allowedRoles.includes(role)) {
          return res.status(403).json({ error: 'Forbidden - Insufficient role' });
        }

        req.adminTenant = tenant;
        req.tenantAuth = {
          ...sessionAuth,
          role,
          membership,
        };
        return next();
      }

      if (hasValidAdminPassword(req)) {
        req.adminTenant = tenant;
        req.tenantAuth = { type: 'admin', role: 'owner' };
        return next();
      }

      return res.status(401).json({ error: 'Unauthorized - Tenant session required' });
    } catch (error) {
      console.error('Error checking tenant access:', error);
      return res.status(500).json({ error: 'Failed to verify tenant access' });
    }
  };
}

async function loadTenantApps(tenantId) {
  let apps;
  if (usePostgres()) {
    apps = await repos.apps.listByTenant(tenantId);
  } else {
    const appsSnapshot = await db.collection('apps')
      .where('tenantId', '==', tenantId)
      .get();
    apps = appsSnapshot.docs
      .map(doc => ({ id: doc.id, ...doc.data() }))
      .filter(appData => getTenantId(appData) === tenantId);
  }
  // Einheitliche, locale-aware Sortierung für beide Backends (konsistente Reihenfolge).
  apps.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  return apps;
}

async function loadTenantTeam(tenantId) {
  if (usePostgres()) {
    const [rawMembers, allInvites] = await Promise.all([
      repos.memberships.listWithUsers(tenantId),
      repos.invites.listByTenant(tenantId),
    ]);
    const members = rawMembers.map((m) => ({
      id: m.id,
      userId: m.userId || null,
      email: m.email || null,
      displayName: m.displayName || null,
      role: normalizeMembershipRole(m.role),
      status: m.status || 'active',
      createdAt: m.createdAt || null,
    }));
    const invites = allInvites
      .filter((i) => (i.status || 'pending') === 'pending')
      .map((i) => ({
        id: i.id,
        email: i.email,
        role: normalizeMembershipRole(i.role),
        status: i.status || 'pending',
        expiresAt: i.expiresAt || null,
        createdAt: i.createdAt || null,
      }));
    members.sort((a, b) => (a.email || '').localeCompare(b.email || ''));
    invites.sort((a, b) => (a.email || '').localeCompare(b.email || ''));
    return { members, invites };
  }

  const [membershipsSnapshot, invitesSnapshot] = await Promise.all([
    db.collection('memberships').where('tenantId', '==', tenantId).get(),
    db.collection('invites').where('tenantId', '==', tenantId).where('status', '==', 'pending').get(),
  ]);

  const memberships = membershipsSnapshot.docs
    .map(doc => ({ id: doc.id, ...doc.data() }))
    .filter(membership => getTenantId(membership) === tenantId || membership.tenantId === tenantId);

  const userDocs = await Promise.all(
    [...new Set(memberships.map(member => member.userId).filter(Boolean))]
      .map(userId => db.collection('users').doc(userId).get())
  );
  const usersById = {};
  userDocs.forEach(doc => {
    if (doc.exists) usersById[doc.id] = { id: doc.id, ...doc.data() };
  });

  const members = memberships.map(member => {
    const user = usersById[member.userId] || {};
    return {
      id: member.id,
      userId: member.userId || null,
      email: member.email || user.email || null,
      displayName: member.displayName || user.displayName || null,
      role: normalizeMembershipRole(member.role),
      status: member.status || 'active',
      createdAt: member.createdAt || null,
    };
  });

  const invites = invitesSnapshot.docs
    .map(doc => ({ id: doc.id, ...doc.data() }))
    .filter(invite => invite.tenantId === tenantId)
    .map(invite => ({
      id: invite.id,
      email: invite.email,
      role: normalizeMembershipRole(invite.role),
      status: invite.status || 'pending',
      expiresAt: invite.expiresAt || null,
      createdAt: invite.createdAt || null,
    }));

  members.sort((a, b) => (a.email || '').localeCompare(b.email || ''));
  invites.sort((a, b) => (a.email || '').localeCompare(b.email || ''));

  return { members, invites };
}

async function resolveTenantMembershipById(tenantId, membershipId) {
  if (!/^[a-zA-Z0-9_-]+$/.test(membershipId || '')) {
    return { errorStatus: 400, error: 'Invalid membership ID' };
  }

  if (usePostgres()) {
    const membership = await repos.memberships.findById(membershipId);
    if (!membership || membership.tenantId !== tenantId) {
      return { errorStatus: 404, error: 'Member not found' };
    }
    return { membership, membershipId };
  }

  const membershipDoc = await db.collection('memberships').doc(membershipId).get();
  if (!membershipDoc.exists) {
    return { errorStatus: 404, error: 'Member not found' };
  }

  const membership = membershipDoc.data() || {};
  if (membership.tenantId !== tenantId) {
    return { errorStatus: 404, error: 'Member not found' };
  }

  return { membershipDoc, membership, membershipId };
}

async function resolveTenantInviteById(tenantId, inviteId) {
  if (!/^[a-zA-Z0-9_-]+$/.test(inviteId || '')) {
    return { errorStatus: 400, error: 'Invalid invite ID' };
  }

  if (usePostgres()) {
    const invite = await repos.invites.findById(inviteId);
    if (!invite || invite.tenantId !== tenantId) {
      return { errorStatus: 404, error: 'Invite not found' };
    }
    return { invite, inviteId };
  }

  const inviteDoc = await db.collection('invites').doc(inviteId).get();
  if (!inviteDoc.exists) {
    return { errorStatus: 404, error: 'Invite not found' };
  }

  const invite = inviteDoc.data() || {};
  if (invite.tenantId !== tenantId) {
    return { errorStatus: 404, error: 'Invite not found' };
  }

  return { inviteDoc, invite, inviteId };
}

async function countActiveTenantOwners(tenantId) {
  if (usePostgres()) {
    return repos.memberships.countActiveOwners(tenantId);
  }
  const ownersSnapshot = await db.collection('memberships')
    .where('tenantId', '==', tenantId)
    .where('role', '==', 'owner')
    .where('status', '==', 'active')
    .get();

  return ownersSnapshot.size;
}

function canManageTenantOwners(req) {
  return req.tenantAuth?.type === 'admin' || req.tenantAuth?.role === 'owner';
}

async function assertTenantMemberMutationAllowed(req, tenantId, currentMembership, nextRole, nextStatus) {
  const currentRole = normalizeMembershipRole(currentMembership.role);
  const currentStatus = currentMembership.status || 'active';
  const normalizedNextRole = normalizeMembershipRole(nextRole);
  const normalizedNextStatus = nextStatus || currentStatus;

  if ((currentRole === 'owner' || normalizedNextRole === 'owner') && !canManageTenantOwners(req)) {
    return { errorStatus: 403, error: 'Only owners can manage owner memberships' };
  }

  const removesOwner = currentRole === 'owner'
    && currentStatus === 'active'
    && (normalizedNextRole !== 'owner' || normalizedNextStatus !== 'active');
  if (removesOwner) {
    const activeOwnerCount = await countActiveTenantOwners(tenantId);
    if (activeOwnerCount <= 1) {
      return { errorStatus: 400, error: 'Cannot remove the last active owner' };
    }
  }

  return {
    role: normalizedNextRole,
    status: normalizedNextStatus,
  };
}

function cleanTenantSettingText(value, fallback = '') {
  const cleaned = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
  return cleaned || fallback;
}

function normalizeOptionalEmail(value) {
  const cleaned = typeof value === 'string' ? value.trim() : '';
  return cleaned ? normalizeInviteEmail(cleaned) : '';
}

function buildTenantSettingsResponse(tenant, apps = []) {
  const defaultBoard = apps[0] || null;
  const emailSettings = tenant.emailSettings || {};
  const tenantName = tenant.displayName || tenant.name || tenant.id;

  return {
    tenant: {
      id: tenant.id,
      name: tenantName,
      displayName: tenantName,
      slug: tenant.slug || tenant.id,
      status: tenant.status || 'unknown',
      emailSettings: {
        fromName: emailSettings.fromName || tenantName,
        replyTo: emailSettings.replyTo || '',
      },
    },
    defaultBoard: defaultBoard ? {
      id: defaultBoard.id,
      name: defaultBoard.name || defaultBoard.id,
      slug: defaultBoard.slug || '',
      ticketPrefix: defaultBoard.ticketPrefix || '',
    } : null,
    boards: apps.map(appData => ({
      id: appData.id,
      name: appData.name || appData.id,
      slug: appData.slug || '',
      ticketPrefix: appData.ticketPrefix || '',
    })),
  };
}

function buildTenantSettingsUpdate(body = {}, tenant = {}, defaultBoard = null) {
  const currentTenantName = tenant.displayName || tenant.name || tenant.id;
  const workspaceName = cleanTenantSettingText(body.workspaceName, currentTenantName);
  const requestedSlug = typeof body.workspaceSlug === 'string'
    ? body.workspaceSlug.trim()
    : tenant.slug || tenant.id;
  const workspaceSlug = parseSlugParam(requestedSlug);

  if (!workspaceSlug) {
    throw new Error('Invalid workspace slug');
  }

  if (tenant.legacy && workspaceSlug !== LEGACY_TENANT_ID) {
    throw new Error('Legacy workspace slug cannot be changed');
  }

  if (RESERVED_TENANT_SLUGS.includes(workspaceSlug) && workspaceSlug !== (tenant.slug || tenant.id)) {
    throw new Error(`The workspace slug "${workspaceSlug}" is reserved.`);
  }

  const boardName = cleanTenantSettingText(
    body.boardName,
    defaultBoard?.name || `${workspaceName} Board`
  );
  const ticketPrefix = buildTicketPrefix(body.ticketPrefix, boardName);
  const emailFromName = cleanTenantSettingText(body.emailFromName, workspaceName);
  const replyToEmail = normalizeOptionalEmail(body.replyToEmail);
  const timestamp = admin.firestore.FieldValue.serverTimestamp();

  return {
    plainTenant: {
      ...tenant,
      name: workspaceName,
      displayName: workspaceName,
      slug: workspaceSlug,
      emailSettings: {
        fromName: emailFromName,
        replyTo: replyToEmail,
      },
    },
    plainDefaultBoard: defaultBoard ? {
      ...defaultBoard,
      name: boardName,
      ticketPrefix,
      slug: defaultBoard.slug || buildAppSlug(boardName),
    } : null,
    tenantUpdate: {
      name: workspaceName,
      displayName: workspaceName,
      slug: workspaceSlug,
      emailSettings: {
        fromName: emailFromName,
        replyTo: replyToEmail,
      },
      updatedAt: timestamp,
    },
    appUpdate: defaultBoard ? {
      tenantId: tenant.id,
      name: boardName,
      slug: defaultBoard.slug || buildAppSlug(boardName),
      ticketPrefix,
      updatedAt: timestamp,
    } : null,
    counterUpdate: defaultBoard ? {
      tenantId: tenant.id,
      prefix: ticketPrefix,
      updatedAt: timestamp,
    } : null,
  };
}

async function loadAdminTenants() {
  const [tenantsSnapshot, appsSnapshot] = await Promise.all([
    db.collection('tenants').get(),
    db.collection('apps').get(),
  ]);

  const appCounts = {};
  const firstApps = {};
  appsSnapshot.docs.forEach(doc => {
    const app = { id: doc.id, ...doc.data() };
    const tenantId = getTenantId(app);
    appCounts[tenantId] = (appCounts[tenantId] || 0) + 1;

    if (!firstApps[tenantId]) {
      firstApps[tenantId] = app;
      return;
    }

    const currentName = firstApps[tenantId].name || '';
    const nextName = app.name || '';
    if (nextName.localeCompare(currentName) < 0) {
      firstApps[tenantId] = app;
    }
  });

  const tenants = tenantsSnapshot.docs.map(doc => {
    const data = doc.data() || {};
    const firstApp = firstApps[doc.id] || null;
    return {
      id: doc.id,
      name: data.displayName || data.name || doc.id,
      slug: data.slug || doc.id,
      status: data.status || 'unknown',
      legacy: Boolean(data.legacy),
      appCount: appCounts[doc.id] || 0,
      firstApp: firstApp ? {
        id: firstApp.id,
        name: firstApp.name || firstApp.id,
        slug: firstApp.slug || '',
      } : null,
    };
  });

  tenants.sort((a, b) => {
    if (a.legacy !== b.legacy) return a.legacy ? -1 : 1;
    return (a.name || '').localeCompare(b.name || '');
  });

  return tenants;
}

async function loadTenantAdminSuggestions(tenantId) {
  if (usePostgres()) {
    const [rawSuggestions, apps] = await Promise.all([
      repos.suggestions.listByTenant(tenantId),
      loadTenantApps(tenantId),
    ]);
    const appsMap = {};
    apps.forEach((appData) => { appsMap[appData.id] = appData; });
    const suggestionIds = rawSuggestions.map((s) => s.id);
    const commentStatsMap = suggestionIds.length > 0
      ? await repos.comments.statsForSuggestions(suggestionIds, tenantId)
      : {};
    const suggestions = rawSuggestions.map((data) => {
      const type = normalizeSuggestionType(data.type);
      return {
        id: data.id,
        ...data,
        type,
        status: data.status || mapLegacyTagToStatus(type, data.tag, data.approved),
        priority: data.priority || 'mittel',
        labels: data.labels || [],
        ticketNumber: data.ticketNumber || null,
        app: appsMap[data.appId] || { name: 'Unknown App' },
        commentCount: commentStatsMap[data.id]?.totalCount || 0,
        pendingCommentCount: commentStatsMap[data.id]?.pendingCount || 0,
      };
    });
    suggestions.sort(compareAdminSuggestions);
    return { suggestions, apps };
  }

  const [suggestionsSnapshot, apps] = await Promise.all([
    db.collection('suggestions').where('tenantId', '==', tenantId).get(),
    loadTenantApps(tenantId),
  ]);

  const appsMap = {};
  apps.forEach(appData => {
    appsMap[appData.id] = appData;
  });

  const suggestionDocs = suggestionsSnapshot.docs
    .filter(doc => getTenantId(doc.data() || {}) === tenantId);
  const suggestionIds = suggestionDocs.map(doc => doc.id);

  const commentStatsMap = {};
  if (suggestionIds.length > 0) {
    const commentDocs = await queryCollectionInChunks(db, {
      collectionName: 'comments',
      fieldName: 'suggestionId',
      values: suggestionIds,
    });

    commentDocs
      .filter(doc => getTenantId(doc.data() || {}) === tenantId)
      .forEach(doc => {
        const suggestionId = doc.data().suggestionId;
        if (!commentStatsMap[suggestionId]) {
          commentStatsMap[suggestionId] = {
            totalCount: 0,
            pendingCount: 0,
            publicCount: 0,
          };
        }

        const stats = buildCommentStats([doc]);
        commentStatsMap[suggestionId].totalCount += stats.totalCount;
        commentStatsMap[suggestionId].pendingCount += stats.pendingCount;
        commentStatsMap[suggestionId].publicCount += stats.publicCount;
      });
  }

  const suggestions = suggestionDocs.map(doc => {
    const data = { id: doc.id, ...doc.data() };
    const type = normalizeSuggestionType(data.type);
    return {
      id: data.id,
      ...data,
      type,
      status: data.status || mapLegacyTagToStatus(type, data.tag, data.approved),
      priority: data.priority || 'mittel',
      labels: data.labels || [],
      ticketNumber: data.ticketNumber || null,
      app: appsMap[data.appId] || { name: 'Unknown App' },
      commentCount: commentStatsMap[data.id]?.totalCount || 0,
      pendingCommentCount: commentStatsMap[data.id]?.pendingCount || 0
    };
  });

  suggestions.sort(compareAdminSuggestions);
  return { suggestions, apps };
}

// Admin: list tenants for SaaS operations
app.get('/api/admin/tenants', requireAdminAuth, async (req, res) => {
  try {
    res.json(await loadAdminTenants());
  } catch (error) {
    console.error('Error listing admin tenants:', error);
    res.status(500).json({ error: 'Failed to list tenants' });
  }
});

// Admin: provision a new SaaS tenant with one initial board
app.post('/api/admin/tenants', requireAdminAuth, rateLimit(60000, 5), async (req, res) => {
  try {
    let config;
    try {
      config = buildTenantProvisionConfig(req.body || {});
    } catch (error) {
      return res.status(400).json({ error: error.message || 'Invalid tenant data' });
    }

    const tenantRef = db.collection('tenants').doc(config.tenantId);
    const tenantDoc = await tenantRef.get();
    if (tenantDoc.exists) {
      return res.status(409).json({ error: 'Tenant already exists' });
    }

    const slugSnapshot = await db.collection('tenants')
      .where('slug', '==', config.tenantSlug)
      .limit(1)
      .get();

    if (!slugSnapshot.empty) {
      return res.status(409).json({ error: 'Tenant slug already exists' });
    }

    const timestamp = admin.firestore.FieldValue.serverTimestamp();
    const docs = buildTenantProvisionDocuments(config, timestamp);
    const appRef = db.collection('apps').doc();
    const counterRef = db.collection('counters').doc(appRef.id);

    const batch = db.batch();
    batch.create(tenantRef, docs.tenant);
    batch.create(appRef, docs.app);
    batch.create(counterRef, docs.counter);
    await batch.commit();

    res.status(201).json({
      tenant: {
        id: config.tenantId,
        slug: config.tenantSlug,
        name: config.tenantName,
      },
      app: {
        id: appRef.id,
        slug: config.appSlug,
        name: config.appName,
        ticketPrefix: config.ticketPrefix,
      },
      urls: {
        publicBoard: `/?tenant=${encodeURIComponent(config.tenantSlug)}&app=${encodeURIComponent(config.appSlug)}`,
        tenantAdmin: `/tenant-admin.html?tenant=${encodeURIComponent(config.tenantSlug)}`,
      },
    });
  } catch (error) {
    console.error('Error provisioning tenant:', error);
    res.status(500).json({ error: 'Failed to provision tenant' });
  }
});

// Tenant Admin: apps in one tenant
app.get('/api/admin/tenants/:tenantSlug/apps', requireTenantAccess(), async (req, res) => {
  try {
    const tenant = await resolveAdminTenantFromParam(req, res);
    if (!tenant) return;

    res.json(await loadTenantApps(tenant.id));
  } catch (error) {
    console.error('Error fetching tenant admin apps:', error);
    res.status(500).json({ error: 'Failed to fetch tenant apps' });
  }
});

// Board-Anlage — geteilt von der Tenant-Admin-Konsole und der v1-API. Beide
// Pfade müssen dieselbe Slug-Kollisionsprüfung, dasselbe Free-Plan-Board-Gate
// und dieselbe Zähler-Anlage bekommen; ein zweiter, nachgebauter Pfad wäre
// genau die Stelle, an der das Board-Limit später still auseinanderläuft.
// `tenant` stammt in beiden Aufrufpfaden aus der Plan-Quelle (Admin-Konsole:
// findMemberTenantBySlug, API-Schluessel: findMemberTenantById) und traegt unter
// Postgres damit `plan`. requiresProUpgradeResolved kapselt die Fail-open-Regel:
// ein nicht aufloesbarer Plan sperrt nicht.
async function createTenantBoard(tenant, body = {}) {
  const boardName = validateInput(body.boardName || body.name, 120);
  if (!boardName) {
    return { status: 400, body: { error: 'Board name is required' } };
  }

  const requestedSlug = body.boardSlug || body.slug;
  const boardSlug = requestedSlug
    ? parseSlugParam(String(requestedSlug))
    : buildAppSlug(boardName);
  if (!boardSlug) {
    return { status: 400, body: { error: 'Invalid board slug' } };
  }

  const ticketPrefix = buildTicketPrefix(body.boardTicketPrefix || body.ticketPrefix, boardName);
  const description = validateInput(body.description, 500) || `Feedback Board für ${tenant.displayName || tenant.name || tenant.slug || tenant.id}`;

  if (usePostgres()) {
    // Slug-Konflikt innerhalb des Tenants.
    const existing = await repos.apps.findBySlug(tenant.id, boardSlug);
    if (existing) {
      return { status: 409, body: { error: 'Tenant app slug already exists' } };
    }
    // Free-Plan: max. 1 Board. Gate greift nur, wenn Premium live ist
    // (billing.requiresProUpgrade respektiert BILLING_ENFORCED) und der Plan
    // nicht Pro ist. Bestehende Boards bleiben immer erhalten — nur die
    // Neu-Anlage über dem Limit wird blockiert (kulanter Downgrade).
    if (billing.requiresProUpgradeResolved(tenant, { postgres: usePostgres() })) {
      const boards = await repos.apps.listByTenant(tenant.id);
      if (boards.length >= planLimits.FREE_MAX_BOARDS) {
        return {
          status: 402,
          body: {
            error: `Der Free-Plan erlaubt nur ${planLimits.FREE_MAX_BOARDS} Board. Upgrade auf Pro für unbegrenzte Boards.`,
            code: 'upgrade_required',
            resource: 'boards',
            limit: planLimits.FREE_MAX_BOARDS,
          },
        };
      }
    }
    const created = await repos.apps.create({
      id: crypto.randomUUID(),
      tenantId: tenant.id,
      name: boardName,
      description,
      slug: boardSlug,
      ticketPrefix,
      labels: [],
    });
    return { status: 201, body: created };
  }

  // Firestore (Legacy) — unverändert.
  const slugSnapshot = await db.collection('apps')
    .where('slug', '==', boardSlug)
    .get();
  const hasTenantSlugConflict = slugSnapshot.docs
    .some(doc => getTenantId(doc.data() || {}) === tenant.id);
  if (hasTenantSlugConflict) {
    return { status: 409, body: { error: 'Tenant app slug already exists' } };
  }

  const timestamp = admin.firestore.FieldValue.serverTimestamp();
  const appRef = db.collection('apps').doc();
  const appData = {
    tenantId: tenant.id,
    name: boardName,
    description,
    slug: boardSlug,
    ticketPrefix,
    labels: [],
    createdAt: timestamp,
    updatedAt: timestamp,
  };

  const batch = db.batch();
  batch.set(appRef, appData);
  batch.set(db.collection('counters').doc(appRef.id), {
    tenantId: tenant.id,
    prefix: ticketPrefix,
    nextNumber: 1,
    updatedAt: timestamp,
  });
  await batch.commit();

  return {
    status: 201,
    body: {
      id: appRef.id,
      tenantId: tenant.id,
      name: boardName,
      description,
      slug: boardSlug,
      ticketPrefix,
      labels: [],
    },
  };
}

// Board umbenennen/Beschreibung ändern. Slug und Ticket-Prefix bleiben
// unveränderlich: am Slug hängen bestehende Key-Integrationen und öffentliche
// Board-URLs, am Prefix die bereits vergebenen Ticketnummern.
// Der Tenant-Scope steckt bereits im aufgelösten `tenantApp` (loadApiKeyAppBySlug
// bzw. die Admin-Auflösung) — hier wird nur noch das Board selbst geschrieben.
async function updateTenantBoard(tenantApp, body = {}) {
  const has = key => Object.prototype.hasOwnProperty.call(body, key);
  const updates = {};

  if (has('slug') || has('ticketPrefix')) {
    return {
      status: 400,
      body: { error: 'slug und ticketPrefix sind unveränderlich' },
    };
  }

  if (has('name')) {
    const name = validateInput(body.name, 120);
    if (!name) return { status: 400, body: { error: 'Invalid board name' } };
    updates.name = name;
  }

  if (has('description')) {
    if (typeof body.description !== 'string') {
      return { status: 400, body: { error: 'Invalid board description' } };
    }
    // Leerstring löscht die Beschreibung; validateInput liefert dafür null.
    const description = body.description.trim() === '' ? '' : validateInput(body.description, 500);
    if (description === null) return { status: 400, body: { error: 'Invalid board description' } };
    updates.description = description;
  }

  if (Object.keys(updates).length === 0) {
    return { status: 400, body: { error: 'No supported fields provided (name, description)' } };
  }

  if (usePostgres()) {
    const updated = await repos.apps.update(tenantApp.id, updates);
    return { status: 200, body: updated };
  }

  await db.collection('apps').doc(tenantApp.id).update({
    ...updates,
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });

  return { status: 200, body: { ...tenantApp, ...updates } };
}

// Wie viele Suggestions pro Durchgang abgeraeumt werden. Begrenzt den
// Speicherbedarf und die Zahl der Batches — NICHT die Nebenlaeufigkeit:
// queryCollectionInChunks feuert seine 10er-Chunks per Promise.all, ein
// Durchgang erzeugt also rund SLICE/10 gleichzeitige Reads je Collection.
const BOARD_DELETE_SLICE = 200;

// Loescht ein Board samt aller abhaengigen Daten.
//
// WICHTIG, Firestore: Die Reihenfolge IST die Korrektheit. Ein Dokument wird nie
// vor dem geloescht, was nur ueber es erreichbar ist, und das App-Dokument
// zuletzt. Bricht der Vorgang ab, bleibt das Board sichtbar und ein erneuter
// Aufruf zaehlt neu auf — er konvergiert. Wuerde das App-Dokument zuerst
// verschwinden, waeren die restlichen Eintraege nicht mehr aufzaehlbar, taeten
// aber weiter in den Tenant-Stats auftauchen.
//
// BEWUSST KEIN NOTIFY: Der Einzel-Delete verschickt notifySuggestionCreator(...,
// 'rejected', ...). Hier waeren das bei einem gewachsenen Board hunderte Mails,
// nach einem Abbruch teils doppelt. Nicht "aus Konsistenz" ergaenzen.
async function deleteTenantBoard(tenant, appId, body = {}) {
  if (!appId || !/^[a-zA-Z0-9_-]+$/.test(appId)) {
    return { status: 400, body: { error: 'Invalid board ID format' } };
  }

  const board = await findTenantApp(tenant, appId);
  // Gleicher Body wie "nicht gefunden", damit fremde Board-IDs nicht abfragbar sind.
  if (!board) {
    return { status: 404, body: { error: 'Board nicht gefunden' } };
  }

  // Altbestaende koennen ohne slug-Feld existieren; dann bestaetigt die ID.
  // Leereingabe vorher abweisen, sonst wuerde '' === '' die Sperre aushebeln.
  const expected = board.slug || board.id;
  const provided = typeof body.confirm === 'string' ? body.confirm.trim() : '';
  if (!provided || provided !== expected) {
    return {
      status: 400,
      body: { error: `Zur Bestätigung bitte den Board-Slug "${expected}" eingeben.` },
    };
  }

  let deleted;

  if (usePostgres()) {
    deleted = await repos.apps.remove(board.id, tenant.id);
    if (!deleted) return { status: 404, body: { error: 'Board nicht gefunden' } };
  } else {
    deleted = { suggestions: 0, comments: 0, votes: 0, releases: 0, activity: 0, attachments: 0 };
    // --- A: Suggestions und ihre Blaetter, scheibenweise -------------------
    const suggestionSnap = await db.collection('suggestions')
      .where('appId', '==', board.id)
      .select('tenantId')
      .get();
    const scoped = suggestionSnap.docs
      .filter(doc => getTenantId(doc.data() || {}) === tenant.id);

    for (let i = 0; i < scoped.length; i += BOARD_DELETE_SLICE) {
      const slice = scoped.slice(i, i + BOARD_DELETE_SLICE);
      const ids = slice.map(doc => doc.id);

      // throwOnError: ein verschluckter Lesefehler wuerde hier Kinder als nicht
      // vorhanden ausweisen, deren Eltern gleich geloescht werden.
      const [comments, votes, activity] = await Promise.all([
        queryCollectionInChunks(db, { collectionName: 'comments', fieldName: 'suggestionId', values: ids, applyChunkQuery: q => q.select(), throwOnError: true }),
        queryCollectionInChunks(db, { collectionName: 'votes', fieldName: 'suggestionId', values: ids, applyChunkQuery: q => q.select(), throwOnError: true }),
        queryCollectionInChunks(db, { collectionName: 'activity', fieldName: 'ticketId', values: ids, applyChunkQuery: q => q.select(), throwOnError: true }),
      ]);

      deleted.comments += await deleteDocsInChunks(db, comments);
      deleted.votes += await deleteDocsInChunks(db, votes);
      deleted.activity += await deleteDocsInChunks(db, activity);
      deleted.suggestions += await deleteDocsInChunks(db, slice);
    }

    // --- B: Releases, nach den Eintraegen ----------------------------------
    const releaseSnap = await db.collection('releases')
      .where('appId', '==', board.id)
      .select('tenantId')
      .get();
    deleted.releases = await deleteDocsInChunks(
      db,
      releaseSnap.docs.filter(doc => getTenantId(doc.data() || {}) === tenant.id)
    );

    // --- C: Zaehler. Die Dokument-ID IST die appId, also nur ueber sie
    // erreichbar — vor dem App-Dokument loeschen, sonst bleibt er fuer immer
    // liegen. Kein Tenant-Check: die ID ist bereits verifiziert.
    await db.collection('counters').doc(board.id).delete();

    // --- D: das Board selbst, zuletzt --------------------------------------
    await db.collection('apps').doc(board.id).delete();
    // attachments bleibt 0: in Firestore stecken die Screenshots als base64 in
    // den Dokumenten selbst und verschwinden mit ihnen. Nicht anwendbar, nicht null.
  }

  return {
    status: 200,
    body: {
      success: true,
      message: 'Board gelöscht',
      board: { id: board.id, slug: board.slug || null, name: board.name || null },
      deleted,
    },
  };
}

// Tenant Admin: create a board/app in one tenant
app.post('/api/admin/tenants/:tenantSlug/apps', requireTenantAccess(['owner', 'admin']), rateLimit(60000, 10), async (req, res) => {
  try {
    const tenant = await resolveAdminTenantFromParam(req, res);
    if (!tenant) return;

    const { status, body } = await createTenantBoard(tenant, req.body || {});
    res.status(status).json(body);
  } catch (error) {
    console.error('Error creating tenant board:', error);
    res.status(500).json({ error: 'Failed to create tenant board' });
  }
});

// Tenant Admin: delete a board/app in one tenant
app.delete('/api/admin/tenants/:tenantSlug/apps/:appId', requireTenantAccess(['owner', 'admin']), async (req, res) => {
  try {
    const tenant = await resolveAdminTenantFromParam(req, res);
    if (!tenant) return;

    const { status, body } = await deleteTenantBoard(tenant, req.params.appId, req.body || {});
    res.status(status).json(body);
  } catch (error) {
    console.error('Error deleting tenant board:', error);
    res.status(500).json({ error: 'Failed to delete tenant board' });
  }
});

// Tenant Admin: stats in one tenant
app.get('/api/admin/tenants/:tenantSlug/stats', requireTenantAccess(), async (req, res) => {
  try {
    const tenant = await resolveAdminTenantFromParam(req, res);
    if (!tenant) return;

    const { suggestions, apps } = await loadTenantAdminSuggestions(tenant.id);
    let totalVotes;
    if (usePostgres()) {
      totalVotes = await repos.votes.countByTenant(tenant.id);
    } else {
      const votesSnapshot = await db.collection('votes').where('tenantId', '==', tenant.id).get();
      totalVotes = votesSnapshot.docs.filter(doc => getTenantId(doc.data() || {}) === tenant.id).length;
    }

    res.json({
      totalApps: apps.length,
      totalSuggestions: suggestions.length,
      totalVotes,
      totalBugs: suggestions.filter(item => item.type === 'bug').length,
      totalTickets: suggestions.filter(item => item.type === 'ticket').length,
      totalFeatures: suggestions.filter(item => item.type === 'feature').length,
      pendingSuggestions: suggestions.filter(item => !item.approved).length,
      pendingComments: suggestions.reduce((sum, item) => sum + (item.pendingCommentCount || 0), 0),
    });
  } catch (error) {
    console.error('Error fetching tenant admin stats:', error);
    res.status(500).json({ error: 'Failed to fetch tenant statistics' });
  }
});

// Tenant Admin: workspace settings in one tenant
app.get('/api/admin/tenants/:tenantSlug/settings', requireTenantAccess(), async (req, res) => {
  try {
    const tenant = await resolveAdminTenantFromParam(req, res);
    if (!tenant) return;

    const apps = await loadTenantApps(tenant.id);
    res.json(buildTenantSettingsResponse(tenant, apps));
  } catch (error) {
    console.error('Error fetching tenant settings:', error);
    res.status(500).json({ error: 'Failed to fetch tenant settings' });
  }
});

// Tenant Admin: update workspace settings in one tenant
app.put('/api/admin/tenants/:tenantSlug/settings', requireTenantAccess(['owner', 'admin']), async (req, res) => {
  try {
    const tenant = await resolveAdminTenantFromParam(req, res);
    if (!tenant) return;

    const apps = await loadTenantApps(tenant.id);
    const defaultBoard = apps[0] || null;
    let settingsUpdate;

    try {
      settingsUpdate = buildTenantSettingsUpdate(req.body || {}, tenant, defaultBoard);
    } catch (error) {
      return res.status(400).json({ error: error.message || 'Invalid tenant settings' });
    }

    if (settingsUpdate.plainTenant.slug !== (tenant.slug || tenant.id)) {
      if (usePostgres()) {
        const existing = await repos.tenants.findBySlug(settingsUpdate.plainTenant.slug);
        if (existing && existing.id !== tenant.id) {
          return res.status(409).json({ error: 'Workspace slug already exists' });
        }
      } else {
        const slugSnapshot = await db.collection('tenants')
          .where('slug', '==', settingsUpdate.plainTenant.slug)
          .limit(2)
          .get();
        const hasConflict = slugSnapshot.docs.some(doc => doc.id !== tenant.id);
        if (hasConflict) {
          return res.status(409).json({ error: 'Workspace slug already exists' });
        }
      }
    }

    if (usePostgres()) {
      // Kein counters-Table in Postgres: ticketPrefix lebt direkt auf der App.
      await repos.tenants.update(tenant.id, {
        name: settingsUpdate.plainTenant.name,
        displayName: settingsUpdate.plainTenant.displayName,
        slug: settingsUpdate.plainTenant.slug,
        emailFromName: settingsUpdate.plainTenant.emailSettings.fromName,
        emailReplyTo: settingsUpdate.plainTenant.emailSettings.replyTo,
      });
      if (defaultBoard && settingsUpdate.plainDefaultBoard) {
        await repos.apps.update(defaultBoard.id, {
          name: settingsUpdate.plainDefaultBoard.name,
          slug: settingsUpdate.plainDefaultBoard.slug,
          ticketPrefix: settingsUpdate.plainDefaultBoard.ticketPrefix,
        });
      }
    } else {
      const batch = db.batch();
      batch.set(db.collection('tenants').doc(tenant.id), settingsUpdate.tenantUpdate, { merge: true });

      if (defaultBoard && settingsUpdate.appUpdate && settingsUpdate.counterUpdate) {
        batch.set(db.collection('apps').doc(defaultBoard.id), settingsUpdate.appUpdate, { merge: true });
        batch.set(db.collection('counters').doc(defaultBoard.id), settingsUpdate.counterUpdate, { merge: true });
      }

      await batch.commit();
    }

    const responseApps = defaultBoard
      ? apps.map(appData => appData.id === defaultBoard.id ? settingsUpdate.plainDefaultBoard : appData)
      : apps;
    res.json(buildTenantSettingsResponse(settingsUpdate.plainTenant, responseApps));
  } catch (error) {
    console.error('Error updating tenant settings:', error);
    res.status(500).json({ error: 'Failed to update tenant settings' });
  }
});

// ---------------------------------------------------------------------------
// Billing (Stripe). Aktiv nur mit STRIPE_SECRET_KEY; der Abo-Status wird per
// Webhook nach `tenants` synchronisiert (Single Source of Truth = Stripe).
// Nur im Postgres-Modus — Billing ist eine reine Neon/SaaS-Funktion.
// ---------------------------------------------------------------------------

async function applyBillingToTenant(tenantId, subscription, customerId) {
  const fields = billing.mapSubscriptionToBilling(subscription);
  if (customerId) {
    fields.stripeCustomerId = typeof customerId === 'string' ? customerId : customerId.id;
  }
  // Reconciliation gegen verspätete Events eines ALTEN Abos: eine Herabstufung
  // (Free) nur anwenden, wenn dieses Abo auch das aktuell hinterlegte ist.
  // Sonst würde der Cancel eines abgelösten Abos einen Tenant herabstufen, der
  // bereits auf ein neueres aktives Abo gewechselt ist. Upgrades (Pro) gelten
  // immer und übernehmen die Führung.
  if (fields.plan === billing.PLAN_FREE) {
    const tenant = await repos.tenants.findById(tenantId);
    if (tenant && tenant.stripeSubscriptionId && tenant.stripeSubscriptionId !== subscription.id) {
      return; // Cancel eines nicht mehr aktuellen Abos -> ignorieren
    }
  }
  await repos.tenants.update(tenantId, fields);
}

async function handleStripeEvent(stripe, event) {
  if (!usePostgres()) return; // Billing lebt in Neon
  if (event.type === 'checkout.session.completed') {
    const session = event.data.object;
    const tenantId = session.client_reference_id || session.metadata?.tenantId;
    if (!tenantId || !session.subscription) return;
    const subscription = await stripe.subscriptions.retrieve(session.subscription);
    await applyBillingToTenant(tenantId, subscription, session.customer);
    await repos.billing.markCheckoutCompleted(session.id);
    return;
  }
  if (event.type === 'customer.subscription.created'
    || event.type === 'customer.subscription.updated'
    || event.type === 'customer.subscription.deleted') {
    const tenantId = event.data.object?.metadata?.tenantId;
    if (!tenantId) return;
    // Stripe garantiert keine Event-Reihenfolge. Statt dem (evtl. veralteten)
    // Event-Payload den AKTUELLEN Stand von Stripe holen -> ein verspäteter
    // alter Event überschreibt so keine neuere Kündigung.
    const subscription = await stripe.subscriptions.retrieve(event.data.object.id);
    await applyBillingToTenant(tenantId, subscription, subscription.customer);
    return;
  }

  // Rechnungen werden vor der automatischen Finalisierung als Draft erzeugt.
  // Der produktbezogene §19-Hinweis wird deshalb hier gesetzt, statt die
  // kontoweiten (mit FamilyManager geteilten) Rechnungseinstellungen zu ändern.
  if (event.type === 'invoice.created') {
    const invoice = event.data.object || {};
    const subscriptionRef = invoice.subscription
      || invoice.parent?.subscription_details?.subscription;
    const subscriptionId = typeof subscriptionRef === 'string'
      ? subscriptionRef
      : subscriptionRef?.id;
    if (!invoice.id || !subscriptionId || invoice.status !== 'draft') return;
    const subscription = await stripe.subscriptions.retrieve(subscriptionId);
    if (!subscription.metadata?.tenantId) return;
    if (invoice.footer !== SMALL_BUSINESS_INVOICE_FOOTER) {
      await stripe.invoices.update(invoice.id, { footer: SMALL_BUSINESS_INVOICE_FOOTER });
    }
    return;
  }

  // Wiederkehrende Zahlungen passieren asynchron. Subscription-Events bleiben
  // die Plan-Quelle; Invoice-Events re-synchronisieren denselben aktuellen
  // Subscription-Stand, damit Zahlungserfolg/-fehler nicht nur vom Dashboard-
  // Timing abhängen. Stripe-E-Mails/Smart Retries werden im Dashboard aktiviert.
  if (event.type === 'invoice.paid'
    || event.type === 'invoice.payment_failed'
    || event.type === 'invoice.payment_action_required'
    || event.type === 'invoice.finalization_failed') {
    const invoice = event.data.object || {};
    const subscriptionRef = invoice.subscription
      || invoice.parent?.subscription_details?.subscription;
    const subscriptionId = typeof subscriptionRef === 'string'
      ? subscriptionRef
      : subscriptionRef?.id;
    if (!subscriptionId) return;
    const subscription = await stripe.subscriptions.retrieve(subscriptionId);
    const tenantId = subscription.metadata?.tenantId;
    if (!tenantId) return;
    await applyBillingToTenant(tenantId, subscription, subscription.customer);
  }
}

// Stripe-Webhook (Roh-Body via express.raw, siehe Middleware oben).
app.post('/api/stripe/webhook', async (req, res) => {
  const stripe = billing.getStripe();
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET?.trim();
  if (!stripe || !webhookSecret) {
    return res.status(503).json({ error: 'Billing not configured' });
  }
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], webhookSecret);
  } catch (err) {
    console.error('Stripe webhook signature verification failed:', err.message);
    return res.status(400).json({ error: 'Invalid signature' });
  }
  try {
    let eventClaimed = false;
    if (usePostgres()) {
      const eventState = await repos.billing.beginWebhookEvent(event.id, event.type);
      if (eventState === 'processed') {
        return res.json({ received: true, duplicate: true });
      }
      if (eventState === 'processing') {
        // Noch kein 2xx: Stripe soll erneut zustellen, falls der parallele
        // Handler abstürzt. Verwaiste Claims werden nach fünf Minuten übernommen.
        return res.status(409).json({ received: false, processing: true });
      }
      eventClaimed = eventState === 'claimed';
    }
    await handleStripeEvent(stripe, event);
    if (eventClaimed) await repos.billing.completeWebhookEvent(event.id);
  } catch (err) {
    if (usePostgres() && event?.id) {
      try { await repos.billing.releaseWebhookEvent(event.id); } catch (_) { /* Stripe retry bleibt maßgeblich */ }
    }
    console.error('Stripe webhook handler error:', err.message);
    return res.status(500).json({ error: 'Webhook handler failed' });
  }
  res.json({ received: true });
});

// API-Schlüssel & MCP sind ein Pro-Feature. Das feature-unabhängige Gate lebt in
// lib/billing.js (billing.requiresProUpgrade); hier nur der usePostgres-Flag als
// Plan-Quelle reingereicht. Bis Premium live ist, hat jeder vollen Zugriff.
function apiAccessRequiresUpgrade(tenant) {
  return billing.requiresProUpgrade(tenant, { postgres: usePostgres() });
}

// Tenant Admin: aktueller Plan/Abo-Status (für die Konsolen-UI).
app.get('/api/admin/tenants/:tenantSlug/billing', requireTenantAccess(), async (req, res) => {
  try {
    if (!usePostgres()) return res.status(404).json({ error: 'Not found' }); // Billing lebt in Neon
    const tenant = await resolveAdminTenantFromParam(req, res);
    if (!tenant) return;
    // Nutzung vs. Limits — nur zählen, wenn das Gating überhaupt live ist
    // (sonst kein Extra-Query in der Beta). Die Konsole zeigt daraus „1/1 Board".
    let usage = null;
    if (billing.proGatingActive({ postgres: usePostgres() })) {
      const [boards, members, invites] = await Promise.all([
        repos.apps.listByTenant(tenant.id),
        repos.memberships.listByTenant(tenant.id),
        repos.invites.listByTenant(tenant.id),
      ]);
      const memberCount = members.filter(m => (m.status || 'active') === 'active').length
        + invites.filter(i => (i.status || 'pending') === 'pending').length;
      usage = {
        boards: boards.length,
        members: memberCount,
        boardLimit: planLimits.FREE_MAX_BOARDS,
        memberLimit: planLimits.FREE_MAX_MEMBERS,
      };
    }
    res.json({
      plan: tenant.plan || billing.PLAN_FREE,
      subscriptionStatus: tenant.subscriptionStatus || null,
      currentPeriodEnd: tenant.currentPeriodEnd || null,
      trialEndsAt: tenant.trialEndsAt || null,
      hasSubscription: !!tenant.stripeCustomerId,
      usage,
      billingEnabled: billing.billingEnabled(),
      // Steuert, ob Pro-Features (API/MCP) tatsächlich gesperrt werden. Solange
      // false, haben alle vollen Zugriff — Premium ist noch nicht live.
      billingEnforced: billing.billingEnforced(),
      // Checkout braucht zusätzlich zum Secret-Key einen konfigurierten Preis —
      // sonst würde "Upgrade" garantiert in ein 503 laufen. Das Portal (Abo
      // verwalten) genügt der Secret-Key allein.
      checkoutReady: billing.billingEnabled() && !!process.env.STRIPE_PRICE_PRO,
      priceEur: PRO_PRICE_EUR,
      termsVersion: BILLING_TERMS_VERSION,
    });
  } catch (error) {
    console.error('Error loading billing status:', error);
    res.status(500).json({ error: 'Failed to load billing status' });
  }
});

// Tenant Admin (Owner): Checkout für Pro starten.
app.post('/api/admin/tenants/:tenantSlug/billing/checkout', requireTenantAccess(['owner']), rateLimit(60000, 10), async (req, res) => {
  let attemptId = null;
  try {
    if (!usePostgres()) return res.status(404).json({ error: 'Not found' }); // Billing lebt in Neon
    const stripe = billing.getStripe();
    const priceId = process.env.STRIPE_PRICE_PRO;
    if (!stripe || !priceId) return res.status(503).json({ error: 'Billing ist nicht konfiguriert' });
    const tenant = await resolveAdminTenantFromParam(req, res);
    if (!tenant) return;
    // Bereits ein aktives Abo? Kein zweites Checkout -> ins Portal verweisen.
    if (billing.PRO_STATUSES.has(tenant.subscriptionStatus)) {
      return res.status(409).json({ error: 'Es besteht bereits ein aktives Abo. Verwalte es über das Kundenportal.' });
    }
    if (req.body?.acceptTerms !== true || req.body?.confirmBusinessCustomer !== true) {
      return res.status(400).json({
        error: 'Bitte akzeptiere die AGB und bestätige, dass du als Unternehmer handelst.',
        code: 'billing_consent_required',
      });
    }

    attemptId = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + CHECKOUT_TTL_MS);
    const acceptedBy = req.tenantAuth?.user?.email
      || (req.tenantAuth?.type === 'admin' ? 'platform-admin' : null);
    const reservation = await repos.billing.reserveCheckout({
      tenantId: tenant.id,
      attemptId,
      termsVersion: BILLING_TERMS_VERSION,
      acceptedBy,
      expiresAt,
    });
    if (!reservation.reserved) {
      const existing = reservation.checkout;
      if (existing?.status === 'ready' && existing.checkoutUrl) {
        return res.json({ url: existing.checkoutUrl, reused: true });
      }
      return res.status(409).json({
        error: 'Checkout wird bereits vorbereitet. Bitte versuche es gleich erneut.',
        code: 'checkout_in_progress',
        retryable: true,
      });
    }

    const configuredPrice = await stripe.prices.retrieve(priceId);
    const priceValidation = billing.validateProPrice(configuredPrice, {
      unitAmount: PRO_PRICE_EUR * 100,
      currency: 'eur',
    });
    if (!priceValidation.valid) {
      console.error('Configured Stripe Pro price is invalid:', priceValidation.reason);
      await repos.billing.markCheckoutFailed(attemptId);
      attemptId = null;
      return res.status(503).json({ error: 'Der Pro-Preis ist nicht korrekt konfiguriert' });
    }

    const returnUrl = `${buildRequestBaseUrl(req)}/tenant-admin.html?tenant=${encodeURIComponent(tenant.slug || tenant.id)}`;
    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      integration_identifier: CHECKOUT_INTEGRATION_IDENTIFIER,
      line_items: [{ price: priceId, quantity: 1 }],
      client_reference_id: tenant.id,
      metadata: { tenantId: tenant.id },
      subscription_data: { metadata: { tenantId: tenant.id } },
      customer: tenant.stripeCustomerId || undefined,
      customer_email: tenant.stripeCustomerId ? undefined : (req.tenantAuth?.user?.email || undefined),
      customer_update: tenant.stripeCustomerId ? { address: 'auto', name: 'auto' } : undefined,
      billing_address_collection: 'required',
      automatic_tax: { enabled: false },
      managed_payments: { enabled: false },
      branding_settings: {
        display_name: 'Roadlight',
        background_color: '#FAF8F5',
        button_color: '#4F46E5',
        border_style: 'rounded',
      },
      custom_text: {
        submit: {
          message: 'Nur für Unternehmer (§ 14 BGB). 9 € pro Monat. Das Abo verlängert sich monatlich und kann jederzeit zum Ende des laufenden Abrechnungszeitraums gekündigt werden.',
        },
      },
      allow_promotion_codes: true,
      locale: 'de',
      expires_at: Math.floor(expiresAt.getTime() / 1000),
      success_url: `${returnUrl}&billing=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${returnUrl}&billing=cancelled`,
    }, { idempotencyKey: `roadlight-checkout-${attemptId}` });
    await repos.billing.markCheckoutReady(attemptId, {
      stripeSessionId: session.id,
      checkoutUrl: session.url,
    });
    res.json({ url: session.url });
  } catch (error) {
    if (attemptId && usePostgres()) {
      try { await repos.billing.markCheckoutFailed(attemptId); } catch (_) { /* Originalfehler melden */ }
    }
    console.error('Error creating checkout session:', error);
    res.status(500).json({ error: 'Checkout konnte nicht gestartet werden' });
  }
});

// Tenant Admin (Owner): Stripe Customer Portal öffnen (Abo verwalten/kündigen).
app.post('/api/admin/tenants/:tenantSlug/billing/portal', requireTenantAccess(['owner']), rateLimit(60000, 10), async (req, res) => {
  try {
    if (!usePostgres()) return res.status(404).json({ error: 'Not found' }); // Billing lebt in Neon
    const stripe = billing.getStripe();
    if (!stripe) return res.status(503).json({ error: 'Billing ist nicht konfiguriert' });
    const tenant = await resolveAdminTenantFromParam(req, res);
    if (!tenant) return;
    if (!tenant.stripeCustomerId) return res.status(400).json({ error: 'Kein aktives Abo vorhanden' });
    const session = await stripe.billingPortal.sessions.create({
      customer: tenant.stripeCustomerId,
      configuration: process.env.STRIPE_PORTAL_CONFIGURATION || undefined,
      return_url: `${buildRequestBaseUrl(req)}/tenant-admin.html?tenant=${encodeURIComponent(tenant.slug || tenant.id)}`,
    });
    res.json({ url: session.url });
  } catch (error) {
    console.error('Error creating portal session:', error);
    res.status(500).json({ error: 'Portal konnte nicht geöffnet werden' });
  }
});

// Tenant Admin: members and pending invites in one tenant
app.get('/api/admin/tenants/:tenantSlug/members', requireTenantAccess(), async (req, res) => {
  try {
    const tenant = await resolveAdminTenantFromParam(req, res);
    if (!tenant) return;

    res.json(await loadTenantTeam(tenant.id));
  } catch (error) {
    console.error('Error fetching tenant team:', error);
    res.status(500).json({ error: 'Failed to fetch tenant team' });
  }
});

// Tenant Admin: update one member role/status
app.put('/api/admin/tenants/:tenantSlug/members/:membershipId', requireTenantAccess(['owner', 'admin']), async (req, res) => {
  try {
    const tenant = await resolveAdminTenantFromParam(req, res);
    if (!tenant) return;

    const { membershipId } = req.params;
    const resolved = await resolveTenantMembershipById(tenant.id, membershipId);
    if (resolved.error) {
      return res.status(resolved.errorStatus).json({ error: resolved.error });
    }

    const requestedRole = req.body?.role === undefined
      ? resolved.membership.role
      : req.body.role;
    const requestedStatus = req.body?.status === undefined
      ? resolved.membership.status || 'active'
      : String(req.body.status || '').trim().toLowerCase();

    if (!MEMBERSHIP_STATUSES.includes(requestedStatus)) {
      return res.status(400).json({ error: 'Invalid membership status' });
    }

    const mutation = await assertTenantMemberMutationAllowed(
      req,
      tenant.id,
      resolved.membership,
      requestedRole,
      requestedStatus
    );
    if (mutation.error) {
      return res.status(mutation.errorStatus).json({ error: mutation.error });
    }

    if (usePostgres()) {
      await repos.memberships.update(resolved.membershipId, { role: mutation.role, status: mutation.status });
    } else {
      await resolved.membershipDoc.ref.set({
        role: mutation.role,
        status: mutation.status,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      }, { merge: true });
    }

    res.json({
      id: resolved.membershipId,
      ...resolved.membership,
      role: mutation.role,
      status: mutation.status,
    });
  } catch (error) {
    console.error('Error updating tenant member:', error);
    res.status(500).json({ error: 'Failed to update member' });
  }
});

// Tenant Admin: disable one member
app.delete('/api/admin/tenants/:tenantSlug/members/:membershipId', requireTenantAccess(['owner', 'admin']), async (req, res) => {
  try {
    const tenant = await resolveAdminTenantFromParam(req, res);
    if (!tenant) return;

    const { membershipId } = req.params;
    const resolved = await resolveTenantMembershipById(tenant.id, membershipId);
    if (resolved.error) {
      return res.status(resolved.errorStatus).json({ error: resolved.error });
    }

    const mutation = await assertTenantMemberMutationAllowed(
      req,
      tenant.id,
      resolved.membership,
      resolved.membership.role,
      'disabled'
    );
    if (mutation.error) {
      return res.status(mutation.errorStatus).json({ error: mutation.error });
    }

    if (usePostgres()) {
      await repos.memberships.update(resolved.membershipId, { status: 'disabled', disabledAt: new Date() });
    } else {
      await resolved.membershipDoc.ref.set({
        status: 'disabled',
        disabledAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      }, { merge: true });
    }

    res.json({ success: true, id: resolved.membershipId, status: 'disabled' });
  } catch (error) {
    console.error('Error disabling tenant member:', error);
    res.status(500).json({ error: 'Failed to disable member' });
  }
});

// Wer eingeladen wird, könnte die Einladung nie annehmen: Die öffentliche
// Annahme löst nur aktive Workspaces auf.
function rejectPrivateInvite(tenant, res) {
  if (tenant.status !== PRIVATE_TENANT_STATUS) return false;
  res.status(409).json({ error: 'Private Workspaces haben keine Einladungen.' });
  return true;
}

// Tenant Admin: create invite for one tenant
app.post('/api/admin/tenants/:tenantSlug/invites', requireTenantAccess(['owner', 'admin']), rateLimit(60000, 10), async (req, res) => {
  try {
    const tenant = await resolveAdminTenantFromParam(req, res);
    if (!tenant) return;
    if (rejectPrivateInvite(tenant, res)) return;

    let email;
    try {
      email = normalizeInviteEmail(req.body?.email);
    } catch (error) {
      return res.status(400).json({ error: error.message || 'Invalid invite email' });
    }

    const role = normalizeMembershipRole(req.body?.role);
    if (!MEMBERSHIP_ROLES.includes(role)) {
      return res.status(400).json({ error: 'Invalid role' });
    }
    if (role === 'owner' && !canManageTenantOwners(req)) {
      return res.status(403).json({ error: 'Only owners can manage owner memberships' });
    }

    if (usePostgres()) {
      const pending = await repos.invites.findPending(tenant.id, email);
      if (pending) {
        return res.status(409).json({ error: 'Invite already pending for this email' });
      }
      const existing = await repos.users.findByEmail(email);
      if (existing) {
        const membership = await repos.memberships.findByTenantAndUser(tenant.id, existing.id);
        if (membership) {
          return res.status(409).json({ error: 'User is already a member of this tenant' });
        }
      }
      // Free-Plan: max. 2 Team-Mitglieder (aktive Memberships + offene Invites).
      // Gate nur bei aktivem Premium (respektiert BILLING_ENFORCED).
      if (billing.requiresProUpgrade(tenant, { postgres: usePostgres() })) {
        const [members, invites] = await Promise.all([
          repos.memberships.listByTenant(tenant.id),
          repos.invites.listByTenant(tenant.id),
        ]);
        const active = members.filter(m => (m.status || 'active') === 'active').length;
        const pending = invites.filter(i => (i.status || 'pending') === 'pending').length;
        if (active + pending >= planLimits.FREE_MAX_MEMBERS) {
          return res.status(402).json({
            error: `Der Free-Plan erlaubt nur ${planLimits.FREE_MAX_MEMBERS} Team-Mitglieder. Upgrade auf Pro für ein unbegrenztes Team.`,
            code: 'upgrade_required',
            resource: 'members',
            limit: planLimits.FREE_MAX_MEMBERS,
          });
        }
      }
    } else {
      const existingInvite = await db.collection('invites')
        .where('tenantId', '==', tenant.id)
        .where('email', '==', email)
        .where('status', '==', 'pending')
        .limit(1)
        .get();

      if (!existingInvite.empty) {
        return res.status(409).json({ error: 'Invite already pending for this email' });
      }

      const existingUser = await db.collection('users')
        .where('email', '==', email)
        .limit(1)
        .get();

      if (!existingUser.empty) {
        const userId = existingUser.docs[0].id;
        const existingMembership = await db.collection('memberships')
          .where('tenantId', '==', tenant.id)
          .where('userId', '==', userId)
          .limit(1)
          .get();

        if (!existingMembership.empty) {
          return res.status(409).json({ error: 'User is already a member of this tenant' });
        }
      }
    }

    const token = buildInviteToken();
    const inviteData = buildTenantInviteData({
      tenantId: tenant.id,
      email,
      role,
      token,
      now: new Date(),
    });

    let newInviteId;
    if (usePostgres()) {
      newInviteId = crypto.randomUUID();
      await repos.invites.create({
        id: newInviteId, tenantId: tenant.id, email, role,
        tokenHash: inviteData.tokenHash, expiresAt: inviteData.expiresAt,
      });
    } else {
      const docRef = await db.collection('invites').add(inviteData);
      newInviteId = docRef.id;
    }
    const acceptUrl = `${buildRequestBaseUrl(req)}/accept-invite.html?token=${encodeURIComponent(token)}`;
    await sendTenantInviteEmail({
      to: email,
      tenantName: tenant.displayName || tenant.name || tenant.slug || tenant.id,
      role,
      acceptUrl,
    });

    res.status(201).json({
      id: newInviteId,
      email: inviteData.email,
      role: inviteData.role,
      status: inviteData.status,
      expiresAt: inviteData.expiresAt,
      delivery: 'email',
    });
  } catch (error) {
    console.error('Error creating tenant invite:', error);
    res.status(500).json({ error: 'Failed to create invite' });
  }
});

// Tenant Admin: resend one pending invite
app.post('/api/admin/tenants/:tenantSlug/invites/:inviteId/resend', requireTenantAccess(['owner', 'admin']), rateLimit(60000, 10), async (req, res) => {
  try {
    const tenant = await resolveAdminTenantFromParam(req, res);
    if (!tenant) return;
    if (rejectPrivateInvite(tenant, res)) return;

    const { inviteId } = req.params;
    const resolved = await resolveTenantInviteById(tenant.id, inviteId);
    if (resolved.error) {
      return res.status(resolved.errorStatus).json({ error: resolved.error });
    }

    if (resolved.invite.status !== 'pending') {
      return res.status(400).json({ error: 'Only pending invites can be resent' });
    }
    // Erneutes Ausstellen verlängert die Einladung, also gilt dieselbe Regel.
    if (normalizeMembershipRole(resolved.invite.role) === 'owner' && !canManageTenantOwners(req)) {
      return res.status(403).json({ error: 'Only owners can manage owner memberships' });
    }

    const token = buildInviteToken();
    const inviteData = buildTenantInviteData({
      tenantId: tenant.id,
      email: resolved.invite.email,
      role: resolved.invite.role,
      token,
      now: new Date(),
    });

    if (usePostgres()) {
      await repos.invites.update(resolved.inviteId, {
        tokenHash: inviteData.tokenHash,
        expiresAt: inviteData.expiresAt,
        status: 'pending',
      });
    } else {
      await resolved.inviteDoc.ref.set(inviteData, { merge: true });
    }
    const acceptUrl = `${buildRequestBaseUrl(req)}/accept-invite.html?token=${encodeURIComponent(token)}`;
    await sendTenantInviteEmail({
      to: inviteData.email,
      tenantName: tenant.displayName || tenant.name || tenant.slug || tenant.id,
      role: inviteData.role,
      acceptUrl,
    });

    res.json({
      id: resolved.inviteId,
      email: inviteData.email,
      role: inviteData.role,
      status: inviteData.status,
      expiresAt: inviteData.expiresAt,
      delivery: 'email',
    });
  } catch (error) {
    console.error('Error resending tenant invite:', error);
    res.status(500).json({ error: 'Failed to resend invite' });
  }
});

// Tenant Admin: revoke one pending invite
app.delete('/api/admin/tenants/:tenantSlug/invites/:inviteId', requireTenantAccess(['owner', 'admin']), async (req, res) => {
  try {
    const tenant = await resolveAdminTenantFromParam(req, res);
    if (!tenant) return;

    const { inviteId } = req.params;
    const resolved = await resolveTenantInviteById(tenant.id, inviteId);
    if (resolved.error) {
      return res.status(resolved.errorStatus).json({ error: resolved.error });
    }

    if (resolved.invite.status !== 'pending') {
      return res.status(400).json({ error: 'Only pending invites can be revoked' });
    }

    if (usePostgres()) {
      await repos.invites.update(resolved.inviteId, {
        status: 'revoked',
        revokedAt: new Date(),
      });
    } else {
      await resolved.inviteDoc.ref.set({
        status: 'revoked',
        revokedAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      }, { merge: true });
    }

    res.json({ success: true, id: resolved.inviteId, status: 'revoked' });
  } catch (error) {
    console.error('Error revoking tenant invite:', error);
    res.status(500).json({ error: 'Failed to revoke invite' });
  }
});

// Tenant Admin: suggestions in one tenant
app.get('/api/admin/tenants/:tenantSlug/suggestions', requireTenantAccess(), async (req, res) => {
  try {
    const tenant = await resolveAdminTenantFromParam(req, res);
    if (!tenant) return;

    const { suggestions } = await loadTenantAdminSuggestions(tenant.id);
    await attachScreenshotUrls(suggestions, 'suggestion', tenant, 'admin');
    res.json(suggestions);
  } catch (error) {
    console.error('Error fetching tenant admin suggestions:', error);
    res.status(500).json({ error: 'Failed to fetch tenant suggestions' });
  }
});

// Anlegen im Board der Konsole: Diese Status haben dort eine Spalte mit „+ Ticket“.
const CONSOLE_CREATE_STATUSES = ['offen', 'in Bearbeitung', 'im Test', 'wartend'];

// Prüft die Eingaben der Anlege-Karte. Anders als validateInput entfernt oder
// ersetzt hier nichts den Text: Was nicht passt, wird abgelehnt.
function parseConsoleTicket({ title, description = '', priority = 'mittel', status = 'offen' }) {
  // Postgres lehnt Nullzeichen ab.
  const trimmed = (value, maxLength) => (
    typeof value === 'string' && !value.includes('\u0000') && value.trim().length <= maxLength
      ? value.trim()
      : null
  );
  const fields = {
    title: trimmed(title, 100), description: trimmed(description, 1000), priority, status,
  };

  if (!fields.title || /[\r\n]/.test(fields.title)) {
    return { error: 'Gib einen Titel mit höchstens 100 Zeichen in einer Zeile ein.' };
  }
  if (fields.description === null) {
    return { error: 'Die Beschreibung darf höchstens 1000 Zeichen haben.' };
  }
  if (!VALID_PRIORITIES.includes(priority)) {
    return { error: `Ungültige Priorität. Erlaubt: ${VALID_PRIORITIES.join(', ')}` };
  }
  if (!CONSOLE_CREATE_STATUSES.includes(status)) {
    return { error: `Ungültiger Status. Erlaubt: ${CONSOLE_CREATE_STATUSES.join(', ')}` };
  }
  return { fields };
}

// Tenant Admin: create a ticket in a private workspace. Eigener Zähler, damit
// schnelles Anlegen die anderen begrenzten Routen nicht sperrt.
app.post('/api/admin/tenants/:tenantSlug/suggestions', requireTenantAccess(['owner', 'admin']), rateLimit(60000, 30, new Map()), async (req, res) => {
  try {
    const tenant = req.adminTenant;
    // In einem öffentlichen Workspace wäre der Eintrag sofort öffentlich.
    if (tenant.status !== 'private') {
      return res.status(403).json({ error: 'Anlegen gibt es nur in privaten Workspaces.' });
    }
    const { fields, error } = parseConsoleTicket(req.body);
    if (error) return res.status(400).json({ error });
    const board = (await loadTenantApps(tenant.id)).find(entry => entry.id === req.body.appId);
    if (!board) return res.status(404).json({ error: 'Board nicht gefunden.' });

    const ticketNumber = await generateTicketNumber(board.id, tenant.id);
    const createdAt = writeTimestamp();
    const suggestionId = await createSuggestionRecord(tenant.id, {
      tenantId: tenant.id,
      appId: board.id,
      type: 'ticket',
      ...fields,
      tag: mapStatusToLegacyTag('ticket', fields.status),
      labels: [],
      votes: 0,
      approved: true,
      approvedAt: createdAt,
      notificationEnabled: false,
      notificationEmail: null,
      // `api:` heißt: intern angelegt, ohne Mailadresse (needsConfirm im Board).
      userFingerprint: 'api:console',
      ticketNumber,
      createdAt,
    });
    await logActivity(suggestionId, 'created', {
      detail: `Ticket "${fields.title}" in der Konsole erstellt`,
      tenantId: tenant.id,
    });

    res.status(201).json({ id: suggestionId, ticketNumber });
  } catch (error) {
    console.error('Error creating tenant ticket:', error);
    res.status(500).json({ error: 'Das Ticket ließ sich nicht anlegen.' });
  }
});

// Tenant Admin: approve suggestion
app.post('/api/admin/tenants/:tenantSlug/suggestions/:suggestionId/approve', requireTenantAccess(['owner', 'admin']), async (req, res) => {
  try {
    const tenantSlug = parseSlugParam(req.params.tenantSlug);
    const { suggestionId } = req.params;
    if (!tenantSlug || !/^[a-zA-Z0-9_-]+$/.test(suggestionId)) {
      return res.status(400).json({ error: 'Invalid tenant or suggestion ID' });
    }

    const { suggestionData, errorStatus, error } = await loadAdminSuggestion(req, suggestionId);
    if (error) {
      return res.status(errorStatus).json({ error });
    }

    const suggestionType = normalizeSuggestionType(suggestionData.type);
    const newStatus = suggestionType === 'feature' ? 'wird geprüft' : 'offen';
    const legacyTag = mapStatusToLegacyTag(suggestionType, newStatus);

    if (usePostgres()) {
      await repos.suggestions.update(suggestionId, {
        approved: true, status: newStatus, tag: legacyTag, approvedAt: new Date(),
      });
    } else {
      await db.collection('suggestions').doc(suggestionId).update({
        approved: true,
        status: newStatus,
        tag: legacyTag,
        approvedAt: admin.firestore.FieldValue.serverTimestamp()
      });
    }

    await logActivity(suggestionId, 'approved', {
      oldValue: 'neu',
      newValue: newStatus,
      detail: `${suggestionType === 'bug' ? 'Bug' : suggestionType === 'ticket' ? 'Ticket' : 'Vorschlag'} freigegeben`,
      tenantId: getTenantId(suggestionData),
    });

    // Nur bei der tatsächlichen Freigabe benachrichtigen: suggestionData ist der
    // Pre-Update-Stand, `approved` also false, wenn dieser Aufruf freigibt. Ein
    // erneuter Approve (Refresh/Doppelklick) auf einen bereits freigegebenen
    // Eintrag löst so keine zweite Mail aus.
    if (!suggestionData.approved) {
      await notifyTenantSuggestionCreator(tenantSlug, suggestionId, suggestionData, 'approved');
    }

    res.json({ success: true, message: 'Eintrag erfolgreich freigegeben' });
  } catch (error) {
    console.error('Error approving tenant suggestion:', error);
    res.status(500).json({ error: 'Failed to approve suggestion' });
  }
});

// Tenant Admin: update suggestion status
app.put('/api/admin/tenants/:tenantSlug/suggestions/:suggestionId/status', requireTenantAccess(['owner', 'admin']), async (req, res) => {
  try {
    const tenantSlug = parseSlugParam(req.params.tenantSlug);
    const { suggestionId } = req.params;
    const { status } = req.body;
    if (!tenantSlug || !/^[a-zA-Z0-9_-]+$/.test(suggestionId)) {
      return res.status(400).json({ error: 'Invalid tenant or suggestion ID' });
    }

    const { suggestionData, errorStatus, error } = await loadAdminSuggestion(req, suggestionId);
    if (error) {
      return res.status(errorStatus).json({ error });
    }

    const suggestionType = normalizeSuggestionType(suggestionData.type);
    const validStatuses = getValidStatusesForType(suggestionType, req.adminTenant);
    const normalizedStatus = status ? status.toString().trim() : null;
    if (!normalizedStatus || !validStatuses.includes(normalizedStatus)) {
      return res.status(400).json({ error: `Ungültiger Status. Erlaubt: ${validStatuses.join(', ')}` });
    }

    const previousStatus = suggestionData.status || null;
    const updateData = {
      status: normalizedStatus,
      tag: mapStatusToLegacyTag(suggestionType, normalizedStatus),
      tagUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };

    if (normalizedStatus !== 'neu' && !suggestionData.approved) {
      updateData.approved = true;
      updateData.approvedAt = admin.firestore.FieldValue.serverTimestamp();
    }

    if (usePostgres()) {
      const pgUpdate = { ...updateData, tagUpdatedAt: new Date() };
      if (pgUpdate.approvedAt) pgUpdate.approvedAt = new Date();
      await repos.suggestions.update(suggestionId, pgUpdate);
    } else {
      await db.collection('suggestions').doc(suggestionId).update(updateData);
    }

    if (previousStatus !== normalizedStatus) {
      await logActivity(suggestionId, 'status_changed', {
        oldValue: previousStatus,
        newValue: normalizedStatus,
        detail: `Status geändert: ${previousStatus || 'keiner'} → ${normalizedStatus}`,
        tenantId: getTenantId(suggestionData),
      });

      // Zurückstellen ist intern: keine Mail an Einreichende.
      if (normalizedStatus !== DEFERRED_STATUS) {
        await notifyTenantSuggestionCreator(tenantSlug, suggestionId, suggestionData, 'tag_updated', `Neuer Status: ${normalizedStatus}`, normalizedStatus);
      }
    }

    res.json({
      success: true,
      message: 'Status erfolgreich aktualisiert',
      ...await publicPushField(req.adminTenant, suggestionId, previousStatus !== normalizedStatus, normalizedStatus),
    });
  } catch (error) {
    console.error('Error updating tenant suggestion status:', error);
    res.status(500).json({ error: 'Failed to update status' });
  }
});

// Tenant Admin: update suggestion priority
app.put('/api/admin/tenants/:tenantSlug/suggestions/:suggestionId/priority', requireTenantAccess(['owner', 'admin']), async (req, res) => {
  try {
    const tenantSlug = parseSlugParam(req.params.tenantSlug);
    const { suggestionId } = req.params;
    const { priority } = req.body;
    if (!tenantSlug || !/^[a-zA-Z0-9_-]+$/.test(suggestionId)) {
      return res.status(400).json({ error: 'Invalid tenant or suggestion ID' });
    }

    const { suggestionData, errorStatus, error } = await loadAdminSuggestion(req, suggestionId);
    if (error) {
      return res.status(errorStatus).json({ error });
    }

    const normalizedPriority = (priority || '').toString().trim().toLowerCase();
    if (!VALID_PRIORITIES.includes(normalizedPriority)) {
      return res.status(400).json({ error: `Ungültige Priorität. Erlaubt: ${VALID_PRIORITIES.join(', ')}` });
    }

    if (usePostgres()) {
      await repos.suggestions.update(suggestionId, { priority: normalizedPriority });
    } else {
      await db.collection('suggestions').doc(suggestionId).update({ priority: normalizedPriority });
    }

    await logActivity(suggestionId, 'priority_changed', {
      oldValue: suggestionData.priority || null,
      newValue: normalizedPriority,
      detail: `Priorität geändert: ${suggestionData.priority || 'keine'} → ${normalizedPriority}`,
      tenantId: getTenantId(suggestionData),
    });

    res.json({ success: true, message: 'Priorität erfolgreich aktualisiert' });
  } catch (error) {
    console.error('Error updating tenant suggestion priority:', error);
    res.status(500).json({ error: 'Failed to update priority' });
  }
});

// ---------------------------------------------------------------------------
// Tenant Admin: Releases (Roadmap & Changelog)
//
// Parallel to the legacy /api/admin/releases endpoints, but tenant-scoped via
// requireTenantAccess + getTenantId === tenant.id. The legacy endpoints stay
// untouched (they remain password-gated and locked to the legacy tenant).
// ---------------------------------------------------------------------------

function toReleaseDate(value) {
  // Postgres liefert echte JS-Dates; Firestore Timestamps (.toDate()) bzw. reine
  // {_seconds}-Objekte. Ohne den Date-Zweig würden Postgres-Werte auf epoch 0
  // fallen und die Sortierung gleicher Status kollabieren.
  if (value instanceof Date) return value;
  return value?.toDate?.()
    ?? (value?._seconds != null ? new Date(value._seconds * 1000) : new Date(0));
}

// Firestore caps a write batch at 500 ops; stay safely under it when unlinking.
const RELEASE_UNLINK_BATCH_LIMIT = 400;

const INVALID_RELEASE_DATE = Symbol('invalid-release-date');

function parseReleaseDate(value) {
  if (value === undefined || value === null || value === '') return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return INVALID_RELEASE_DATE;
  return admin.firestore.Timestamp.fromDate(date);
}

function sortAdminReleases(releases) {
  const statusOrder = { 'geplant': 0, 'in Arbeit': 1, 'veröffentlicht': 2 };
  releases.sort((a, b) => {
    const aOrder = statusOrder[a.status] ?? 9;
    const bOrder = statusOrder[b.status] ?? 9;
    if (aOrder !== bOrder) return aOrder - bOrder;
    return toReleaseDate(b.releaseDate) - toReleaseDate(a.releaseDate);
  });
  return releases;
}

async function countSuggestionsByReleaseId(releaseIds, tenantId) {
  const itemCountMap = {};
  if (releaseIds.length === 0) return itemCountMap;

  const chunks = [];
  for (let i = 0; i < releaseIds.length; i += 10) {
    chunks.push(releaseIds.slice(i, i + 10));
  }

  const snapshots = await Promise.all(
    chunks.map(chunk =>
      db.collection('suggestions')
        .where('releaseId', 'in', chunk)
        .get()
        .catch(() => ({ docs: [] }))
    )
  );

  snapshots.forEach(snapshot => {
    snapshot.docs.forEach(doc => {
      const data = doc.data() || {};
      if (getTenantId(data) !== tenantId) return;
      itemCountMap[data.releaseId] = (itemCountMap[data.releaseId] || 0) + 1;
    });
  });

  return itemCountMap;
}

async function loadReleasesForTenant(tenantId, { appId } = {}) {
  if (usePostgres()) {
    const [scoped, apps] = await Promise.all([
      repos.releases.listByTenant(tenantId),
      repos.apps.listByTenant(tenantId),
    ]);
    const appsMap = {};
    apps.forEach((a) => { appsMap[a.id] = a; });
    let scopedReleases = scoped;
    if (appId) scopedReleases = scopedReleases.filter((r) => r.appId === appId);
    const itemCountMap = await repos.suggestions.countByReleaseIds(scopedReleases.map((r) => r.id), tenantId);
    const releases = scopedReleases.map((r) => ({
      ...r,
      app: appsMap[r.appId] || { name: 'Unbekannte App' },
      itemCount: itemCountMap[r.id] || 0,
    }));
    return sortAdminReleases(releases);
  }

  // Scope the read to the tenant directly instead of pulling the whole
  // releases collection and filtering in memory. tenantId is a single-field
  // equality filter (auto-indexed), so no composite index is needed; the
  // optional appId narrows the already-small per-tenant set in memory.
  const [releasesSnapshot, appsSnapshot] = await Promise.all([
    db.collection('releases').where('tenantId', '==', tenantId).get(),
    db.collection('apps').where('tenantId', '==', tenantId).get(),
  ]);

  const appsMap = {};
  appsSnapshot.docs.forEach(doc => {
    appsMap[doc.id] = { id: doc.id, ...doc.data() };
  });

  let scopedReleases = releasesSnapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
  if (appId) {
    scopedReleases = scopedReleases.filter(release => release.appId === appId);
  }

  const itemCountMap = await countSuggestionsByReleaseId(
    scopedReleases.map(release => release.id),
    tenantId,
  );

  const releases = scopedReleases.map(release => ({
    ...release,
    app: appsMap[release.appId] || { name: 'Unbekannte App' },
    itemCount: itemCountMap[release.id] || 0,
  }));

  return sortAdminReleases(releases);
}

app.get('/api/admin/tenants/:tenantSlug/releases', requireTenantAccess(), async (req, res) => {
  try {
    const tenant = await resolveAdminTenantFromParam(req, res);
    if (!tenant) return;

    const requestedAppId = req.query.appId;
    const appId = requestedAppId && /^[a-zA-Z0-9_-]+$/.test(requestedAppId) ? requestedAppId : null;

    const releases = await loadReleasesForTenant(tenant.id, { appId });
    res.json(releases);
  } catch (error) {
    console.error('Error fetching tenant releases:', error);
    res.status(500).json({ error: 'Failed to fetch releases' });
  }
});

// ---------------------------------------------------------------------------
// Release-Schreibpfade — geteilt von der Tenant-Admin-Konsole und der v1-API.
// Beide Oberflächen müssen identisch validieren, denselben Tenant-Scope
// erzwingen und beide Backends (Firestore/Postgres) gleich behandeln.
// ---------------------------------------------------------------------------

// Lädt ein Release nur, wenn es zum übergebenen Tenant gehört. Ein fremdes
// Release ist damit nicht unterscheidbar von einem nicht existierenden (404).
async function findTenantRelease(tenant, releaseId) {
  if (usePostgres()) {
    const rel = await repos.releases.findById(releaseId);
    return rel && rel.tenantId === tenant.id ? rel : null;
  }
  const releaseDoc = await db.collection('releases').doc(releaseId).get();
  if (!releaseDoc.exists || getTenantId(releaseDoc.data() || {}) !== tenant.id) {
    return null;
  }
  return { id: releaseDoc.id, ...releaseDoc.data() };
}

async function createTenantRelease(tenant, body = {}) {
  const { appId, version, title, description, status, releaseDate } = body;

  if (!appId || !/^[a-zA-Z0-9_-]+$/.test(appId)) {
    return { status: 400, body: { error: 'Ungültige App-ID' } };
  }

  if (!await findTenantApp(tenant, appId)) {
    return { status: 404, body: { error: 'App nicht gefunden' } };
  }

  const validVersion = validateInput(version, 50);
  if (!validVersion) {
    return { status: 400, body: { error: 'Version ist erforderlich (max. 50 Zeichen)' } };
  }

  const parsedReleaseDate = parseReleaseDate(releaseDate);
  if (parsedReleaseDate === INVALID_RELEASE_DATE) {
    return { status: 400, body: { error: 'Ungültiges Release-Datum' } };
  }

  const validStatus = RELEASE_STATUSES.includes(status) ? status : 'geplant';
  const release = {
    tenantId: tenant.id,
    appId,
    version: validVersion,
    title: validateInput(title, 200) || '',
    description: validateInput(description, 5000) || '',
    status: validStatus,
    releaseDate: parsedReleaseDate,
    publishedAt: validStatus === 'veröffentlicht' ? admin.firestore.FieldValue.serverTimestamp() : null,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  };

  let newReleaseId;
  if (usePostgres()) {
    newReleaseId = crypto.randomUUID();
    await repos.releases.create({
      id: newReleaseId, tenantId: tenant.id, appId, version: validVersion,
      title: release.title, description: release.description,
      // parsedReleaseDate ist ein Firestore-Timestamp; für timestamptz zu Date.
      status: validStatus, releaseDate: parsedReleaseDate ? parsedReleaseDate.toDate() : null,
    });
    if (validStatus === 'veröffentlicht') {
      await repos.releases.update(newReleaseId, { publishedAt: new Date() });
    }
  } else {
    const docRef = await db.collection('releases').add(release);
    newReleaseId = docRef.id;
  }

  return {
    status: 201,
    body: {
      id: newReleaseId,
      ...release,
      // serverTimestamp() is a write-only sentinel — resolve the timestamps for
      // the response so the client never sees {"_methodName":"serverTimestamp"}.
      publishedAt: validStatus === 'veröffentlicht' ? new Date() : null,
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  };
}

async function updateTenantRelease(tenant, releaseId, body = {}) {
  if (!/^[a-zA-Z0-9_-]+$/.test(releaseId)) {
    return { status: 400, body: { error: 'Invalid release ID format' } };
  }

  const releaseData = await findTenantRelease(tenant, releaseId);
  if (!releaseData) {
    return { status: 404, body: { error: 'Release nicht gefunden' } };
  }

  const { version, title, description, status, releaseDate } = body;
  const updateData = { updatedAt: admin.firestore.FieldValue.serverTimestamp() };

  if (version !== undefined) {
    const validVersion = validateInput(version, 50);
    if (!validVersion) {
      return { status: 400, body: { error: 'Ungültige Version' } };
    }
    updateData.version = validVersion;
  }

  if (title !== undefined) {
    updateData.title = validateInput(title, 200) || '';
  }

  if (description !== undefined) {
    updateData.description = validateInput(description, 5000) || '';
  }

  if (status !== undefined) {
    if (!RELEASE_STATUSES.includes(status)) {
      return { status: 400, body: { error: `Ungültiger Status. Erlaubt: ${RELEASE_STATUSES.join(', ')}` } };
    }
    updateData.status = status;

    const previousStatus = releaseData.status;
    if (status === 'veröffentlicht' && previousStatus !== 'veröffentlicht') {
      updateData.publishedAt = admin.firestore.FieldValue.serverTimestamp();
    }
  }

  if (releaseDate !== undefined) {
    const parsedReleaseDate = parseReleaseDate(releaseDate);
    if (parsedReleaseDate === INVALID_RELEASE_DATE) {
      return { status: 400, body: { error: 'Ungültiges Release-Datum' } };
    }
    // null löscht das Datum bewusst — nicht als "nicht gesetzt" behandeln.
    updateData.releaseDate = parsedReleaseDate;
  }

  if (usePostgres()) {
    const pgUpdate = { ...updateData };
    delete pgUpdate.updatedAt;
    if (pgUpdate.publishedAt) pgUpdate.publishedAt = new Date();
    // parseReleaseDate liefert einen Firestore-Timestamp; für timestamptz in
    // eine JS-Date wandeln (null = Datum entfernen bleibt erhalten).
    if (pgUpdate.releaseDate) pgUpdate.releaseDate = pgUpdate.releaseDate.toDate();
    await repos.releases.update(releaseId, pgUpdate);
  } else {
    await db.collection('releases').doc(releaseId).update(updateData);
  }

  return {
    status: 200,
    body: { success: true, message: 'Release erfolgreich aktualisiert' },
    // Das aktualisierte Release gleich mitgeben: die v1-API braucht es als
    // Antwort und müsste es sonst direkt nach dem Schreiben erneut lesen. Die
    // serverTimestamp()-Sentinels sind write-only und werden hier aufgelöst.
    release: {
      ...releaseData,
      ...updateData,
      updatedAt: new Date(),
      ...(updateData.publishedAt ? { publishedAt: new Date() } : {}),
    },
  };
}

async function deleteTenantRelease(tenant, releaseId) {
  if (!/^[a-zA-Z0-9_-]+$/.test(releaseId)) {
    return { status: 400, body: { error: 'Invalid release ID format' } };
  }

  const release = await findTenantRelease(tenant, releaseId);
  if (!release) {
    return { status: 404, body: { error: 'Release nicht gefunden' } };
  }

  let unlinkedCount;
  if (usePostgres()) {
    const counts = await repos.suggestions.countByReleaseIds([releaseId], tenant.id);
    unlinkedCount = counts[releaseId] || 0;
    // ON DELETE SET NULL entkoppelt die verknüpften Suggestions automatisch.
    await repos.releases.remove(releaseId);
  } else {
    const linkedSuggestions = await db.collection('suggestions')
      .where('releaseId', '==', releaseId)
      .get();

    const scopedSuggestions = linkedSuggestions.docs
      .filter(doc => getTenantId(doc.data() || {}) === tenant.id);

    // A Firestore batch is capped at 500 writes, so unlink in chunks instead of
    // one batch — a release on a large tenant can have more linked entries than
    // that. The release itself is deleted last; the operation is idempotent, so
    // a retry after a partial failure simply finishes the remaining unlinks.
    for (let i = 0; i < scopedSuggestions.length; i += RELEASE_UNLINK_BATCH_LIMIT) {
      const batch = db.batch();
      scopedSuggestions.slice(i, i + RELEASE_UNLINK_BATCH_LIMIT).forEach(doc => {
        batch.update(doc.ref, { releaseId: null });
      });
      await batch.commit();
    }
    await db.collection('releases').doc(releaseId).delete();
    unlinkedCount = scopedSuggestions.length;
  }

  return {
    status: 200,
    body: {
      success: true,
      message: 'Release gelöscht',
      unlinkedSuggestions: unlinkedCount,
    },
  };
}

// Verknüpft einen bereits tenant-geprüften Eintrag mit einem Release (oder hebt
// die Zuordnung auf). `releaseId: null` = Zuordnung entfernen.
async function assignSuggestionRelease(tenant, suggestionData, releaseId, actor = 'admin') {
  const suggestionId = suggestionData.id;

  if (releaseId) {
    if (!/^[a-zA-Z0-9_-]+$/.test(releaseId)) {
      return { status: 400, body: { error: 'Invalid release ID format' } };
    }
    const release = await findTenantRelease(tenant, releaseId);
    if (!release) {
      return { status: 404, body: { error: 'Release nicht gefunden' } };
    }
    // Der Tenant allein reicht als Grenze nicht: ein Release gehoert zu genau
    // einem Board. Ohne diese Pruefung liesse sich ein Eintrag von Board A an
    // ein Release von Board B haengen — die oeffentliche Roadmap von B wuerde
    // ihn dann auflisten, weil sie ihre Eintraege ueber die Release-IDs sammelt
    // und dabei kein app_id prueft.
    if (release.appId !== suggestionData.appId) {
      return {
        status: 400,
        body: { error: 'Release gehört zu einem anderen Board als der Eintrag' },
      };
    }
  }

  const previousReleaseId = suggestionData.releaseId || null;
  if (usePostgres()) {
    await repos.suggestions.update(suggestionId, { releaseId: releaseId || null });
  } else {
    await db.collection('suggestions').doc(suggestionId).update({ releaseId: releaseId || null });
  }

  await logActivity(suggestionId, 'release_changed', {
    oldValue: previousReleaseId,
    newValue: releaseId || null,
    detail: releaseId ? 'Einem Release zugeordnet' : 'Release-Zuordnung entfernt',
    actor,
    tenantId: tenant.id,
  });

  return {
    status: 200,
    body: { success: true, message: releaseId ? 'Release zugeordnet' : 'Release-Zuordnung entfernt' },
  };
}

app.post('/api/admin/tenants/:tenantSlug/releases', requireTenantAccess(['owner', 'admin']), rateLimit(60000, 20), async (req, res) => {
  try {
    const tenant = await resolveAdminTenantFromParam(req, res);
    if (!tenant) return;

    const { status, body } = await createTenantRelease(tenant, req.body || {});
    res.status(status).json(body);
  } catch (error) {
    console.error('Error creating tenant release:', error);
    res.status(500).json({ error: 'Failed to create release' });
  }
});

app.put('/api/admin/tenants/:tenantSlug/releases/:releaseId', requireTenantAccess(['owner', 'admin']), async (req, res) => {
  try {
    const tenant = await resolveAdminTenantFromParam(req, res);
    if (!tenant) return;

    const { status, body } = await updateTenantRelease(tenant, req.params.releaseId, req.body || {});
    res.status(status).json(body);
  } catch (error) {
    console.error('Error updating tenant release:', error);
    res.status(500).json({ error: 'Failed to update release' });
  }
});

app.delete('/api/admin/tenants/:tenantSlug/releases/:releaseId', requireTenantAccess(['owner', 'admin']), async (req, res) => {
  try {
    const tenant = await resolveAdminTenantFromParam(req, res);
    if (!tenant) return;

    const { status, body } = await deleteTenantRelease(tenant, req.params.releaseId);
    res.status(status).json(body);
  } catch (error) {
    console.error('Error deleting tenant release:', error);
    res.status(500).json({ error: 'Failed to delete release' });
  }
});

app.put('/api/admin/tenants/:tenantSlug/suggestions/:suggestionId/release', requireTenantAccess(['owner', 'admin']), async (req, res) => {
  try {
    const tenant = await resolveAdminTenantFromParam(req, res);
    if (!tenant) return;

    const tenantSlug = parseSlugParam(req.params.tenantSlug);
    const { suggestionId } = req.params;
    if (!tenantSlug || !/^[a-zA-Z0-9_-]+$/.test(suggestionId)) {
      return res.status(400).json({ error: 'Invalid tenant or suggestion ID' });
    }

    const { suggestionData, errorStatus, error } = await loadAdminSuggestion(req, suggestionId);
    if (error) {
      return res.status(errorStatus).json({ error });
    }

    const { status, body } = await assignSuggestionRelease(
      tenant,
      { ...suggestionData, id: suggestionId },
      (req.body || {}).releaseId,
    );
    res.status(status).json(body);
  } catch (error) {
    console.error('Error assigning tenant release:', error);
    res.status(500).json({ error: 'Failed to assign release' });
  }
});

// Tenant Admin: get comments
app.get('/api/admin/tenants/:tenantSlug/suggestions/:suggestionId/comments', requireTenantAccess(), async (req, res) => {
  try {
    const tenantSlug = parseSlugParam(req.params.tenantSlug);
    const { suggestionId } = req.params;
    if (!tenantSlug || !/^[a-zA-Z0-9_-]+$/.test(suggestionId)) {
      return res.status(400).json({ error: 'Invalid tenant or suggestion ID' });
    }

    const { tenant, errorStatus, error } = await loadAdminSuggestion(req, suggestionId);
    if (error) {
      return res.status(errorStatus).json({ error });
    }

    let comments;
    if (usePostgres()) {
      const rows = await repos.comments.listForSuggestion(suggestionId);
      comments = rows
        .filter((c) => c.tenantId === tenant.id)
        .map(asCommentDoc)
        .map(buildAdminCommentResponse);
      await attachScreenshotUrls(comments, 'comment', tenant, 'admin');
    } else {
      const commentsSnapshot = await db.collection('comments')
        .where('suggestionId', '==', suggestionId)
        .get();
      comments = commentsSnapshot.docs
        .filter(doc => getTenantId(doc.data() || {}) === tenant.id)
        .map(buildAdminCommentResponse);
    }

    comments.sort((a, b) => {
      const statusOrder = { pending: 0, approved: 1, rejected: 2 };
      const statusDelta = (statusOrder[a.approvalStatus] ?? 99) - (statusOrder[b.approvalStatus] ?? 99);
      if (statusDelta !== 0) return statusDelta;
      return toDateOrEpoch(b.createdAt) - toDateOrEpoch(a.createdAt);
    });

    res.json(comments);
  } catch (error) {
    console.error('Error fetching tenant admin comments:', error);
    res.status(500).json({ error: 'Failed to fetch comments' });
  }
});

// Tenant Admin: add approved admin comment
app.post('/api/admin/tenants/:tenantSlug/suggestions/:suggestionId/comments', requireTenantAccess(['owner', 'admin']), async (req, res) => {
  try {
    const tenantSlug = parseSlugParam(req.params.tenantSlug);
    const { suggestionId } = req.params;
    const { text, screenshots } = req.body;
    if (!tenantSlug || !/^[a-zA-Z0-9_-]+$/.test(suggestionId)) {
      return res.status(400).json({ error: 'Invalid tenant or suggestion ID' });
    }

    const validText = validateInput(text, 2000);
    if (!validText) {
      return res.status(400).json({ error: 'Invalid comment text' });
    }

    const screenshotValidation = validateCommentScreenshots(screenshots);
    if (screenshotValidation.error) {
      return res.status(400).json({ error: screenshotValidation.error });
    }

    const { tenant, suggestionData, errorStatus, error } = await loadAdminSuggestion(req, suggestionId);
    if (error) {
      return res.status(errorStatus).json({ error });
    }

    const comment = {
      tenantId: tenant.id,
      suggestionId,
      text: validText,
      screenshots: screenshotValidation.screenshots,
      authorType: 'admin',
      approvalStatus: 'approved',
      approvedAt: admin.firestore.FieldValue.serverTimestamp(),
      approvedBy: 'admin',
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    };

    const commentId = await createCommentRecord(tenant.id, comment, {
      suggestionId,
      text: validText,
      authorType: 'admin',
      approvalStatus: 'approved',
      approvedBy: 'admin',
    });

    await logActivity(suggestionId, 'commented', {
      detail: `Kommentar hinzugefügt: "${validText.slice(0, 80)}${validText.length > 80 ? '...' : ''}"`,
      tenantId: tenant.id,
    });

    await notifyTenantSuggestionCreator(tenantSlug, suggestionId, suggestionData, 'commented', validText);

    res.status(201).json(await buildCreatedCommentResponse(commentId, comment, tenant, 'admin', {
      approvedAt: new Date(),
      message: 'Kommentar erfolgreich hinzugefügt',
    }));
  } catch (error) {
    console.error('Error adding tenant admin comment:', error);
    res.status(500).json({ error: 'Failed to add comment' });
  }
});

async function updateTenantCommentModeration(req, res, approvalStatus) {
  const tenantSlug = parseSlugParam(req.params.tenantSlug);
  const { suggestionId, commentId } = req.params;
  if (!tenantSlug || !/^[a-zA-Z0-9_-]+$/.test(suggestionId) || !/^[a-zA-Z0-9_-]+$/.test(commentId)) {
    return res.status(400).json({ error: 'Invalid ID format' });
  }

  const { tenant, errorStatus, error } = await loadAdminSuggestion(req, suggestionId);
  if (error) {
    return res.status(errorStatus).json({ error });
  }

  let comment;
  if (usePostgres()) {
    comment = await repos.comments.findById(commentId);
    if (!comment || comment.suggestionId !== suggestionId || comment.tenantId !== tenant.id) {
      return res.status(404).json({ error: 'Comment not found' });
    }
    if (comment.authorType !== 'user') {
      return res.status(400).json({ error: 'Only user comments require moderation' });
    }
    if (approvalStatus === 'approved') {
      await repos.comments.approve(commentId, 'admin');
    } else {
      await repos.comments.reject(commentId, 'admin');
    }
  } else {
    const commentRef = db.collection('comments').doc(commentId);
    const commentDoc = await commentRef.get();
    if (!commentDoc.exists) {
      return res.status(404).json({ error: 'Comment not found' });
    }

    comment = normalizeCommentData(commentDoc.data());
    if (comment.suggestionId !== suggestionId || getTenantId(comment) !== tenant.id) {
      return res.status(404).json({ error: 'Comment not found' });
    }

    if (comment.authorType !== 'user') {
      return res.status(400).json({ error: 'Only user comments require moderation' });
    }

    const updateData = approvalStatus === 'approved'
      ? {
          approvalStatus: 'approved',
          approvedAt: admin.firestore.FieldValue.serverTimestamp(),
          approvedBy: 'admin',
          rejectedAt: null,
          rejectedBy: null,
        }
      : {
          approvalStatus: 'rejected',
          rejectedAt: admin.firestore.FieldValue.serverTimestamp(),
          rejectedBy: 'admin',
        };

    await commentRef.update(updateData);
  }

  await logActivity(suggestionId, approvalStatus === 'approved' ? 'comment_approved' : 'comment_rejected', {
    detail: `Benutzer-Kommentar ${approvalStatus === 'approved' ? 'freigegeben' : 'abgelehnt'}: "${comment.text.slice(0, 80)}${comment.text.length > 80 ? '...' : ''}"`,
    tenantId: tenant.id,
  });

  res.json({ success: true, message: approvalStatus === 'approved' ? 'Kommentar freigegeben' : 'Kommentar abgelehnt' });
}

app.put('/api/admin/tenants/:tenantSlug/suggestions/:suggestionId/comments/:commentId/approve', requireTenantAccess(['owner', 'admin']), async (req, res) => {
  try {
    await updateTenantCommentModeration(req, res, 'approved');
  } catch (error) {
    console.error('Error approving tenant comment:', error);
    res.status(500).json({ error: 'Failed to approve comment' });
  }
});

app.put('/api/admin/tenants/:tenantSlug/suggestions/:suggestionId/comments/:commentId/reject', requireTenantAccess(['owner', 'admin']), async (req, res) => {
  try {
    await updateTenantCommentModeration(req, res, 'rejected');
  } catch (error) {
    console.error('Error rejecting tenant comment:', error);
    res.status(500).json({ error: 'Failed to reject comment' });
  }
});

// Admin: Create new app
app.post('/api/admin/apps', requireAdminAuth, rateLimit(60000, 10), async (req, res) => {
  try {
    const { name, description } = req.body;

    // Validate inputs
    const validName = validateInput(name, 100);
    const validDescription = validateInput(description, 300);

    if (!validName || !validDescription) {
      return res.status(400).json({ error: 'Invalid name or description' });
    }

    const ticketPrefix = (req.body.ticketPrefix || '').replace(/[^a-zA-Z]/g, '').toUpperCase().slice(0, 5);

    const app = {
      tenantId: LEGACY_TENANT_ID,
      name: validName,
      description: validDescription,
      slug: buildAppSlug(validName),
      ticketPrefix: ticketPrefix || validName.replace(/[^a-zA-Z]/g, '').slice(0, 3).toUpperCase() || 'APP',
      labels: [],
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    };

    const docRef = await db.collection('apps').add(app);

    // Initialize counter for ticket numbers
    await db.collection('counters').doc(docRef.id).set({
      tenantId: LEGACY_TENANT_ID,
      prefix: app.ticketPrefix,
      nextNumber: 1,
    });

    res.status(201).json({
      id: docRef.id,
      ...app,
      createdAt: new Date()
    });
  } catch (error) {
    console.error('Error creating app:', error);
    res.status(500).json({ error: 'Failed to create app' });
  }
});

// Admin: Update app
app.put('/api/admin/apps/:appId', requireAdminAuth, async (req, res) => {
  try {
    const { appId } = req.params;
    const { name, description } = req.body;
    const existingAppDoc = await db.collection('apps').doc(appId).get();

    if (!existingAppDoc.exists || !isLegacyTenantData(existingAppDoc.data() || {})) {
      return res.status(404).json({ error: 'App not found' });
    }

    if (!name || !description) {
      return res.status(400).json({ error: 'Name and description are required' });
    }

    const updateData = {
      name: name.trim(),
      description: description.trim(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    };

    if (existingAppDoc.exists && !existingAppDoc.data()?.slug) {
      updateData.slug = buildAppSlug(name);
    }

    if (existingAppDoc.exists && !existingAppDoc.data()?.tenantId) {
      updateData.tenantId = LEGACY_TENANT_ID;
    }

    // Update ticketPrefix if provided
    const ticketPrefix = (req.body.ticketPrefix || '').replace(/[^a-zA-Z]/g, '').toUpperCase().slice(0, 5);
    if (ticketPrefix) {
      updateData.ticketPrefix = ticketPrefix;
      // Sync counter prefix
      await db.collection('counters').doc(appId).set({
        tenantId: getTenantId(existingAppDoc.data() || {}),
        prefix: ticketPrefix,
      }, { merge: true });
    }

    await db.collection('apps').doc(appId).update(updateData);

    res.json({
      id: appId,
      ...updateData,
      updatedAt: new Date()
    });
  } catch (error) {
    console.error('Error updating app:', error);
    res.status(500).json({ error: 'Failed to update app' });
  }
});

// Admin: Delete app (and all its suggestions and votes)
app.delete('/api/admin/apps/:appId', requireAdminAuth, async (req, res) => {
  try {
    const { appId } = req.params;
    const appDoc = await db.collection('apps').doc(appId).get();

    if (!appDoc.exists || !isLegacyTenantData(appDoc.data() || {})) {
      return res.status(404).json({ error: 'App not found' });
    }

    // Delete all suggestions for this app
    const suggestionsSnapshot = await db.collection('suggestions')
      .where('appId', '==', appId)
      .get();

    const batch = db.batch();

    // Delete app
    batch.delete(db.collection('apps').doc(appId));

    // Delete suggestions and their votes
    for (const suggestionDoc of suggestionsSnapshot.docs) {
      const suggestionId = suggestionDoc.id;

      // Delete votes for this suggestion
      const votesSnapshot = await db.collection('votes')
        .where('suggestionId', '==', suggestionId)
        .get();

      votesSnapshot.docs.forEach(voteDoc => {
        batch.delete(voteDoc.ref);
      });

      // Delete suggestion
      batch.delete(suggestionDoc.ref);
    }

    await batch.commit();

    res.json({ success: true, message: 'App and all related data deleted successfully' });
  } catch (error) {
    console.error('Error deleting app:', error);
    res.status(500).json({ error: 'Failed to delete app' });
  }
});

// Admin: Get statistics
app.get('/api/admin/stats', requireAdminAuth, async (req, res) => {
  try {
    const [appsSnapshot, suggestionsSnapshot, votesSnapshot] = await Promise.all([
      db.collection('apps').get(),
      db.collection('suggestions').get(),
      db.collection('votes').get()
    ]);

    const legacySuggestions = suggestionsSnapshot.docs.filter(doc => isLegacyTenantData(doc.data() || {}));
    const legacyVotes = votesSnapshot.docs.filter(doc => isLegacyTenantData(doc.data() || {}));
    const legacyApps = appsSnapshot.docs.filter(doc => isLegacyTenantData(doc.data() || {}));

    const stats = {
      totalApps: legacyApps.length,
      totalSuggestions: legacySuggestions.length,
      totalVotes: legacyVotes.length,
      totalBugs: legacySuggestions.filter(doc => normalizeSuggestionType(doc.data().type) === 'bug').length,
      totalTickets: legacySuggestions.filter(doc => normalizeSuggestionType(doc.data().type) === 'ticket').length,
      totalFeatures: legacySuggestions.filter(doc => normalizeSuggestionType(doc.data().type) === 'feature').length,
    };

    res.json(stats);
  } catch (error) {
    console.error('Error fetching stats:', error);
    res.status(500).json({ error: 'Failed to fetch statistics' });
  }
});

// Admin: Get all suggestions with app info
app.get('/api/admin/suggestions', requireAdminAuth, async (req, res) => {
  try {
    // Load suggestions and apps in parallel
    const [suggestionsSnapshot, appsSnapshot] = await Promise.all([
      db.collection('suggestions').get(),
      db.collection('apps').get()
    ]);

    // Create app lookup map
    const appsMap = {};
    appsSnapshot.docs.forEach(doc => {
      appsMap[doc.id] = { id: doc.id, ...doc.data() };
    });

    const suggestionIds = suggestionsSnapshot.docs.map(doc => doc.id);

    // Load comments only for existing suggestions in batches
    let commentStatsMap = {};
    if (suggestionIds.length > 0) {
      const commentDocs = await queryCollectionInChunks(db, {
        collectionName: 'comments',
        fieldName: 'suggestionId',
        values: suggestionIds,
      });

      // Aggregate comment counts
      commentDocs.forEach(doc => {
        const suggestionId = doc.data().suggestionId;
        if (!commentStatsMap[suggestionId]) {
          commentStatsMap[suggestionId] = {
            totalCount: 0,
            pendingCount: 0,
            publicCount: 0,
          };
        }

        const stats = buildCommentStats([doc]);
        commentStatsMap[suggestionId].totalCount += stats.totalCount;
        commentStatsMap[suggestionId].pendingCount += stats.pendingCount;
        commentStatsMap[suggestionId].publicCount += stats.publicCount;
      });
    }

    const suggestions = suggestionsSnapshot.docs
      .map(doc => ({ id: doc.id, ...doc.data() }))
      .filter(data => isLegacyTenantData(data))
      .map(data => {
        const type = normalizeSuggestionType(data.type);
        return {
          id: data.id,
          ...data,
          type,
          status: data.status || mapLegacyTagToStatus(type, data.tag, data.approved),
          priority: data.priority || 'mittel',
          labels: data.labels || [],
          ticketNumber: data.ticketNumber || null,
          app: appsMap[data.appId] || { name: 'Unknown App' },
          commentCount: commentStatsMap[data.id]?.totalCount || 0,
          pendingCommentCount: commentStatsMap[data.id]?.pendingCount || 0
        };
      });

    // Sort: open approvals first, then resolved last, then votes desc, then newest first
    suggestions.sort(compareAdminSuggestions);

    res.json(suggestions);
  } catch (error) {
    console.error('Error fetching suggestions:', error);
    res.status(500).json({ error: 'Failed to fetch suggestions' });
  }
});

// Admin: Approve suggestion
app.post('/api/admin/suggestions/:suggestionId/approve', requireAdminAuth, async (req, res) => {
  try {
    const { suggestionId } = req.params;

    // Validate suggestionId format
    if (!/^[a-zA-Z0-9_-]+$/.test(suggestionId)) {
      return res.status(400).json({ error: 'Invalid suggestion ID format' });
    }

    // Check if suggestion exists
    const suggestionDoc = await db.collection('suggestions').doc(suggestionId).get();
    if (!suggestionDoc.exists || !isLegacyTenantData(suggestionDoc.data() || {})) {
      return res.status(404).json({ error: 'Suggestion not found' });
    }

    const suggestionData = suggestionDoc.data() || {};

    // Determine initial status after approval
    const suggestionType = normalizeSuggestionType(suggestionData.type);
    const newStatus = suggestionType === 'feature' ? 'wird geprüft' : 'offen';
    const legacyTag = mapStatusToLegacyTag(suggestionType, newStatus);

    // Update suggestion to approved
    await db.collection('suggestions').doc(suggestionId).update({
      approved: true,
      status: newStatus,
      tag: legacyTag,
      approvedAt: admin.firestore.FieldValue.serverTimestamp()
    });

    await logActivity(suggestionId, 'approved', {
      oldValue: 'neu',
      newValue: newStatus,
      detail: `${suggestionType === 'bug' ? 'Bug' : suggestionType === 'ticket' ? 'Ticket' : 'Vorschlag'} freigegeben`,
      tenantId: getTenantId(suggestionData),
    });

    // Send notification to suggestion creator
    try {
      await notifySuggestionCreator(suggestionId, 'approved');
    } catch (notificationError) {
      console.error('Error sending approval notification:', notificationError);
    }

    res.json({
      success: true,
      message: 'Vorschlag erfolgreich freigegeben'
    });
  } catch (error) {
    console.error('Error approving suggestion:', error);
    res.status(500).json({ error: 'Failed to approve suggestion' });
  }
});

// Admin: Update suggestion tag
app.put('/api/admin/suggestions/:suggestionId/tag', requireAdminAuth, async (req, res) => {
  try {
    const { suggestionId } = req.params;
    const { tag } = req.body;

    // Validate suggestionId format
    if (!/^[a-zA-Z0-9_-]+$/.test(suggestionId)) {
      return res.status(400).json({ error: 'Invalid suggestion ID format' });
    }

    // Check if suggestion exists
    const suggestionDoc = await db.collection('suggestions').doc(suggestionId).get();
    if (!suggestionDoc.exists || !isLegacyTenantData(suggestionDoc.data() || {})) {
      return res.status(404).json({ error: 'Suggestion not found' });
    }

    const suggestionData = suggestionDoc.data() || {};
    const previousTag = suggestionData.tag || null;
    const previousStatus = suggestionData.status || null;
    const suggestionType = normalizeSuggestionType(suggestionData.type);
    const validTags = suggestionType === 'bug' ? BUG_TAGS : FEATURE_TAGS;
    const normalizedTag = tag ? tag.toString().trim() : null;

    if (normalizedTag !== null && !validTags.includes(normalizedTag)) {
      return res.status(400).json({ error: 'Invalid tag value' });
    }

    // Sync tag to status
    const newStatus = normalizedTag
      ? mapLegacyTagToStatus(suggestionType, normalizedTag, true)
      : (suggestionData.approved ? (suggestionType === 'feature' ? 'wird geprüft' : 'offen') : 'neu');

    // Update suggestion tag + status
    await db.collection('suggestions').doc(suggestionId).update({
      tag: normalizedTag,
      status: newStatus,
      tagUpdatedAt: admin.firestore.FieldValue.serverTimestamp()
    });

    if (previousStatus !== newStatus) {
      await logActivity(suggestionId, 'status_changed', {
        oldValue: previousStatus,
        newValue: newStatus,
        detail: `Status geändert: ${previousStatus || 'keiner'} → ${newStatus}`,
        tenantId: getTenantId(suggestionData),
      });
    }

    if (previousTag !== normalizedTag) {
      try {
        const statusDescription = normalizedTag
          ? `Neuer Status: ${normalizedTag}`
          : 'Status wurde entfernt';
        await notifySuggestionCreator(suggestionId, 'tag_updated', statusDescription);
      } catch (notificationError) {
        console.error('Error sending tag update notification:', notificationError);
      }
    }

    res.json({
      success: true,
      message: 'Tag erfolgreich aktualisiert'
    });
  } catch (error) {
    console.error('Error updating tag:', error);
    res.status(500).json({ error: 'Failed to update tag' });
  }
});

// Admin: Delete suggestion (and all its votes)
app.delete('/api/admin/suggestions/:suggestionId', requireAdminAuth, async (req, res) => {
  try {
    const { suggestionId } = req.params;

    // Validate suggestionId format
    if (!/^[a-zA-Z0-9_-]+$/.test(suggestionId)) {
      return res.status(400).json({ error: 'Invalid suggestion ID format' });
    }

    // Check if suggestion exists
    const suggestionDoc = await db.collection('suggestions').doc(suggestionId).get();
    if (!suggestionDoc.exists || !isLegacyTenantData(suggestionDoc.data() || {})) {
      return res.status(404).json({ error: 'Suggestion not found' });
    }

    // Send rejection notification before deletion
    try {
      await notifySuggestionCreator(suggestionId, 'rejected', 'Ihr Vorschlag wurde entfernt.');
    } catch (notificationError) {
      console.error('Error sending rejection notification:', notificationError);
      // Continue even if notification fails
    }

    // Delete votes, comments, and activity for this suggestion
    const [votesSnapshot, commentsSnapshot, activitySnapshot] = await Promise.all([
      db.collection('votes').where('suggestionId', '==', suggestionId).get(),
      db.collection('comments').where('suggestionId', '==', suggestionId).get(),
      db.collection('activity').where('ticketId', '==', suggestionId).get(),
    ]);

    const batch = db.batch();

    votesSnapshot.docs.forEach(doc => batch.delete(doc.ref));
    commentsSnapshot.docs.forEach(doc => batch.delete(doc.ref));
    activitySnapshot.docs.forEach(doc => batch.delete(doc.ref));
    batch.delete(db.collection('suggestions').doc(suggestionId));

    await batch.commit();

    res.json({
      success: true,
      message: 'Eintrag und alle zugehörigen Daten gelöscht',
      deletedVotes: votesSnapshot.size
    });
  } catch (error) {
    console.error('Error deleting suggestion:', error);
    res.status(500).json({ error: 'Failed to delete suggestion' });
  }
});

// Admin: Add comment to suggestion with optional screenshots
app.post('/api/admin/suggestions/:suggestionId/comments', requireAdminAuth, async (req, res) => {
  try {
    const { suggestionId } = req.params;
    const { text, screenshots } = req.body;

    // Validate suggestionId format
    if (!/^[a-zA-Z0-9_-]+$/.test(suggestionId)) {
      return res.status(400).json({ error: 'Invalid suggestion ID format' });
    }

    // Validate comment text
    const validText = validateInput(text, 2000);
    if (!validText) {
      return res.status(400).json({ error: 'Invalid comment text' });
    }

    const screenshotValidation = validateCommentScreenshots(screenshots);
    if (screenshotValidation.error) {
      return res.status(400).json({ error: screenshotValidation.error });
    }

    // Check if suggestion exists
    const suggestionDoc = await db.collection('suggestions').doc(suggestionId).get();
    if (!suggestionDoc.exists || !isLegacyTenantData(suggestionDoc.data() || {})) {
      return res.status(404).json({ error: 'Suggestion not found' });
    }

    // Create comment
    const comment = {
      tenantId: getTenantId(suggestionDoc.data() || {}),
      suggestionId,
      text: validText,
      screenshots: screenshotValidation.screenshots,
      authorType: 'admin',
      approvalStatus: 'approved',
      approvedAt: admin.firestore.FieldValue.serverTimestamp(),
      approvedBy: 'admin',
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    };

    const commentRef = await db.collection('comments').add(comment);

    await logActivity(suggestionId, 'commented', {
      detail: `Kommentar hinzugefügt: "${validText.slice(0, 80)}${validText.length > 80 ? '...' : ''}"`,
      tenantId: getTenantId(suggestionDoc.data() || {}),
    });

    // Send notification about new comment
    try {
      await notifySuggestionCreator(suggestionId, 'commented', validText);
    } catch (notificationError) {
      console.error('Error sending comment notification:', notificationError);
    }

    res.status(201).json({
      id: commentRef.id,
      ...normalizeCommentData(comment),
      createdAt: new Date(),
      message: 'Kommentar erfolgreich hinzugefügt'
    });
  } catch (error) {
    console.error('Error adding comment:', error);
    res.status(500).json({ error: 'Failed to add comment' });
  }
});

// Public: Submit comment for an approved entry (requires admin approval before it becomes visible)
app.post('/api/suggestions/:suggestionId/comments', rateLimit(60000, 3), async (req, res) => {
  try {
    const { suggestionId } = req.params;
    const { text, screenshots } = req.body;
    const userFingerprint = generateUserFingerprint(req);

    if (!/^[a-zA-Z0-9_-]+$/.test(suggestionId)) {
      return res.status(400).json({ error: 'Invalid suggestion ID format' });
    }

    const validText = validateInput(text, 2000);
    if (!validText) {
      return res.status(400).json({ error: 'Invalid comment text' });
    }

    const screenshotValidation = validateCommentScreenshots(screenshots);
    if (screenshotValidation.error) {
      return res.status(400).json({ error: screenshotValidation.error });
    }

    const suggestionDoc = await db.collection('suggestions').doc(suggestionId).get();
    if (!suggestionDoc.exists || !isLegacyTenantData(suggestionDoc.data() || {})) {
      return res.status(404).json({ error: 'Suggestion not found' });
    }

    const suggestion = suggestionDoc.data();
    if (!isLegacyTenantData(suggestion)) {
      return res.status(404).json({ error: 'Suggestion not found' });
    }
    if (!suggestion.approved) {
      return res.status(404).json({ error: 'Suggestion not found' });
    }

    const comment = {
      tenantId: getTenantId(suggestion),
      suggestionId,
      text: validText,
      screenshots: screenshotValidation.screenshots,
      authorType: 'user',
      authorFingerprint: userFingerprint,
      approvalStatus: 'pending',
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    };

    const commentRef = await db.collection('comments').add(comment);

    await logActivity(suggestionId, 'comment_submitted', {
      detail: `Benutzer-Kommentar eingereicht: "${validText.slice(0, 80)}${validText.length > 80 ? '...' : ''}"`,
      actor: `user:${userFingerprint}`,
      tenantId: getTenantId(suggestion),
    });

    try {
      const appDoc = await db.collection('apps').doc(suggestion.appId).get();
      const appName = appDoc.exists ? appDoc.data().name : 'Unbekannte App';
      const recipients = await resolveNotificationRecipients(getTenantId(suggestion));
      await sendAdminCommentNotificationEmail(suggestionId, suggestion.title, validText, appName, recipients);
    } catch (notificationError) {
      console.error('Error sending admin comment notification:', notificationError);
    }

    res.status(201).json({
      id: commentRef.id,
      message: 'Kommentar erfolgreich eingereicht und zur Freigabe vorgemerkt'
    });
  } catch (error) {
    console.error('Error submitting public comment:', error);
    res.status(500).json({ error: 'Failed to submit comment' });
  }
});

// Admin: Get comments for a suggestion
app.get('/api/admin/suggestions/:suggestionId/comments', requireAdminAuth, async (req, res) => {
  try {
    const { suggestionId } = req.params;

    // Validate suggestionId format
    if (!/^[a-zA-Z0-9_-]+$/.test(suggestionId)) {
      return res.status(400).json({ error: 'Invalid suggestion ID format' });
    }

    const suggestionDoc = await db.collection('suggestions').doc(suggestionId).get();
    if (!suggestionDoc.exists || !isLegacyTenantData(suggestionDoc.data() || {})) {
      return res.status(404).json({ error: 'Suggestion not found' });
    }

    const commentsSnapshot = await db.collection('comments')
      .where('suggestionId', '==', suggestionId)
      .get();

    const comments = commentsSnapshot.docs
      .filter(doc => isLegacyTenantData(doc.data() || {}))
      .map(buildAdminCommentResponse);

    // Pending first, then newest first within each group.
    comments.sort((a, b) => {
      const statusOrder = { pending: 0, approved: 1, rejected: 2 };
      const statusDelta = (statusOrder[a.approvalStatus] ?? 99) - (statusOrder[b.approvalStatus] ?? 99);
      if (statusDelta !== 0) {
        return statusDelta;
      }

      const aTime = a.createdAt?.toDate?.() ?? (a.createdAt?._seconds != null ? new Date(a.createdAt._seconds * 1000) : new Date(0));
      const bTime = b.createdAt?.toDate?.() ?? (b.createdAt?._seconds != null ? new Date(b.createdAt._seconds * 1000) : new Date(0));
      return bTime - aTime;
    });

    res.json(comments);
  } catch (error) {
    console.error('Error fetching comments:', error);
    res.status(500).json({ error: 'Failed to fetch comments' });
  }
});

// Public: Get comments for a suggestion (read-only)
app.get('/api/suggestions/:suggestionId/comments', async (req, res) => {
  try {
    const { suggestionId } = req.params;

    // Validate suggestionId format
    if (!/^[a-zA-Z0-9_-]+$/.test(suggestionId)) {
      return res.status(400).json({ error: 'Invalid suggestion ID format' });
    }

    // Check if suggestion exists and is approved
    const suggestionDoc = await db.collection('suggestions').doc(suggestionId).get();
    if (!suggestionDoc.exists || !suggestionDoc.data().approved || !isLegacyTenantData(suggestionDoc.data() || {})) {
      return res.status(404).json({ error: 'Suggestion not found' });
    }

    const commentsSnapshot = await db.collection('comments')
      .where('suggestionId', '==', suggestionId)
      .get();

    const comments = commentsSnapshot.docs
      .map(buildPublicCommentResponse)
      .filter(Boolean);

    // Sort by createdAt descending (newest first)
    comments.sort((a, b) => {
      const aTime = a.createdAt?.toDate?.() ?? (a.createdAt?._seconds != null ? new Date(a.createdAt._seconds * 1000) : new Date(0));
      const bTime = b.createdAt?.toDate?.() ?? (b.createdAt?._seconds != null ? new Date(b.createdAt._seconds * 1000) : new Date(0));
      return bTime - aTime;
    });

    res.json(comments);
  } catch (error) {
    console.error('Error fetching comments:', error);
    res.status(500).json({ error: 'Failed to fetch comments' });
  }
});

// Admin: Approve a user comment
app.put('/api/admin/suggestions/:suggestionId/comments/:commentId/approve', requireAdminAuth, async (req, res) => {
  try {
    const { suggestionId, commentId } = req.params;

    if (!/^[a-zA-Z0-9_-]+$/.test(suggestionId) || !/^[a-zA-Z0-9_-]+$/.test(commentId)) {
      return res.status(400).json({ error: 'Invalid ID format' });
    }

    const commentRef = db.collection('comments').doc(commentId);
    const commentDoc = await commentRef.get();
    if (!commentDoc.exists) {
      return res.status(404).json({ error: 'Comment not found' });
    }

    const comment = normalizeCommentData(commentDoc.data());
    if (comment.suggestionId !== suggestionId) {
      return res.status(400).json({ error: 'Comment does not belong to this suggestion' });
    }
    if (!isLegacyTenantData(comment)) {
      return res.status(404).json({ error: 'Comment not found' });
    }

    if (comment.authorType !== 'user') {
      return res.status(400).json({ error: 'Only user comments require moderation' });
    }

    await commentRef.update({
      approvalStatus: 'approved',
      approvedAt: admin.firestore.FieldValue.serverTimestamp(),
      approvedBy: 'admin',
      rejectedAt: null,
      rejectedBy: null,
    });

    await logActivity(suggestionId, 'comment_approved', {
      detail: `Benutzer-Kommentar freigegeben: "${comment.text.slice(0, 80)}${comment.text.length > 80 ? '...' : ''}"`,
      tenantId: getTenantId(comment),
    });

    try {
      await notifySuggestionCreator(suggestionId, 'commented', comment.text);
    } catch (notificationError) {
      console.error('Error sending approved comment notification:', notificationError);
    }

    res.json({ success: true, message: 'Kommentar freigegeben' });
  } catch (error) {
    console.error('Error approving comment:', error);
    res.status(500).json({ error: 'Failed to approve comment' });
  }
});

// Admin: Reject a user comment
app.put('/api/admin/suggestions/:suggestionId/comments/:commentId/reject', requireAdminAuth, async (req, res) => {
  try {
    const { suggestionId, commentId } = req.params;

    if (!/^[a-zA-Z0-9_-]+$/.test(suggestionId) || !/^[a-zA-Z0-9_-]+$/.test(commentId)) {
      return res.status(400).json({ error: 'Invalid ID format' });
    }

    const commentRef = db.collection('comments').doc(commentId);
    const commentDoc = await commentRef.get();
    if (!commentDoc.exists) {
      return res.status(404).json({ error: 'Comment not found' });
    }

    const comment = normalizeCommentData(commentDoc.data());
    if (comment.suggestionId !== suggestionId) {
      return res.status(400).json({ error: 'Comment does not belong to this suggestion' });
    }
    if (!isLegacyTenantData(comment)) {
      return res.status(404).json({ error: 'Comment not found' });
    }

    if (comment.authorType !== 'user') {
      return res.status(400).json({ error: 'Only user comments require moderation' });
    }

    await commentRef.update({
      approvalStatus: 'rejected',
      rejectedAt: admin.firestore.FieldValue.serverTimestamp(),
      rejectedBy: 'admin',
    });

    await logActivity(suggestionId, 'comment_rejected', {
      detail: `Benutzer-Kommentar abgelehnt: "${comment.text.slice(0, 80)}${comment.text.length > 80 ? '...' : ''}"`,
      tenantId: getTenantId(comment),
    });

    res.json({ success: true, message: 'Kommentar abgelehnt' });
  } catch (error) {
    console.error('Error rejecting comment:', error);
    res.status(500).json({ error: 'Failed to reject comment' });
  }
});

// Admin: Delete comment
app.delete('/api/admin/suggestions/:suggestionId/comments/:commentId', requireAdminAuth, async (req, res) => {
  try {
    const { suggestionId, commentId } = req.params;

    // Validate IDs
    if (!/^[a-zA-Z0-9_-]+$/.test(suggestionId) || !/^[a-zA-Z0-9_-]+$/.test(commentId)) {
      return res.status(400).json({ error: 'Invalid ID format' });
    }

    // Check if comment exists and belongs to the suggestion
    const commentDoc = await db.collection('comments').doc(commentId).get();
    if (!commentDoc.exists) {
      return res.status(404).json({ error: 'Comment not found' });
    }

    if (commentDoc.data().suggestionId !== suggestionId) {
      return res.status(400).json({ error: 'Comment does not belong to this suggestion' });
    }
    if (!isLegacyTenantData(commentDoc.data() || {})) {
      return res.status(404).json({ error: 'Comment not found' });
    }

    // Delete comment
    await db.collection('comments').doc(commentId).delete();

    res.json({
      success: true,
      message: 'Comment deleted successfully'
    });
  } catch (error) {
    console.error('Error deleting comment:', error);
    res.status(500).json({ error: 'Failed to delete comment' });
  }
});

// Helper function to get user notification settings
async function getUserNotificationSettings(userFingerprint) {
  try {
    const settingsSnapshot = await db.collection('userSettings')
      .where('userFingerprint', '==', userFingerprint)
      .limit(1)
      .get();

    if (settingsSnapshot.empty) {
      return { email: null, notificationsEnabled: false };
    }

    return settingsSnapshot.docs[0].data();
  } catch (error) {
    console.error('Error getting user notification settings:', error);
    return { email: null, notificationsEnabled: false };
  }
}

// Helper function to get suggestions by user fingerprint
async function getSuggestionsByUserFingerprint(userFingerprint) {
  try {
    // This is a simplified approach - in a real implementation, 
    // you'd want to track the creator of suggestions
    const suggestionsSnapshot = await db.collection('suggestions')
      .where('userFingerprint', '==', userFingerprint)
      .get();

    return suggestionsSnapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
  } catch (error) {
    console.error('Error getting user suggestions:', error);
    return [];
  }
}

// Die Einstellungen hängen nur an IP und Browser-Kennung. Deshalb verlässt die
// gespeicherte Adresse den Server nicht.
function buildNotificationSettingsResponse(settings) {
  return {
    notificationsEnabled: Boolean(settings.notificationsEnabled),
    hasEmail: Boolean(settings.email),
  };
}

// Get user notification settings
app.get('/api/user/notification-settings', async (req, res) => {
  try {
    const userFingerprint = generateUserFingerprint(req);
    const settings = await getUserNotificationSettings(userFingerprint);

    res.json(buildNotificationSettingsResponse(settings));
  } catch (error) {
    console.error('Error fetching notification settings:', error);
    res.status(500).json({ error: 'Failed to fetch notification settings' });
  }
});

// Update user notification settings
app.put('/api/user/notification-settings', rateLimit(60000, 10), async (req, res) => {
  try {
    const userFingerprint = generateUserFingerprint(req);
    const { email, notificationsEnabled } = req.body;

    // Validate email if provided
    if (email !== undefined && email !== null && typeof email !== 'string') {
      return res.status(400).json({ error: 'Invalid email format' });
    }
    const newEmail = email ? email.trim() : '';
    if (newEmail && !isValidEmail(newEmail)) {
      return res.status(400).json({ error: 'Invalid email format' });
    }

    const settingsData = {
      tenantId: LEGACY_TENANT_ID,
      userFingerprint,
      notificationsEnabled: Boolean(notificationsEnabled),
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    };
    // Fehlt die Adresse oder ist sie leer, bleibt die gespeicherte erhalten: GET
    // gibt sie nicht aus. Gelöscht wird sie nur mit email: null.
    if (newEmail || email === null) {
      settingsData.email = newEmail || null;
    }

    // Check if settings already exist
    const existingSettings = await db.collection('userSettings')
      .where('userFingerprint', '==', userFingerprint)
      .limit(1)
      .get();

    if (existingSettings.empty) {
      // Create new settings
      settingsData.createdAt = admin.firestore.FieldValue.serverTimestamp();
      await db.collection('userSettings').add({ email: null, ...settingsData });
      res.json(buildNotificationSettingsResponse(settingsData));
    } else {
      // Update existing settings
      const existing = existingSettings.docs[0];
      await existing.ref.update(settingsData);
      res.json(buildNotificationSettingsResponse({ ...existing.data(), ...settingsData }));
    }
  } catch (error) {
    console.error('Error updating notification settings:', error);
    res.status(500).json({ error: 'Failed to update notification settings' });
  }
});

// Send notification to suggestion creator (helper function for admin actions)
// `newStatus`: der neue Eintragsstatus, falls er einen eigenen Mailtext hat.
async function notifySuggestionCreator(suggestionId, status, comment = null, newStatus = null) {
  try {
    // Get suggestion details
    const suggestionDoc = await db.collection('suggestions').doc(suggestionId).get();
    if (!suggestionDoc.exists) {
      return;
    }

    const suggestion = suggestionDoc.data();

    // Get app details
    const appDoc = await db.collection('apps').doc(suggestion.appId).get();
    const appName = appDoc.exists ? appDoc.data().name : 'Unbekannte App';
    const entryType = normalizeSuggestionType(suggestion.type);
    const mail = newStatus === LATER_STATUS
      ? buildLegacyStatusMail({ entryId: suggestionId, title: suggestion.title, appName, entryType, status: newStatus })
      : null;

    // Primary flow: per-entry notification settings.
    // When notificationEnabled is true, this entry uses per-entry notifications
    // exclusively – never fall through to the backward-compat path.
    if (suggestion.notificationEnabled) {
      if (isValidEmail(suggestion.notificationEmail)) {
        await sendUserNotificationEmail(
          suggestion.notificationEmail.trim(),
          suggestionId,
          suggestion.title,
          status,
          comment,
          appName,
          entryType,
          null,
          mail
        );
      }
      return;
    }

    // Backward compatibility: only for old entries created before per-entry
    // notifications (notificationEnabled is falsy/undefined).
    const userFingerprint = suggestion.userFingerprint;
    if (!userFingerprint) return;

    const userSettings = await getUserNotificationSettings(userFingerprint);
    if (userSettings.notificationsEnabled && isValidEmail(userSettings.email)) {
      // Guard against sending to the same address that the per-entry path
      // would have used (should not happen, but prevents duplicates).
      await sendUserNotificationEmail(
        userSettings.email,
        suggestionId,
        suggestion.title,
        status,
        comment,
        appName,
        entryType,
        null,
        mail
      );
    }
  } catch (error) {
    console.error('Error notifying suggestion creator:', error);
  }
}

// Tenant-Pendant zu notifySuggestionCreator: benachrichtigt den Ersteller eines
// Tenant-Eintrags (Postgres oder Firestore) und verlinkt auf das öffentliche
// Tenant-Board statt auf die Legacy-Startseite. Nutzt ausschließlich die
// Pro-Eintrag-Einstellungen (notificationEnabled/notificationEmail) — der
// Fingerprint-Fallback aus dem Legacy-Pfad ist nicht tenant-scoped und würde
// über Tenants hinweg fehlleiten.
// Wirft nie: Fehler werden intern geloggt (wie notifySuggestionCreator), damit
// ein Mail-Fehler die auslösende Admin-Aktion nicht in einen 500 kippt. Die
// Call-Sites brauchen daher kein eigenes try/catch.
async function notifyTenantSuggestionCreator(tenantSlug, suggestionId, suggestionData, status, comment = null, newStatus = null) {
  try {
    if (!suggestionData || !suggestionData.notificationEnabled || !isValidEmail(suggestionData.notificationEmail)) {
      return;
    }

    let appName = 'Unbekannte App';
    let appSlug = null;
    if (usePostgres()) {
      const app = await repos.apps.findById(suggestionData.appId);
      if (app) {
        appName = app.name || appName;
        appSlug = app.slug || null;
      }
    } else {
      const appDoc = await db.collection('apps').doc(suggestionData.appId).get();
      if (appDoc.exists) {
        const appData = appDoc.data() || {};
        appName = appData.name || appName;
        appSlug = appData.slug || null;
      }
    }

    const entryUrl = tenantBoardEntryUrl(process.env.BASE_URL, tenantSlug, appSlug, suggestionId);
    const entryType = normalizeSuggestionType(suggestionData.type);
    const mail = newStatus === LATER_STATUS
      ? buildTenantStatusMail({
        title: suggestionData.title, appName, entryType, status: newStatus, entryUrl, tenantId: getTenantId(suggestionData),
      })
      : null;
    await sendUserNotificationEmail(
      suggestionData.notificationEmail.trim(),
      suggestionId,
      suggestionData.title,
      status,
      comment,
      appName,
      entryType,
      entryUrl,
      mail
    );
  } catch (error) {
    console.error('Error notifying tenant suggestion creator:', error);
  }
}

// Admin: Update ticket status
app.put('/api/admin/suggestions/:suggestionId/status', requireAdminAuth, async (req, res) => {
  try {
    const { suggestionId } = req.params;
    const { status } = req.body;

    if (!/^[a-zA-Z0-9_-]+$/.test(suggestionId)) {
      return res.status(400).json({ error: 'Invalid suggestion ID format' });
    }

    const suggestionDoc = await db.collection('suggestions').doc(suggestionId).get();
    if (!suggestionDoc.exists || !isLegacyTenantData(suggestionDoc.data() || {})) {
      return res.status(404).json({ error: 'Suggestion not found' });
    }

    const suggestionData = suggestionDoc.data() || {};
    const suggestionType = normalizeSuggestionType(suggestionData.type);
    const validStatuses = getValidStatusesForType(suggestionType);
    const normalizedStatus = status ? status.toString().trim() : null;

    if (!normalizedStatus || !validStatuses.includes(normalizedStatus)) {
      return res.status(400).json({ error: `Ungültiger Status. Erlaubt: ${validStatuses.join(', ')}` });
    }

    const previousStatus = suggestionData.status || null;
    const legacyTag = mapStatusToLegacyTag(suggestionType, normalizedStatus);

    // If status moves beyond 'neu', also set approved
    const isApproved = normalizedStatus !== 'neu';

    const updateData = {
      status: normalizedStatus,
      tag: legacyTag,
      tagUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };

    if (isApproved && !suggestionData.approved) {
      updateData.approved = true;
      updateData.approvedAt = admin.firestore.FieldValue.serverTimestamp();
    }

    await db.collection('suggestions').doc(suggestionId).update(updateData);

    if (previousStatus !== normalizedStatus) {
      await logActivity(suggestionId, 'status_changed', {
        oldValue: previousStatus,
        newValue: normalizedStatus,
        detail: `Status geändert: ${previousStatus || 'keiner'} → ${normalizedStatus}`,
        tenantId: getTenantId(suggestionData),
      });

      try {
        await notifySuggestionCreator(suggestionId, 'tag_updated', `Neuer Status: ${normalizedStatus}`, normalizedStatus);
      } catch (notificationError) {
        console.error('Error sending status notification:', notificationError);
      }
    }

    res.json({ success: true, message: 'Status erfolgreich aktualisiert' });
  } catch (error) {
    console.error('Error updating status:', error);
    res.status(500).json({ error: 'Failed to update status' });
  }
});

// Admin: Update ticket priority
app.put('/api/admin/suggestions/:suggestionId/priority', requireAdminAuth, async (req, res) => {
  try {
    const { suggestionId } = req.params;
    const { priority } = req.body;

    if (!/^[a-zA-Z0-9_-]+$/.test(suggestionId)) {
      return res.status(400).json({ error: 'Invalid suggestion ID format' });
    }

    const suggestionDoc = await db.collection('suggestions').doc(suggestionId).get();
    if (!suggestionDoc.exists || !isLegacyTenantData(suggestionDoc.data() || {})) {
      return res.status(404).json({ error: 'Suggestion not found' });
    }

    const suggestionData = suggestionDoc.data() || {};
    const normalizedPriority = (priority || '').toString().trim().toLowerCase();
    if (!VALID_PRIORITIES.includes(normalizedPriority)) {
      return res.status(400).json({ error: `Ungültige Priorität. Erlaubt: ${VALID_PRIORITIES.join(', ')}` });
    }

    const previousPriority = suggestionData.priority || null;

    await db.collection('suggestions').doc(suggestionId).update({
      priority: normalizedPriority,
    });

    if (previousPriority !== normalizedPriority) {
      await logActivity(suggestionId, 'priority_changed', {
        oldValue: previousPriority,
        newValue: normalizedPriority,
        detail: `Priorität geändert: ${previousPriority || 'keine'} → ${normalizedPriority}`,
        tenantId: getTenantId(suggestionData),
      });
    }

    res.json({ success: true, message: 'Priorität erfolgreich aktualisiert' });
  } catch (error) {
    console.error('Error updating priority:', error);
    res.status(500).json({ error: 'Failed to update priority' });
  }
});

// Admin: Add label to suggestion
app.post('/api/admin/suggestions/:suggestionId/labels', requireAdminAuth, async (req, res) => {
  try {
    const { suggestionId } = req.params;
    const { label } = req.body;

    if (!/^[a-zA-Z0-9_-]+$/.test(suggestionId)) {
      return res.status(400).json({ error: 'Invalid suggestion ID format' });
    }

    const validLabel = validateInput(label, 50);
    if (!validLabel) {
      return res.status(400).json({ error: 'Ungültiges Label' });
    }

    const suggestionDoc = await db.collection('suggestions').doc(suggestionId).get();
    if (!suggestionDoc.exists || !isLegacyTenantData(suggestionDoc.data() || {})) {
      return res.status(404).json({ error: 'Suggestion not found' });
    }

    const suggestionData = suggestionDoc.data() || {};

    await db.collection('suggestions').doc(suggestionId).update({
      labels: admin.firestore.FieldValue.arrayUnion(validLabel),
    });

    await logActivity(suggestionId, 'label_added', {
      newValue: validLabel,
      detail: `Label "${validLabel}" hinzugefügt`,
      tenantId: getTenantId(suggestionData),
    });

    res.json({ success: true, message: 'Label hinzugefügt' });
  } catch (error) {
    console.error('Error adding label:', error);
    res.status(500).json({ error: 'Failed to add label' });
  }
});

// Admin: Remove label from suggestion
app.delete('/api/admin/suggestions/:suggestionId/labels/:label', requireAdminAuth, async (req, res) => {
  try {
    const { suggestionId, label } = req.params;

    if (!/^[a-zA-Z0-9_-]+$/.test(suggestionId)) {
      return res.status(400).json({ error: 'Invalid suggestion ID format' });
    }

    const suggestionDoc = await db.collection('suggestions').doc(suggestionId).get();
    if (!suggestionDoc.exists || !isLegacyTenantData(suggestionDoc.data() || {})) {
      return res.status(404).json({ error: 'Suggestion not found' });
    }
    const suggestionData = suggestionDoc.data() || {};

    const decodedLabel = decodeURIComponent(label);

    await db.collection('suggestions').doc(suggestionId).update({
      labels: admin.firestore.FieldValue.arrayRemove(decodedLabel),
    });

    await logActivity(suggestionId, 'label_removed', {
      oldValue: decodedLabel,
      detail: `Label "${decodedLabel}" entfernt`,
      tenantId: getTenantId(suggestionData),
    });

    res.json({ success: true, message: 'Label entfernt' });
  } catch (error) {
    console.error('Error removing label:', error);
    res.status(500).json({ error: 'Failed to remove label' });
  }
});

// Admin: Get activity log for a suggestion
app.get('/api/admin/suggestions/:suggestionId/activity', requireAdminAuth, async (req, res) => {
  try {
    const { suggestionId } = req.params;

    if (!/^[a-zA-Z0-9_-]+$/.test(suggestionId)) {
      return res.status(400).json({ error: 'Invalid suggestion ID format' });
    }

    const suggestionDoc = await db.collection('suggestions').doc(suggestionId).get();
    if (!suggestionDoc.exists || !isLegacyTenantData(suggestionDoc.data() || {})) {
      return res.status(404).json({ error: 'Suggestion not found' });
    }

    const activitySnapshot = await db.collection('activity')
      .where('ticketId', '==', suggestionId)
      .get();

    const activities = activitySnapshot.docs
      .filter(doc => isLegacyTenantData(doc.data() || {}))
      .map(doc => ({
        id: doc.id,
        ...doc.data(),
      }));

    activities.sort((a, b) => {
      const aTime = a.createdAt?.toDate?.() ?? (a.createdAt?._seconds != null ? new Date(a.createdAt._seconds * 1000) : new Date(0));
      const bTime = b.createdAt?.toDate?.() ?? (b.createdAt?._seconds != null ? new Date(b.createdAt._seconds * 1000) : new Date(0));
      return bTime - aTime;
    });

    res.json(activities);
  } catch (error) {
    console.error('Error fetching activity:', error);
    res.status(500).json({ error: 'Failed to fetch activity' });
  }
});

// Admin: Set app labels vocabulary
app.put('/api/admin/apps/:appId/labels', requireAdminAuth, async (req, res) => {
  try {
    const { appId } = req.params;
    const { labels } = req.body;
    const appDoc = await db.collection('apps').doc(appId).get();

    if (!appDoc.exists || !isLegacyTenantData(appDoc.data() || {})) {
      return res.status(404).json({ error: 'App not found' });
    }

    if (!Array.isArray(labels)) {
      return res.status(400).json({ error: 'Labels muss ein Array sein' });
    }

    const validLabels = labels
      .map(l => validateInput(l, 50))
      .filter(Boolean);

    await db.collection('apps').doc(appId).update({
      labels: validLabels,
    });

    res.json({ success: true, labels: validLabels });
  } catch (error) {
    console.error('Error updating app labels:', error);
    res.status(500).json({ error: 'Failed to update labels' });
  }
});

// ─── RELEASE ENDPOINTS ───────────────────────────────────────────────────────

// Public: Get releases for an app (with optional status filter)
app.get('/api/apps/:appId/releases', async (req, res) => {
  try {
    const { appId } = req.params;

    if (!/^[a-zA-Z0-9_-]+$/.test(appId)) {
      return res.status(400).json({ error: 'Invalid app ID format' });
    }

    const appDoc = await db.collection('apps').doc(appId).get();
    if (!appDoc.exists || !isLegacyPublicAppVisible({ id: appId, ...appDoc.data() })) {
      return res.status(404).json({ error: 'App not found' });
    }

    let query = db.collection('releases').where('appId', '==', appId);

    // Filter by status if provided (comma-separated)
    const statusFilter = req.query.status;
    let statusList = null;
    if (statusFilter) {
      statusList = statusFilter.split(',').map(s => s.trim()).filter(s => RELEASE_STATUSES.includes(s));
      if (statusList.length === 0) {
        return res.status(400).json({ error: 'Ungültiger Status-Filter' });
      }
      if (statusList.length === 1) {
        query = query.where('status', '==', statusList[0]);
      }
      // For multiple statuses, we filter in-memory (Firestore 'in' requires array)
    }

    const releasesSnapshot = await query.get();

    let releases = releasesSnapshot.docs
      .map(doc => ({
        id: doc.id,
        ...doc.data(),
      }))
      .filter(release => isLegacyTenantData(release));

    // Filter by multiple statuses in-memory if needed
    if (statusList && statusList.length > 1) {
      releases = releases.filter(r => statusList.includes(r.status));
    }

    // Load suggestions for each release
    const releaseIds = releases.map(r => r.id);
    let suggestionsByRelease = {};

    if (releaseIds.length > 0) {
      // Batch in chunks of 10 (Firestore 'in' limit)
      const chunks = [];
      for (let i = 0; i < releaseIds.length; i += 10) {
        chunks.push(releaseIds.slice(i, i + 10));
      }

      const snapshots = await Promise.all(
        chunks.map(chunk =>
          db.collection('suggestions')
            .where('releaseId', 'in', chunk)
            .where('approved', '==', true)
            .get()
            .catch(() => ({ docs: [] }))
        )
      );

      snapshots.forEach(snapshot => {
        snapshot.docs.forEach(doc => {
          const data = doc.data();
          const rid = data.releaseId;
          if (!suggestionsByRelease[rid]) suggestionsByRelease[rid] = [];
          const type = normalizeSuggestionType(data.type);
          suggestionsByRelease[rid].push({
            id: doc.id,
            title: data.title,
            type,
            status: data.status || mapLegacyTagToStatus(type, data.tag, data.approved),
            ticketNumber: data.ticketNumber || null,
          });
        });
      });
    }

    // Attach suggestions and sort
    releases = releases.map(r => ({
      ...r,
      items: suggestionsByRelease[r.id] || [],
    }));

    sortPublicReleases(releases);

    res.json(releases);
  } catch (error) {
    console.error('Error fetching releases:', error);
    res.status(500).json({ error: 'Failed to fetch releases' });
  }
});

// Admin: Get all releases (with optional appId filter)
app.get('/api/admin/releases', requireAdminAuth, async (req, res) => {
  try {
    let query = db.collection('releases');

    if (req.query.appId) {
      query = query.where('appId', '==', req.query.appId);
    }

    const [releasesSnapshot, appsSnapshot] = await Promise.all([
      query.get(),
      db.collection('apps').get(),
    ]);

    const appsMap = {};
    appsSnapshot.docs.forEach(doc => {
      appsMap[doc.id] = { id: doc.id, ...doc.data() };
    });

    // Count suggestions per release
    const releaseIds = releasesSnapshot.docs.map(doc => doc.id);
    let itemCountMap = {};

    if (releaseIds.length > 0) {
      const chunks = [];
      for (let i = 0; i < releaseIds.length; i += 10) {
        chunks.push(releaseIds.slice(i, i + 10));
      }

      const snapshots = await Promise.all(
        chunks.map(chunk =>
          db.collection('suggestions')
            .where('releaseId', 'in', chunk)
            .get()
            .catch(() => ({ docs: [] }))
        )
      );

      snapshots.forEach(snapshot => {
        snapshot.docs.forEach(doc => {
          const rid = doc.data().releaseId;
          itemCountMap[rid] = (itemCountMap[rid] || 0) + 1;
        });
      });
    }

    const releases = releasesSnapshot.docs
      .map(doc => ({
        id: doc.id,
        ...doc.data(),
        app: appsMap[doc.data().appId] || { name: 'Unbekannte App' },
        itemCount: itemCountMap[doc.id] || 0,
      }))
      .filter(release => isLegacyTenantData(release));

    // Sort by status order, then date
    releases.sort((a, b) => {
      const statusOrder = { 'geplant': 0, 'in Arbeit': 1, 'veröffentlicht': 2 };
      const aOrder = statusOrder[a.status] ?? 9;
      const bOrder = statusOrder[b.status] ?? 9;
      if (aOrder !== bOrder) return aOrder - bOrder;

      const aDate = a.releaseDate?.toDate?.() ?? (a.releaseDate?._seconds != null ? new Date(a.releaseDate._seconds * 1000) : new Date(0));
      const bDate = b.releaseDate?.toDate?.() ?? (b.releaseDate?._seconds != null ? new Date(b.releaseDate._seconds * 1000) : new Date(0));
      return bDate - aDate;
    });

    res.json(releases);
  } catch (error) {
    console.error('Error fetching releases:', error);
    res.status(500).json({ error: 'Failed to fetch releases' });
  }
});

// Admin: Create release
app.post('/api/admin/releases', requireAdminAuth, async (req, res) => {
  try {
    const { appId, version, title, description, status, releaseDate } = req.body;

    if (!appId || !/^[a-zA-Z0-9_-]+$/.test(appId)) {
      return res.status(400).json({ error: 'Ungültige App-ID' });
    }

    const appDoc = await db.collection('apps').doc(appId).get();
    if (!appDoc.exists || !isLegacyTenantData(appDoc.data() || {})) {
      return res.status(404).json({ error: 'App nicht gefunden' });
    }

    const validVersion = validateInput(version, 50);
    if (!validVersion) {
      return res.status(400).json({ error: 'Version ist erforderlich (max. 50 Zeichen)' });
    }

    const validTitle = validateInput(title, 200) || '';
    const validDescription = validateInput(description, 5000) || '';
    const validStatus = RELEASE_STATUSES.includes(status) ? status : 'geplant';

    const release = {
      tenantId: getTenantId(appDoc.data() || {}),
      appId,
      version: validVersion,
      title: validTitle,
      description: validDescription,
      status: validStatus,
      releaseDate: releaseDate ? admin.firestore.Timestamp.fromDate(new Date(releaseDate)) : null,
      publishedAt: validStatus === 'veröffentlicht' ? admin.firestore.FieldValue.serverTimestamp() : null,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };

    const docRef = await db.collection('releases').add(release);

    res.status(201).json({
      id: docRef.id,
      ...release,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  } catch (error) {
    console.error('Error creating release:', error);
    res.status(500).json({ error: 'Failed to create release' });
  }
});

// Admin: Update release
app.put('/api/admin/releases/:releaseId', requireAdminAuth, async (req, res) => {
  try {
    const { releaseId } = req.params;

    if (!/^[a-zA-Z0-9_-]+$/.test(releaseId)) {
      return res.status(400).json({ error: 'Invalid release ID format' });
    }

    const releaseDoc = await db.collection('releases').doc(releaseId).get();
    if (!releaseDoc.exists || !isLegacyTenantData(releaseDoc.data() || {})) {
      return res.status(404).json({ error: 'Release nicht gefunden' });
    }

    const { version, title, description, status, releaseDate } = req.body;

    const updateData = {
      tenantId: getTenantId(releaseDoc.data() || {}),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };

    if (version !== undefined) {
      const validVersion = validateInput(version, 50);
      if (!validVersion) {
        return res.status(400).json({ error: 'Ungültige Version' });
      }
      updateData.version = validVersion;
    }

    if (title !== undefined) {
      updateData.title = validateInput(title, 200) || '';
    }

    if (description !== undefined) {
      updateData.description = validateInput(description, 5000) || '';
    }

    if (status !== undefined) {
      if (!RELEASE_STATUSES.includes(status)) {
        return res.status(400).json({ error: `Ungültiger Status. Erlaubt: ${RELEASE_STATUSES.join(', ')}` });
      }
      updateData.status = status;

      // Set publishedAt when status changes to "veröffentlicht"
      const previousStatus = releaseDoc.data().status;
      if (status === 'veröffentlicht' && previousStatus !== 'veröffentlicht') {
        updateData.publishedAt = admin.firestore.FieldValue.serverTimestamp();
      }
    }

    if (releaseDate !== undefined) {
      updateData.releaseDate = releaseDate ? admin.firestore.Timestamp.fromDate(new Date(releaseDate)) : null;
    }

    await db.collection('releases').doc(releaseId).update(updateData);

    res.json({
      success: true,
      message: 'Release erfolgreich aktualisiert',
    });
  } catch (error) {
    console.error('Error updating release:', error);
    res.status(500).json({ error: 'Failed to update release' });
  }
});

// Admin: Delete release (unsets releaseId on linked suggestions)
app.delete('/api/admin/releases/:releaseId', requireAdminAuth, async (req, res) => {
  try {
    const { releaseId } = req.params;

    if (!/^[a-zA-Z0-9_-]+$/.test(releaseId)) {
      return res.status(400).json({ error: 'Invalid release ID format' });
    }

    const releaseDoc = await db.collection('releases').doc(releaseId).get();
    if (!releaseDoc.exists || !isLegacyTenantData(releaseDoc.data() || {})) {
      return res.status(404).json({ error: 'Release nicht gefunden' });
    }

    // Unset releaseId on all linked suggestions
    const linkedSuggestions = await db.collection('suggestions')
      .where('releaseId', '==', releaseId)
      .get();

    const releaseData = releaseDoc.data() || {};
    const linkedLegacySuggestions = linkedSuggestions.docs
      .filter(doc => isSameTenantScope(releaseData, doc.data() || {}));

    const batch = db.batch();
    linkedLegacySuggestions.forEach(doc => {
      batch.update(doc.ref, { releaseId: null });
    });
    batch.delete(db.collection('releases').doc(releaseId));

    await batch.commit();

    res.json({
      success: true,
      message: 'Release gelöscht',
      unlinkedSuggestions: linkedLegacySuggestions.length,
    });
  } catch (error) {
    console.error('Error deleting release:', error);
    res.status(500).json({ error: 'Failed to delete release' });
  }
});

// Admin: Assign suggestion to release
app.put('/api/admin/suggestions/:suggestionId/release', requireAdminAuth, async (req, res) => {
  try {
    const { suggestionId } = req.params;
    const { releaseId } = req.body;

    if (!/^[a-zA-Z0-9_-]+$/.test(suggestionId)) {
      return res.status(400).json({ error: 'Invalid suggestion ID format' });
    }

    const suggestionDoc = await db.collection('suggestions').doc(suggestionId).get();
    if (!suggestionDoc.exists || !isLegacyTenantData(suggestionDoc.data() || {})) {
      return res.status(404).json({ error: 'Eintrag nicht gefunden' });
    }

    // Validate releaseId if provided (null means unassign)
    if (releaseId) {
      if (!/^[a-zA-Z0-9_-]+$/.test(releaseId)) {
        return res.status(400).json({ error: 'Invalid release ID format' });
      }
      const releaseDoc = await db.collection('releases').doc(releaseId).get();
      if (!releaseDoc.exists || !isLegacyTenantData(releaseDoc.data() || {})) {
        return res.status(404).json({ error: 'Release nicht gefunden' });
      }
      if (!isSameTenantScope(suggestionDoc.data() || {}, releaseDoc.data() || {})) {
        return res.status(400).json({ error: 'Release und Eintrag gehören nicht zum selben Mandanten' });
      }
    }

    const suggestionData = suggestionDoc.data() || {};
    const previousReleaseId = suggestionData.releaseId || null;

    await db.collection('suggestions').doc(suggestionId).update({
      releaseId: releaseId || null,
    });

    await logActivity(suggestionId, 'release_changed', {
      oldValue: previousReleaseId,
      newValue: releaseId || null,
      detail: releaseId ? 'Einem Release zugeordnet' : 'Release-Zuordnung entfernt',
      tenantId: getTenantId(suggestionData),
    });

    res.json({ success: true, message: releaseId ? 'Release zugeordnet' : 'Release-Zuordnung entfernt' });
  } catch (error) {
    console.error('Error assigning release:', error);
    res.status(500).json({ error: 'Failed to assign release' });
  }
});

// ----------------------------------------------------------------------------
// Public API v1 — API-key authenticated, tenant-scoped, agent-friendly
// ----------------------------------------------------------------------------

const apiKeyRateLimitStore = new Map();

function rateLimitByApiKey(windowMs, maxRequests) {
  return (req, res, next) => {
    const keyId = req.apiAuth?.keyId;
    if (!keyId) return next();

    const now = Date.now();
    const windowStart = now - windowMs;
    const requests = (apiKeyRateLimitStore.get(keyId) || []).filter(t => t > windowStart);

    if (requests.length >= maxRequests) {
      return res.status(429).json({ error: 'API key rate limit exceeded. Please slow down.' });
    }

    requests.push(now);
    apiKeyRateLimitStore.set(keyId, requests);
    next();
  };
}

// Backend-bewusster Key-Lookup. Unter Postgres liegen die Keys in api_keys —
// dort schreibt die Tenant-Konsole sie bereits an; ohne diesen Zweig könnte sich
// ein in Postgres angelegter Key nach der Umstellung gar nicht authentifizieren.
// `touch` kapselt das Fire-and-Forget-Update von lastUsedAt je Backend.
async function findApiKeyByToken(token) {
  if (usePostgres()) {
    // token_hash ist UNIQUE — genau eine Zeile oder keine.
    const key = await repos.apiKeys.findByTokenHash(hashApiKeyToken(token));
    if (!key) return null;
    return { key, touch: () => repos.apiKeys.touch(key.id) };
  }

  const snapshot = await db.collection('apiKeys')
    .where('tokenHash', '==', hashApiKeyToken(token))
    .limit(2)
    .get();

  if (snapshot.size !== 1) return null;

  const doc = snapshot.docs[0];
  return {
    key: { id: doc.id, ...doc.data() },
    touch: () => doc.ref.set(
      { lastUsedAt: admin.firestore.FieldValue.serverTimestamp() },
      { merge: true }
    ),
  };
}

function requireApiKey(requiredScopes = []) {
  const scopes = Array.isArray(requiredScopes) ? requiredScopes : [requiredScopes];

  return async (req, res, next) => {
    try {
      const token = parseApiKeyAuthHeader(req.headers.authorization);
      if (!token) {
        return res.status(401).json({ error: 'Missing or malformed API key. Use Authorization: Bearer vt_live_…' });
      }

      const found = await findApiKeyByToken(token);
      if (!found) {
        return res.status(401).json({ error: 'Invalid API key' });
      }

      const { key: data, touch } = found;
      if (!isApiKeyActive(data)) {
        return res.status(401).json({ error: 'API key revoked' });
      }

      const grantedScopes = Array.isArray(data.scopes) ? data.scopes : [];
      const missing = scopes.filter(scope => !grantedScopes.includes(scope));
      if (missing.length > 0) {
        return res.status(403).json({
          error: `API key is missing required scope(s): ${missing.join(', ')}`,
        });
      }

      const tenant = await findMemberTenantById(data.tenantId);
      if (!tenant) {
        return res.status(403).json({ error: 'API key tenant inactive or missing' });
      }

      // API-/MCP-Zugriff ist ein Pro-Feature. Bei einem Downgrade auf Free
      // liefern bestehende Keys 402 (die Keys bleiben erhalten, ein erneutes
      // Upgrade reaktiviert sie sofort). Greift nur bei aktivem Billing.
      //
      // `plan` lebt in Postgres, wohin der Stripe-Webhook synct — und das Gate
      // ist ohnehin nur live, wenn Postgres das Backend ist
      // (billing.proGatingActive verlangt postgres). Da findMemberTenantById
      // den Tenant dann aus genau dieser Quelle lädt, IST `tenant` bereits der
      // maßgebliche Plan-Tenant; ein zweiter Lookup auf dem Hot-Path entfällt.
      //
      // Fail-open bleibt erhalten: requiresProUpgradeResolved sperrt bei einem
      // nicht auflösbaren Plan-Tenant NICHT — ein bezahltes Entitlement darf
      // nie an einem Lookup-Problem scheitern (requiresProUpgrade(null) wäre
      // fail-closed und damit die falsche Richtung).
      if (billing.requiresProUpgradeResolved(tenant, { postgres: usePostgres() })) {
        return res.status(402).json({
          error: 'Dieser Workspace hat keinen aktiven Pro-Plan. API- und MCP-Zugriff sind Pro-Features.',
          code: 'upgrade_required',
        });
      }

      req.apiAuth = {
        keyId: data.id,
        tenantId: data.tenantId,
        // findMemberTenantById laedt unter Postgres aus der Plan-Quelle — dieser
        // Tenant traegt also `plan` und taugt direkt fuer nachgelagerte
        // Pro-Gates (das Free-Plan-Board-Limit in createTenantBoard).
        tenant,
        scopes: grantedScopes,
        keyName: data.name,
      };

      // Fire-and-forget — never block the request on usage tracking.
      Promise.resolve()
        .then(touch)
        .catch(err => console.error('Failed to update apiKey lastUsedAt:', err?.message || err));

      next();
    } catch (error) {
      console.error('Error validating API key:', error);
      res.status(500).json({ error: 'Failed to validate API key' });
    }
  };
}

// Löst ein Board über den Slug auf — immer im Tenant des Schlüssels. Ein
// fremdes Board ist damit ununterscheidbar von einem nicht existierenden (404).
async function loadApiKeyAppBySlug(req, appSlugParam) {
  const appSlug = parseSlugParam(appSlugParam);
  if (!appSlug) {
    return { errorStatus: 400, error: 'Invalid app slug' };
  }
  const tenantApp = await findTenantAppBySlug(req.apiAuth.tenantId, appSlug);
  if (!tenantApp) {
    return { errorStatus: 404, error: 'App not found' };
  }
  return { tenantApp };
}

// Wie resolveTenantSuggestionById, nur mit dem Tenant aus dem API-Key statt aus
// dem Slug — die Tenant-Grenze selbst liegt in loadSuggestionForTenant.
async function loadApiKeySuggestionById(req, suggestionId) {
  if (!/^[a-zA-Z0-9_-]+$/.test(suggestionId)) {
    return { errorStatus: 400, error: 'Invalid suggestion ID' };
  }
  return loadSuggestionForTenant(req.apiAuth.tenantId, suggestionId);
}

// Legt einen importierten Eintrag mit mitgebrachter Ticketnummer an.
//
// Zwei Dinge müssen zusammen passieren, sonst kollidiert der nächste regulär
// generierte Eintrag mit der importierten Nummer: die Nummer muss im Board
// eindeutig sein, UND der Zähler muss über sie hinaus geschoben werden. Beides
// plus das Anlegen läuft in einer Firestore-Transaktion, damit zwei parallele
// Importe derselben Nummer sich nicht gegenseitig überholen.
//
// Beide Backends: Postgres über eine SQL-Transaktion im Repository, Firestore
// über eine runTransaction. Die Invariante ist identisch — importierte Nummer
// eindeutig UND Zähler darüber hinaus geschoben.
async function createSuggestionWithImportedTicketNumber(tenantApp, tenantId, suggestion, importData) {
  if (usePostgres()) {
    const { conflict, row } = await repos.suggestions.createWithImportedTicketNumber({
      appId: tenantApp.id,
      tenantId,
      ticketNumber: importData.ticketNumber,
      ticketNumberValue: importData.ticketNumberValue,
      data: { id: crypto.randomUUID(), tenantId, ...suggestion },
    });
    if (conflict) {
      return {
        status: 409,
        body: { error: `Ticketnummer ${importData.ticketNumber} ist in diesem Board bereits vergeben` },
      };
    }
    await persistScreenshotAttachments(tenantId, 'suggestion', row.id, suggestion.screenshots);
    return { status: 201, body: { id: row.id } };
  }

  const counterRef = db.collection('counters').doc(tenantApp.id);
  const suggestionRef = db.collection('suggestions').doc();
  const duplicateQuery = db.collection('suggestions')
    .where('appId', '==', tenantApp.id)
    .where('ticketNumber', '==', importData.ticketNumber);

  return db.runTransaction(async (transaction) => {
    // Firestore verlangt alle Reads vor dem ersten Write.
    const [duplicates, counterDoc] = await Promise.all([
      transaction.get(duplicateQuery),
      transaction.get(counterRef),
    ]);

    const collision = duplicates.docs
      .some(doc => getTenantId(doc.data() || {}) === tenantId);
    if (collision) {
      return {
        status: 409,
        body: { error: `Ticketnummer ${importData.ticketNumber} ist in diesem Board bereits vergeben` },
      };
    }

    const counterData = counterDoc.exists ? (counterDoc.data() || {}) : {};
    const counterUpdate = {
      tenantId: counterData.tenantId || tenantId,
      nextNumber: suggestionImport.nextCounterValue(counterData.nextNumber, importData.ticketNumberValue),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };
    // Ältere Boards haben ggf. noch kein Counter-Dokument; ohne Prefix würde
    // generateTicketNumber später "undefined-141" ausgeben.
    if (!counterData.prefix) {
      counterUpdate.prefix = buildTicketPrefix(tenantApp.ticketPrefix, tenantApp.name || '');
    }

    transaction.set(counterRef, counterUpdate, { merge: true });
    transaction.set(suggestionRef, suggestion);

    return { status: 201, body: { id: suggestionRef.id } };
  });
}

function buildApiAppResponse(appData) {
  return {
    id: appData.id,
    slug: appData.slug,
    name: appData.name,
    description: appData.description || '',
    ticketPrefix: appData.ticketPrefix || null,
  };
}

// Die v1-API gibt Datumsfelder durchgängig als ISO-Strings aus, damit Clients
// die drei Backend-Shapes (JS-Date, Firestore-Timestamp, {_seconds}) nicht
// unterscheiden müssen. Die Shape-Erkennung selbst lebt in toDateOrEpoch.
function toApiDate(value) {
  return value ? toDateOrEpoch(value).toISOString() : null;
}

function buildApiReleaseResponse(release) {
  const response = {
    id: release.id,
    appId: release.appId,
    version: release.version || null,
    title: release.title || '',
    description: release.description || '',
    status: release.status || 'geplant',
    releaseDate: toApiDate(release.releaseDate),
    publishedAt: toApiDate(release.publishedAt),
    createdAt: toApiDate(release.createdAt),
    updatedAt: toApiDate(release.updatedAt),
  };
  // items[] liefert nur die Listen-Route (wie die öffentliche Roadmap).
  if (Array.isArray(release.items)) response.items = release.items;
  return response;
}

function buildApiSuggestionResponse(data) {
  const type = normalizeSuggestionType(data.type);
  const createdAt = data.createdAt?.toDate?.() || data.createdAt || null;
  return {
    id: data.id,
    ticketNumber: data.ticketNumber || null,
    type,
    title: data.title || '',
    description: data.description || '',
    status: data.status || mapLegacyTagToStatus(type, data.tag, data.approved),
    priority: data.priority || 'mittel',
    labels: Array.isArray(data.labels) ? data.labels : [],
    approved: Boolean(data.approved),
    votes: data.votes || 0,
    appId: data.appId,
    tenantId: data.tenantId,
    severity: data.severity || null,
    createdAt,
  };
}

app.get('/api/v1/me', requireApiKey(), rateLimitByApiKey(60000, 120), async (req, res) => {
  const { tenant, keyName, scopes } = req.apiAuth;
  res.json({
    tenant: {
      id: tenant.id,
      slug: tenant.slug,
      name: tenant.displayName || tenant.name || tenant.slug,
    },
    key: { name: keyName, scopes },
  });
});

app.get('/api/v1/apps', requireApiKey(['suggestions:read']), rateLimitByApiKey(60000, 120), async (req, res) => {
  try {
    const apps = await loadTenantApps(req.apiAuth.tenantId);
    res.json(apps.map(buildApiAppResponse));
  } catch (error) {
    console.error('Error fetching apps via API key:', error);
    res.status(500).json({ error: 'Failed to load apps' });
  }
});

// Board anlegen. Läuft über denselben createTenantBoard-Pfad wie die
// Admin-Konsole — inklusive Free-Plan-Board-Limit und Slug-Kollision (409).
app.post('/api/v1/apps', requireApiKey(['boards:write']), rateLimitByApiKey(60000, 30), async (req, res) => {
  try {
    const { status, body } = await createTenantBoard(req.apiAuth.tenant, req.body || {});
    if (status !== 201) return res.status(status).json(body);

    // Kein Audit-Eintrag: die activity-Collection hängt an einer Ticket-ID,
    // Board-Anlagen haben keine. Der Key bleibt über createdBy nachvollziehbar.
    res.status(201).json(buildApiAppResponse(body));
  } catch (error) {
    console.error('Error creating board via API key:', error);
    res.status(500).json({ error: 'Failed to create board' });
  }
});

// Board umbenennen. Slug und Ticket-Prefix bleiben unveränderlich, sonst
// brechen bestehende Key-Integrationen und die bereits vergebenen Nummern.
app.patch('/api/v1/apps/:appSlug', requireApiKey(['boards:write']), rateLimitByApiKey(60000, 60), async (req, res) => {
  try {
    const { tenantApp, errorStatus, error } = await loadApiKeyAppBySlug(req, req.params.appSlug);
    if (error) return res.status(errorStatus).json({ error });

    const { status, body } = await updateTenantBoard(tenantApp, req.body || {});
    if (status !== 200) return res.status(status).json(body);

    res.json(buildApiAppResponse(body));
  } catch (error) {
    console.error('Error updating board via API key:', error);
    res.status(500).json({ error: 'Failed to update board' });
  }
});

app.get('/api/v1/apps/:appSlug/suggestions', requireApiKey(['suggestions:read']), rateLimitByApiKey(60000, 120), async (req, res) => {
  try {
    const { tenantApp, errorStatus, error: appError } = await loadApiKeyAppBySlug(req, req.params.appSlug);
    if (appError) return res.status(errorStatus).json({ error: appError });

    const statusFilter = (req.query.status || '').toString().trim();
    const typeFilter = (req.query.type || '').toString().trim();
    const approvedFilter = (req.query.approved || '').toString().trim();
    const approvedOnly = approvedFilter === 'true' ? true : (approvedFilter === 'false' ? false : undefined);

    let suggestions;
    if (usePostgres()) {
      // Tenant-Scope und Filter laufen in SQL — appId allein ist keine
      // Tenant-Grenze (Board-IDs können importiert/kopiert werden), und ohne
      // WHERE käme das ganze Board über die Leitung. Sortierung kommt aus dem
      // ORDER BY des Repos.
      suggestions = await repos.suggestions.listByAppFiltered(tenantApp.id, req.apiAuth.tenantId, {
        type: typeFilter,
        status: statusFilter,
        approved: approvedOnly,
      });
    } else {
      const snapshot = await db.collection('suggestions')
        .where('appId', '==', tenantApp.id)
        .get();
      suggestions = snapshot.docs
        .map(doc => ({ id: doc.id, ...doc.data() }))
        .filter(data => getTenantId(data) === req.apiAuth.tenantId);

      if (typeFilter) {
        suggestions = suggestions.filter(s => normalizeSuggestionType(s.type) === typeFilter);
      }
      if (statusFilter) {
        suggestions = suggestions.filter(s => (s.status || mapLegacyTagToStatus(normalizeSuggestionType(s.type), s.tag, s.approved)) === statusFilter);
      }
      if (approvedOnly !== undefined) {
        suggestions = suggestions.filter(s => Boolean(s.approved) === approvedOnly);
      }

      suggestions.sort((a, b) => {
        const aTime = a.createdAt?.toDate?.() || a.createdAt || new Date(0);
        const bTime = b.createdAt?.toDate?.() || b.createdAt || new Date(0);
        return bTime - aTime;
      });
    }

    res.json(suggestions.map(buildApiSuggestionResponse));
  } catch (error) {
    console.error('Error listing suggestions via API key:', error);
    res.status(500).json({ error: 'Failed to load suggestions' });
  }
});

app.post('/api/v1/apps/:appSlug/suggestions', requireApiKey(['suggestions:write']), rateLimitByApiKey(60000, 30), async (req, res) => {
  try {
    const { tenantApp, errorStatus, error: appError } = await loadApiKeyAppBySlug(req, req.params.appSlug);
    if (appError) return res.status(errorStatus).json({ error: appError });

    // Import-Modus greift nur bei explizitem `import`-Block — eine normale
    // Einreichung verhält sich unverändert.
    const { importData, error: importError } = suggestionImport.parseImportBlock(
      req.body,
      tenantApp
    );
    if (importError) return res.status(400).json({ error: importError });

    const actor = `api:${req.apiAuth.keyId}`;
    const { suggestion, error } = buildSuggestionFromRequest(
      req.body,
      tenantApp.id,
      actor,
      req.apiAuth.tenantId
    );
    if (error) return res.status(400).json({ error });

    suggestion.approved = true;
    suggestion.approvedAt = writeTimestamp();
    suggestion.approvedBy = actor;

    if (importData?.votes !== undefined) {
      // Nur der Zähler — bewusst ohne votes-Einträge, damit die
      // Doppelabstimmungs-Sperre (die über die votes-Tabelle arbeitet)
      // nicht mit Phantom-Fingerprints gefüttert wird.
      suggestion.votes = importData.votes;
    }
    if (importData?.createdAt) {
      // Postgres nimmt das Date direkt, Firestore einen Timestamp.
      suggestion.createdAt = usePostgres()
        ? importData.createdAt
        : admin.firestore.Timestamp.fromDate(importData.createdAt);
    }

    let suggestionId;
    if (importData?.ticketNumber) {
      suggestion.ticketNumber = importData.ticketNumber;
      const reserved = await createSuggestionWithImportedTicketNumber(
        tenantApp,
        req.apiAuth.tenantId,
        suggestion,
        importData
      );
      if (reserved.status !== 201) return res.status(reserved.status).json(reserved.body);
      suggestionId = reserved.body.id;
    } else {
      suggestion.ticketNumber = await generateTicketNumber(tenantApp.id, req.apiAuth.tenantId);
      suggestionId = await createSuggestionRecord(req.apiAuth.tenantId, suggestion);
    }

    const label = suggestion.type === 'bug' ? 'Bug' : suggestion.type === 'ticket' ? 'Ticket' : 'Vorschlag';
    await logActivity(suggestionId, importData ? 'imported' : 'created', {
      detail: importData
        ? `${label} "${suggestion.title}" via API importiert (${suggestion.ticketNumber})`
        : `${label} "${suggestion.title}" via API erstellt`,
      actor,
      tenantId: req.apiAuth.tenantId,
    });

    res.status(201).json(buildApiSuggestionResponse({
      id: suggestionId,
      ...suggestion,
      createdAt: importData?.createdAt || new Date(),
    }));
  } catch (error) {
    console.error('Error creating suggestion via API key:', error);
    res.status(500).json({ error: 'Failed to create suggestion' });
  }
});

app.get('/api/v1/suggestions/:suggestionId', requireApiKey(['suggestions:read']), rateLimitByApiKey(60000, 120), async (req, res) => {
  try {
    const { suggestionData, errorStatus, error } = await loadApiKeySuggestionById(req, req.params.suggestionId);
    if (error) return res.status(errorStatus).json({ error });
    res.json(buildApiSuggestionResponse(suggestionData));
  } catch (error) {
    console.error('Error fetching suggestion via API key:', error);
    res.status(500).json({ error: 'Failed to load suggestion' });
  }
});

app.patch('/api/v1/suggestions/:suggestionId', requireApiKey(['suggestions:status']), rateLimitByApiKey(60000, 60), async (req, res) => {
  try {
    const { suggestionDoc, suggestionData, errorStatus, error } = await loadApiKeySuggestionById(req, req.params.suggestionId);
    if (error) return res.status(errorStatus).json({ error });

    const updates = {};
    const activityEntries = [];
    const actor = `api:${req.apiAuth.keyId}`;
    const type = normalizeSuggestionType(suggestionData.type);
    const now = writeTimestamp();

    if (Object.prototype.hasOwnProperty.call(req.body, 'status')) {
      const status = (req.body.status || '').toString().trim();
      const validStatuses = getValidStatusesForType(type, req.apiAuth.tenant);
      if (!validStatuses.includes(status)) {
        return res.status(400).json({ error: `Invalid status. Allowed: ${validStatuses.join(', ')}` });
      }
      const previousStatus = suggestionData.status || null;
      updates.status = status;
      updates.tag = mapStatusToLegacyTag(type, status);
      updates.tagUpdatedAt = now;
      if (status !== 'neu' && !suggestionData.approved) {
        updates.approved = true;
        updates.approvedAt = now;
        updates.approvedBy = actor;
      }
      if (previousStatus !== status) {
        activityEntries.push({
          action: 'status_changed',
          payload: {
            oldValue: previousStatus,
            newValue: status,
            detail: `Status via API geändert: ${previousStatus || 'keiner'} → ${status}`,
          },
        });
      }
    }

    if (Object.prototype.hasOwnProperty.call(req.body, 'priority')) {
      const priority = (req.body.priority || '').toString().trim().toLowerCase();
      if (!VALID_PRIORITIES.includes(priority)) {
        return res.status(400).json({ error: `Invalid priority. Allowed: ${VALID_PRIORITIES.join(', ')}` });
      }
      const previous = suggestionData.priority || null;
      updates.priority = priority;
      if (previous !== priority) {
        activityEntries.push({
          action: 'priority_changed',
          payload: {
            oldValue: previous,
            newValue: priority,
            detail: `Priorität via API geändert: ${previous || 'keine'} → ${priority}`,
          },
        });
      }
    }

    if (Object.prototype.hasOwnProperty.call(req.body, 'labels')) {
      if (!Array.isArray(req.body.labels)) {
        return res.status(400).json({ error: 'labels must be an array of strings' });
      }
      const labels = req.body.labels
        .filter(label => typeof label === 'string')
        .map(label => label.trim())
        .filter(Boolean)
        .slice(0, 20);
      updates.labels = labels;
      activityEntries.push({
        action: 'labels_changed',
        payload: {
          oldValue: Array.isArray(suggestionData.labels) ? suggestionData.labels : [],
          newValue: labels,
          detail: `Labels via API gesetzt: ${labels.join(', ') || '(leer)'}`,
        },
      });
    }

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ error: 'No supported fields provided (status, priority, labels)' });
    }

    let updated;
    if (usePostgres()) {
      // suggestions hat keine approved_by-Spalte (comments schon) — ein
      // entitäts-spezifisches Faktum, deshalb hier und nicht im Repo.
      const { approvedBy, ...pgUpdates } = updates;
      updated = await repos.suggestions.update(suggestionData.id, pgUpdates);
    } else {
      await suggestionDoc.ref.update(updates);
      const refreshed = await suggestionDoc.ref.get();
      updated = { id: refreshed.id, ...refreshed.data() };
    }

    for (const entry of activityEntries) {
      await logActivity(suggestionData.id, entry.action, {
        ...entry.payload,
        actor,
        tenantId: req.apiAuth.tenantId,
      });
    }

    const statusChanged = activityEntries.some(entry => entry.action === 'status_changed');
    res.json({
      ...buildApiSuggestionResponse(updated),
      ...await publicPushField(req.apiAuth.tenant, suggestionData.id, statusChanged, updates.status),
    });
  } catch (error) {
    console.error('Error updating suggestion via API key:', error);
    res.status(500).json({ error: 'Failed to update suggestion' });
  }
});

// v1: Screenshot eines Kommentars ausliefern. Unter Postgres liefern die
// Lesepfade Proxy-URLs statt base64; ohne diese Route waeren die fuer einen
// API-Key-Client nicht abrufbar (der Admin-Proxy verlangt eine Session).
//
// Scope comments:read, weil im v1-Vertrag ausschliesslich Kommentare
// Attachment-URLs ausgeben — buildApiSuggestionResponse fuehrt keine
// screenshots. Der Tenant kommt aus dem Schluessel, nicht aus dem Pfad, und
// findWithData filtert zusaetzlich darauf: eine geratene oder geleakte ID aus
// einem fremden Workspace liefert 404.
//
// Anders als der oeffentliche Proxy ohne approved-Gate: ein Key mit
// comments:read sieht ohnehin auch unmoderierte Kommentare, ein Gate hier
// wuerde nur Bilder zu Texten verbergen, die derselbe Key schon lesen darf.
app.get('/api/v1/attachments/:attachmentId', requireApiKey(['comments:read']), rateLimitByApiKey(60000, 240), async (req, res) => {
  try {
    if (!usePostgres()) {
      // Im Firestore-Modus liegen Screenshots inline im Dokument; es gibt keine
      // Attachment-IDs, auf die diese Route zeigen koennte.
      return res.status(404).json({ error: 'Not found' });
    }
    const { attachmentId } = req.params;
    if (!ATTACHMENT_UUID_RE.test(attachmentId)) {
      return res.status(400).json({ error: 'Invalid attachment id' });
    }
    const attachment = await repos.attachments.findWithData(attachmentId, req.apiAuth.tenantId);
    if (!attachment || !attachment.data) {
      return res.status(404).json({ error: 'Not found' });
    }
    return serveAttachmentBytes(res, attachment);
  } catch (error) {
    console.error('Error serving attachment via API key:', error);
    return res.status(500).json({ error: 'Failed to load attachment' });
  }
});

app.get('/api/v1/suggestions/:suggestionId/comments', requireApiKey(['comments:read']), rateLimitByApiKey(60000, 120), async (req, res) => {
  try {
    const { errorStatus, error } = await loadApiKeySuggestionById(req, req.params.suggestionId);
    if (error) return res.status(errorStatus).json({ error });

    let comments;
    if (usePostgres()) {
      const rows = await repos.comments.listForSuggestion(req.params.suggestionId);
      comments = rows
        .filter(c => getTenantId(c) === req.apiAuth.tenantId)
        .map(asCommentDoc)
        .map(buildAdminCommentResponse);
      // Screenshots liegen unter Postgres als attachments-Zeilen, nicht mehr
      // als base64 im Dokument — statt der Bytes gehen Proxy-URLs raus.
      // admin=true, weil v1 (wie die Konsole) auch unfreigegebene Kommentare
      // ausliefert; die öffentliche Proxy-Route würde deren Bilder verbergen.
      // BEKANNTE LÜCKE: dieser Proxy verlangt eine Admin-Session, ein
      // API-Key-Client kann die URLs also nicht abrufen. Unter Firestore kamen
      // hier noch data:-URLs zurück. Das zu schließen braucht einen eigenen,
      // API-Key-authentifizierten Attachment-Endpoint (+ docs/api.md) und ist
      // bewusst nicht Teil dieses Backend-Umbaus.
      await attachScreenshotUrls(comments, 'comment', req.apiAuth.tenant, 'v1');
    } else {
      const snapshot = await db.collection('comments')
        .where('suggestionId', '==', req.params.suggestionId)
        .get();

      comments = snapshot.docs
        .filter(doc => getTenantId(doc.data() || {}) === req.apiAuth.tenantId)
        .map(buildAdminCommentResponse);
    }

    comments.sort((a, b) => {
      const aTime = a.createdAt?.toDate?.() || a.createdAt || new Date(0);
      const bTime = b.createdAt?.toDate?.() || b.createdAt || new Date(0);
      return bTime - aTime;
    });

    res.json(comments);
  } catch (error) {
    console.error('Error listing comments via API key:', error);
    res.status(500).json({ error: 'Failed to load comments' });
  }
});

app.post('/api/v1/suggestions/:suggestionId/comments', requireApiKey(['comments:write']), rateLimitByApiKey(60000, 30), async (req, res) => {
  try {
    const { suggestionData, errorStatus, error } = await loadApiKeySuggestionById(req, req.params.suggestionId);
    if (error) return res.status(errorStatus).json({ error });

    const validText = validateInput(req.body?.text, 2000);
    if (!validText) return res.status(400).json({ error: 'Invalid comment text' });

    const screenshotValidation = validateCommentScreenshots(req.body?.screenshots);
    if (screenshotValidation.error) return res.status(400).json({ error: screenshotValidation.error });

    const actor = `api:${req.apiAuth.keyId}`;
    const comment = {
      tenantId: req.apiAuth.tenantId,
      suggestionId: req.params.suggestionId,
      text: validText,
      screenshots: screenshotValidation.screenshots,
      authorType: 'admin',
      approvalStatus: 'approved',
      approvedAt: admin.firestore.FieldValue.serverTimestamp(),
      approvedBy: actor,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    };

    const commentId = await createCommentRecord(req.apiAuth.tenantId, comment, {
      suggestionId: req.params.suggestionId,
      text: validText,
      authorType: 'admin',
      approvalStatus: 'approved',
      approvedBy: actor,
    });

    await logActivity(req.params.suggestionId, 'commented', {
      detail: `Kommentar via API hinzugefügt: "${validText.slice(0, 80)}${validText.length > 80 ? '...' : ''}"`,
      actor,
      tenantId: req.apiAuth.tenantId,
    });

    res.status(201).json(await buildCreatedCommentResponse(commentId, comment, req.apiAuth.tenant, 'v1'));
  } catch (error) {
    console.error('Error creating comment via API key:', error);
    res.status(500).json({ error: 'Failed to create comment' });
  }
});

// --- Releases -------------------------------------------------------------

app.get('/api/v1/apps/:appSlug/releases', requireApiKey(['releases:read']), rateLimitByApiKey(60000, 120), async (req, res) => {
  try {
    const { tenantApp, errorStatus, error } = await loadApiKeyAppBySlug(req, req.params.appSlug);
    if (error) return res.status(errorStatus).json({ error });

    const { releases, error: filterError } = await loadPublicReleasesForApp(
      tenantApp.id,
      req.apiAuth.tenantId,
      req.query.status
    );
    if (filterError) return res.status(400).json({ error: filterError });

    res.json(releases.map(buildApiReleaseResponse));
  } catch (error) {
    console.error('Error listing releases via API key:', error);
    res.status(500).json({ error: 'Failed to load releases' });
  }
});

// Das Board kommt aus dem Pfad, der Tenant aus dem Schlüssel — anders als bei
// der Admin-Route braucht (und akzeptiert) der Body keine appId.
app.post('/api/v1/apps/:appSlug/releases', requireApiKey(['releases:write']), rateLimitByApiKey(60000, 30), async (req, res) => {
  try {
    const { tenantApp, errorStatus, error } = await loadApiKeyAppBySlug(req, req.params.appSlug);
    if (error) return res.status(errorStatus).json({ error });

    const { status, body } = await createTenantRelease(req.apiAuth.tenant, {
      ...(req.body || {}),
      appId: tenantApp.id,
    });
    res.status(status).json(status === 201 ? buildApiReleaseResponse(body) : body);
  } catch (error) {
    console.error('Error creating release via API key:', error);
    res.status(500).json({ error: 'Failed to create release' });
  }
});

app.patch('/api/v1/releases/:releaseId', requireApiKey(['releases:write']), rateLimitByApiKey(60000, 60), async (req, res) => {
  try {
    const { status, body, release } = await updateTenantRelease(
      req.apiAuth.tenant,
      req.params.releaseId,
      req.body || {},
    );
    if (status !== 200) return res.status(status).json(body);

    res.json(buildApiReleaseResponse(release));
  } catch (error) {
    console.error('Error updating release via API key:', error);
    res.status(500).json({ error: 'Failed to update release' });
  }
});

app.delete('/api/v1/releases/:releaseId', requireApiKey(['releases:write']), rateLimitByApiKey(60000, 30), async (req, res) => {
  try {
    const { status, body } = await deleteTenantRelease(req.apiAuth.tenant, req.params.releaseId);
    res.status(status).json(body);
  } catch (error) {
    console.error('Error deleting release via API key:', error);
    res.status(500).json({ error: 'Failed to delete release' });
  }
});

app.put('/api/v1/suggestions/:suggestionId/release', requireApiKey(['releases:write']), rateLimitByApiKey(60000, 60), async (req, res) => {
  try {
    const { suggestionData, errorStatus, error } = await loadApiKeySuggestionById(req, req.params.suggestionId);
    if (error) return res.status(errorStatus).json({ error });

    const { status, body } = await assignSuggestionRelease(
      req.apiAuth.tenant,
      suggestionData,
      (req.body || {}).releaseId,
      `api:${req.apiAuth.keyId}`,
    );
    res.status(status).json(body);
  } catch (error) {
    console.error('Error assigning release via API key:', error);
    res.status(500).json({ error: 'Failed to assign release' });
  }
});

// ----------------------------------------------------------------------------
// Tenant admin endpoints for managing API keys (owner/admin only)
// ----------------------------------------------------------------------------

function buildApiKeyAdminResponse(data) {
  return {
    id: data.id,
    name: data.name,
    scopes: Array.isArray(data.scopes) ? data.scopes : [],
    tokenPrefix: data.tokenPrefix || null,
    createdAt: data.createdAt?.toDate?.() || data.createdAt || null,
    createdBy: data.createdBy || null,
    lastUsedAt: data.lastUsedAt?.toDate?.() || data.lastUsedAt || null,
    revokedAt: data.revokedAt?.toDate?.() || data.revokedAt || null,
  };
}

app.get('/api/admin/tenants/:tenantSlug/api-keys', requireTenantAccess(['owner', 'admin']), async (req, res) => {
  try {
    const tenant = await resolveAdminTenantFromParam(req, res);
    if (!tenant) return;

    let keys;
    if (usePostgres()) {
      const rows = await repos.apiKeys.listByTenant(tenant.id); // bereits order by created_at desc
      keys = rows.map(buildApiKeyAdminResponse);
    } else {
      const snapshot = await db.collection('apiKeys')
        .where('tenantId', '==', tenant.id)
        .get();
      keys = snapshot.docs
        .map(doc => ({ id: doc.id, ...doc.data() }))
        .sort((a, b) => {
          const aTime = a.createdAt?.toDate?.() || a.createdAt || new Date(0);
          const bTime = b.createdAt?.toDate?.() || b.createdAt || new Date(0);
          return bTime - aTime;
        })
        .map(buildApiKeyAdminResponse);
    }

    res.json(keys);
  } catch (error) {
    console.error('Error listing API keys:', error);
    res.status(500).json({ error: 'Failed to list API keys' });
  }
});

app.post('/api/admin/tenants/:tenantSlug/api-keys', requireTenantAccess(['owner', 'admin']), rateLimit(60000, 10), async (req, res) => {
  try {
    const tenant = await resolveAdminTenantFromParam(req, res);
    if (!tenant) return;

    if (apiAccessRequiresUpgrade(tenant)) {
      return res.status(402).json({
        error: 'API-Schlüssel und MCP-Zugriff sind ein Pro-Feature. Bitte upgrade den Workspace auf Pro.',
        code: 'upgrade_required',
      });
    }

    const name = (req.body?.name || '').toString().trim();
    if (!name) return res.status(400).json({ error: 'Name ist erforderlich' });

    const scopes = normalizeScopes(req.body?.scopes);
    if (scopes.length === 0) {
      return res.status(400).json({
        error: `Mindestens ein Scope erforderlich. Erlaubt: ${API_KEY_SCOPES.join(', ')}`,
      });
    }

    const token = generateApiKeyToken();
    const createdBy = req.tenantAuth?.user?.email
      || (req.tenantAuth?.type === 'admin' ? 'platform-admin' : null);

    const data = buildApiKeyData({
      tenantId: tenant.id,
      name,
      scopes,
      token,
      createdBy,
    });

    let createdKey;
    if (usePostgres()) {
      createdKey = await repos.apiKeys.create({
        id: crypto.randomUUID(),
        tenantId: tenant.id,
        name,
        scopes,
        tokenHash: data.tokenHash,
        tokenPrefix: data.tokenPrefix,
        createdBy,
      });
    } else {
      const docRef = await db.collection('apiKeys').add(data);
      createdKey = { id: docRef.id, ...data };
    }

    res.status(201).json({
      ...buildApiKeyAdminResponse(createdKey),
      token,
      message: 'Token wird nur einmal angezeigt. Bitte sicher aufbewahren.',
    });
  } catch (error) {
    console.error('Error creating API key:', error);
    res.status(500).json({ error: error.message || 'Failed to create API key' });
  }
});

app.delete('/api/admin/tenants/:tenantSlug/api-keys/:keyId', requireTenantAccess(['owner', 'admin']), async (req, res) => {
  try {
    const tenant = await resolveAdminTenantFromParam(req, res);
    if (!tenant) return;

    const { keyId } = req.params;
    if (!/^[a-zA-Z0-9_-]+$/.test(keyId)) {
      return res.status(400).json({ error: 'Invalid key id' });
    }

    if (usePostgres()) {
      const key = await repos.apiKeys.findById(keyId);
      if (!key || key.tenantId !== tenant.id) {
        return res.status(404).json({ error: 'API key not found' });
      }
      await repos.apiKeys.revoke(keyId);
    } else {
      const keyRef = db.collection('apiKeys').doc(keyId);
      const keyDoc = await keyRef.get();
      if (!keyDoc.exists || (keyDoc.data() || {}).tenantId !== tenant.id) {
        return res.status(404).json({ error: 'API key not found' });
      }

      await keyRef.update({
        revokedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    }

    res.json({ success: true, message: 'API-Schlüssel widerrufen' });
  } catch (error) {
    console.error('Error revoking API key:', error);
    res.status(500).json({ error: 'Failed to revoke API key' });
  }
});

// ----------------------------------------------------------------------------
// Verknüpfungen mit öffentlichen Einträgen, Stufe 1: Holen und Verknüpfen.
// Nur private Workspaces unter Postgres. An der Quelle wird nur gelesen, und
// nur der Hol-Aufruf liest sie.
// Ausnahme seit Stufe 2: das Zurückschreiben weiter unten.
// ----------------------------------------------------------------------------

const FEEDBACK_ONLY_PRIVATE = 'Verknüpfungen gibt es nur in privaten Workspaces.';
const FEEDBACK_ENTRY_ID = /^[A-Za-z0-9_-]{1,64}$/;
const FEEDBACK_FETCH_FAILED = 'Die Quelle ließ sich nicht holen.';
// Deutlich unter der Laufzeitgrenze der Function (vercel.json), damit eine
// hängende Quelle die anderen nicht mitnimmt.
const FEEDBACK_READ_TIMEOUT_MS = 10000;
// Ab dieser Zeit nach Beginn des Holens entsteht kein weiteres Ticket: Der Rest
// folgt beim nächsten Aufruf, und Bericht und Stand kommen noch an.
const FEEDBACK_FETCH_BUDGET_MS = 20000;

// Meldungen, die so in die Antwort dürfen. Alles andere bleibt im Server-Log.
class FeedbackSourceError extends Error {}

function feedbackEnabled(tenant) {
  return usePostgres() && tenant.status === 'private';
}

// Nur diese Felder verlassen die Quelle.
function buildFeedbackEntry(data, type, status) {
  return {
    id: data.id,
    type,
    // Postgres lehnt Nullzeichen ab; der Status geht in ein Update für alle.
    status: typeof status === 'string' ? status.replaceAll('\u0000', '') : status,
    approved: data.approved === true,
    title: data.title,
    description: data.description,
    priority: data.priority,
  };
}

// Altbestand in Firestore. Nur lesen.
async function readLegacySourceEntries(sourceAppId) {
  const appDoc = await db.collection('apps').doc(sourceAppId).get();
  if (!appDoc.exists || !isLegacyPublicAppVisible({ ...appDoc.data(), id: sourceAppId })) {
    throw new FeedbackSourceError('Das öffentliche Board ist nicht erreichbar.');
  }
  const snapshot = await db.collection('suggestions').where('appId', '==', sourceAppId).get();
  return snapshot.docs
    .map(doc => ({ ...doc.data(), id: doc.id }))
    .filter(data => isLegacyTenantData(data))
    .map((data) => {
      const type = normalizeSuggestionType(data.type);
      return buildFeedbackEntry(data, type, data.status || mapLegacyTagToStatus(type, data.tag, data.approved));
    });
}

// Ein Quell-Workspace ist nur lesbar, solange er aktiv und damit öffentlich ist.
async function findFeedbackSourceBoard(source) {
  const tenant = await findActiveTenantById(source.sourceTenantId);
  if (!tenant) return { error: 'Der Quell-Workspace ist nicht öffentlich erreichbar.' };
  const board = await repos.apps.findById(source.sourceAppId);
  if (!board || board.tenantId !== tenant.id) return { error: 'Das Quell-Board gibt es nicht mehr.' };
  return { tenant, board };
}

async function readWorkspaceSourceEntries(source) {
  const { tenant, board, error } = await findFeedbackSourceBoard(source);
  if (error) throw new FeedbackSourceError(error);
  const rows = await repos.suggestions.listByAppFiltered(board.id, tenant.id);
  return rows.map(row => buildFeedbackEntry(row, normalizeSuggestionType(row.type), row.status));
}

async function readFeedbackSourceEntries(source) {
  const read = source.sourceKind === 'legacy'
    ? readLegacySourceEntries(source.sourceAppId)
    : readWorkspaceSourceEntries(source);
  let timer;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(
      () => reject(new FeedbackSourceError('Die Quelle antwortet nicht.')),
      FEEDBACK_READ_TIMEOUT_MS
    );
  });
  try {
    return await Promise.race([read, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// Bezeichnung der Quelle und Link je Eintrag. Liest nur Postgres.
async function describeFeedbackSource(source) {
  if (source.sourceKind === 'legacy') {
    return { label: 'Altes Board', entryUrl: () => feedbackLinks.legacyBoardUrl(source.sourceAppId) };
  }
  const { tenant, board, error } = await findFeedbackSourceBoard(source);
  if (error) return { label: 'Quelle nicht erreichbar', entryUrl: () => null };
  return {
    label: `${tenant.slug}/${board.slug}`,
    entryUrl: entryId => tenantBoardEntryUrl(process.env.BASE_URL, tenant.slug, board.slug, entryId),
  };
}

function buildFeedbackLinkResponse(link, url, pushEnabled = link.pushEnabled) {
  return {
    suggestionId: link.suggestionId,
    entryId: link.entryId,
    publicType: link.publicType,
    publicStatus: link.publicStatus,
    publicApproved: link.publicApproved,
    publicDeleted: link.publicDeleted,
    publicSeenAt: link.publicSeenAt,
    url,
    pendingStatus: link.pendingStatus,
    pendingReason: link.pendingReason,
    pendingMail: link.pendingMail,
    pendingError: link.pendingError,
    pushStage: link.pushStage,
    pushEnabled: Boolean(pushEnabled),
  };
}

// Stand für Konsole und API. Liest nie eine Quelle aus Firestore.
async function loadFeedbackState(tenant) {
  if (!feedbackEnabled(tenant)) return { enabled: false, sources: [], links: [] };
  const [sources, links] = await Promise.all([
    repos.feedback.listSources(tenant.id),
    repos.feedback.listLinks(tenant.id),
  ]);
  const described = new Map(await Promise.all(
    sources.map(async source => [source.id, await describeFeedbackSource(source)])
  ));
  return {
    enabled: true,
    sources: sources.map(source => ({
      id: source.id,
      appId: source.appId,
      boardName: source.boardName,
      sourceLabel: described.get(source.id).label,
      fetchEnabled: source.fetchEnabled,
      pushEnabled: source.pushEnabled,
      lastFetchedAt: source.lastFetchedAt,
      unapprovedCount: source.unapprovedCount,
      lastError: source.lastError,
    })),
    // Grabsteine (ohne Ticket) gehören auf keine Karte.
    links: links
      .filter(link => link.suggestionId && described.has(link.sourceId))
      .map(link => buildFeedbackLinkResponse(link, described.get(link.sourceId).entryUrl(link.entryId))),
  };
}

// Legt die Tickets einer Quelle an, jedes für sich: Ein fehlerhafter Eintrag
// hält die anderen nicht auf. Nach `deadline` bleibt der Rest ausstehend.
async function createFeedbackTickets(tenant, source, entries, { actor, deadline }) {
  const outcome = { created: [], failed: 0, pending: 0 };
  for (const [index, entry] of entries.entries()) {
    if (Date.now() >= deadline) {
      outcome.pending = entries.length - index;
      break;
    }
    try {
      const { created, suggestion } = await repos.feedback.createTicketWithLink({
        source, entry, ticket: feedbackLinks.buildTicketFromEntry(entry),
      });
      if (!created) continue;
      outcome.created.push({ id: suggestion.id, ticketNumber: suggestion.ticketNumber, title: suggestion.title });
      await logActivity(suggestion.id, 'created', {
        detail: 'Aus öffentlichem Feedback geholt', actor, tenantId: tenant.id,
      });
    } catch (error) {
      outcome.failed += 1;
      console.error(`Error creating ticket for feedback entry ${entry.id} (source ${source.id}):`, error);
    }
  }
  return outcome;
}

async function fetchFeedbackSource(tenant, source, { dryRun, actor, deadline }) {
  const report = {
    sourceId: source.id,
    board: source.boardSlug,
    result: 'fetched',
    created: [],
    wouldCreate: [],
    refreshed: 0,
    missing: 0,
    failed: 0,
    pending: 0,
    unapprovedCount: source.unapprovedCount,
  };
  try {
    // Der Probelauf liest auch ausgeschaltete Quellen und setzt keine Marke.
    if (!dryRun) {
      if (!source.fetchEnabled) return { ...report, result: 'disabled' };
      if (!(await repos.feedback.claimFetch(source.id))) {
        return { ...report, result: 'throttled', ...(source.lastError ? { error: source.lastError } : {}) };
      }
    }

    const entries = await readFeedbackSourceEntries(source);
    const links = await repos.feedback.listLinksBySource(source.id);
    const plan = feedbackLinks.planFetch({ entries, links, resolvedStatuses: RESOLVED_STATUSES });
    report.unapprovedCount = plan.unapprovedCount;
    // Gezählt werden nur Tickets, deren Eintrag fehlt; Grabsteine nicht.
    const ticketLinks = new Set(links.filter(link => link.suggestionId).map(link => link.id));
    report.missing = plan.missing.filter(linkId => ticketLinks.has(linkId)).length;

    if (dryRun) {
      const { entryUrl } = await describeFeedbackSource(source);
      report.wouldCreate = plan.toCreate.map(entry => ({
        entryId: entry.id,
        title: feedbackLinks.buildTicketFromEntry(entry).title,
        publicStatus: entry.status,
        url: entryUrl(entry.id),
      }));
      return report;
    }

    report.refreshed = await repos.feedback.refreshLinks([
      ...plan.refresh,
      ...plan.missing.map(linkId => ({ linkId, publicDeleted: true })),
    ]);

    Object.assign(report, await createFeedbackTickets(tenant, source, plan.toCreate, { actor, deadline }));
    if (report.failed > 0) {
      report.result = 'error';
      report.error = report.failed === 1
        ? '1 Eintrag ließ sich nicht holen.'
        : `${report.failed} Einträge ließen sich nicht holen.`;
    }

    await repos.feedback.recordFetch(source.id, {
      unapprovedCount: plan.unapprovedCount,
      error: report.error,
      releaseMarker: report.pending > 0,
    });
    return report;
  } catch (error) {
    console.error(`Error fetching feedback source ${source.id}:`, error);
    const message = error instanceof FeedbackSourceError ? error.message : FEEDBACK_FETCH_FAILED;
    if (!dryRun) {
      await repos.feedback.recordFetch(source.id, { error: message })
        .catch(recordError => console.error('Error recording feedback fetch error:', recordError.message));
    }
    return { ...report, result: 'error', error: message };
  }
}

// Jede Quelle für sich: Ein Fehler hält die anderen nicht auf.
async function fetchFeedback(tenant, { dryRun = false, actor = 'admin' } = {}) {
  const deadline = Date.now() + FEEDBACK_FETCH_BUDGET_MS;
  const sources = await repos.feedback.listSources(tenant.id);
  return {
    sources: await Promise.all(sources.map(
      source => fetchFeedbackSource(tenant, source, { dryRun, actor, deadline })
    )),
  };
}

// `dryRun: "true"` darf nicht als echter Lauf durchgehen.
function isValidDryRun(body) {
  return body?.dryRun === undefined || typeof body.dryRun === 'boolean';
}

async function handleFeedbackState(res, tenant) {
  try {
    res.json(await loadFeedbackState(tenant));
  } catch (error) {
    console.error('Error loading feedback state:', error);
    res.status(500).json({ error: 'Failed to load feedback links' });
  }
}

async function handleFeedbackFetch(req, res, tenant, actor) {
  try {
    if (!feedbackEnabled(tenant)) return res.status(409).json({ error: FEEDBACK_ONLY_PRIVATE });
    if (!isValidDryRun(req.body)) return res.status(400).json({ error: 'dryRun muss true oder false sein.' });
    const result = await fetchFeedback(tenant, { dryRun: req.body?.dryRun === true, actor });
    // Die Tickets sind angelegt: Scheitert nur der Stand, kommt der Bericht
    // ohne ihn an.
    const state = await loadFeedbackState(tenant)
      .catch(error => console.error('Error loading feedback state after fetch:', error));
    res.json({ ...result, state });
  } catch (error) {
    console.error('Error fetching feedback:', error);
    res.status(500).json({ error: 'Failed to fetch feedback' });
  }
}

// Verknüpfen liest die Quelle nicht: Das nächste Holen füllt den Status oder
// meldet, dass es den Eintrag nicht gibt.
async function handleFeedbackLink(req, res, tenant) {
  try {
    if (!feedbackEnabled(tenant)) return res.status(409).json({ error: FEEDBACK_ONLY_PRIVATE });
    const { suggestionId } = req.params;
    if (!/^[a-zA-Z0-9_-]+$/.test(suggestionId)) {
      return res.status(400).json({ error: 'Invalid suggestion ID' });
    }
    const { errorStatus, error } = await loadSuggestionForTenant(tenant.id, suggestionId);
    if (error) return res.status(errorStatus).json({ error });

    if (req.method === 'DELETE') {
      const removed = await repos.feedback.unlinkSuggestion({ tenantId: tenant.id, suggestionId });
      if (!removed) return res.status(404).json({ error: 'Dieses Ticket ist nicht verknüpft.' });
      return res.json({ success: true });
    }

    const entryId = req.body?.entryId;
    if (typeof entryId !== 'string' || !FEEDBACK_ENTRY_ID.test(entryId)) {
      return res.status(400).json({ error: 'Ungültige ID des öffentlichen Eintrags.' });
    }
    const link = await repos.feedback.linkSuggestion({ tenantId: tenant.id, suggestionId, entryId });
    const source = (await repos.feedback.listSources(tenant.id)).find(item => item.id === link.sourceId);
    const { entryUrl } = await describeFeedbackSource(source);
    res.json(buildFeedbackLinkResponse(link, entryUrl(link.entryId), source.pushEnabled));
  } catch (error) {
    if (error instanceof repos.feedback.LinkConflictError) return res.status(409).json({ error: error.message });
    if (error instanceof repos.feedback.NoSourceError) return res.status(404).json({ error: error.message });
    console.error('Error changing feedback link:', error);
    res.status(500).json({ error: 'Failed to change feedback link' });
  }
}

// ----------------------------------------------------------------------------
// Verknüpfungen, Stufe 2: Status in den öffentlichen Eintrag zurückschreiben.
// Nur für Quellen mit eingeschaltetem Zurückschreiben. Geschrieben werden nur
// Status, Kennzeichen und ein Verlaufseintrag, und nur an freigegebenen
// Einträgen der angeschlossenen Quelle.
//
// Eine Mail an die einreichende Person verschickt allein confirmPush, nach dem
// Klick eines angemeldeten Owners. Dass je wartender Änderung höchstens einmal
// geschrieben und gemailt wird, sichert der Anspruch in Postgres.
//
// In Antworten, Postgres und Logs stehen nur die festen Meldungen aus
// PUSH_MESSAGES und aus dem Lesen der Quelle, nie eine Adresse und nie ein
// Fehlertext von Firestore oder Resend.
// ----------------------------------------------------------------------------

// Altbestand: Eintrag frisch aus Firestore, bei Bedarf mit Nutzereinstellung.
// Ein Lesefehler wirft: „Weiß nicht“ darf nie als „keine Mail“ zählen.
async function readLegacyPushTarget(sourceAppId, entryId) {
  const appDoc = await db.collection('apps').doc(sourceAppId).get();
  if (!appDoc.exists || !isLegacyPublicAppVisible({ ...appDoc.data(), id: sourceAppId })) {
    throw new FeedbackSourceError(PUSH_MESSAGES.boardUnavailable);
  }
  const doc = await db.collection('suggestions').doc(entryId).get();
  const data = doc.exists ? doc.data() || {} : null;
  if (!data || data.appId !== sourceAppId || !isLegacyTenantData(data)) {
    throw new FeedbackSourceError(PUSH_MESSAGES.gone);
  }
  if (data.approved !== true) throw new FeedbackSourceError(PUSH_MESSAGES.notApproved);

  let userSettings = null;
  if (needsUserSettings(data)) {
    const snapshot = await db.collection('userSettings')
      .where('userFingerprint', '==', data.userFingerprint)
      .limit(1)
      .get();
    userSettings = snapshot.empty ? null : snapshot.docs[0].data();
  }
  const type = normalizeSuggestionType(data.type);
  return {
    id: entryId,
    version: doc.updateTime,
    type,
    ...legacyStatus(data, type, mapLegacyTagToStatus(type, data.tag, data.approved)),
    title: data.title,
    appName: appDoc.data().name || 'Unbekannte App',
    recipient: legacyMailAddress(data, userSettings),
  };
}

// Roadlight-Board: nur ein aktiver Quell-Workspace und nur sein Quell-Board.
async function readWorkspacePushTarget(source, entryId) {
  const { tenant, board, error } = await findFeedbackSourceBoard(source);
  if (error) throw new FeedbackSourceError(error);
  const row = await repos.suggestions.findByIdWithVersion(entryId);
  if (!row || row.tenantId !== tenant.id || row.appId !== board.id) {
    throw new FeedbackSourceError(PUSH_MESSAGES.gone);
  }
  if (row.approved !== true) throw new FeedbackSourceError(PUSH_MESSAGES.notApproved);
  return {
    id: row.id,
    version: row.rowVersion,
    tenantId: tenant.id,
    type: normalizeSuggestionType(row.type),
    status: row.status,
    title: row.title,
    appName: board.name,
    entryUrl: tenantBoardEntryUrl(process.env.BASE_URL, tenant.slug, board.slug, row.id),
    recipient: workspaceMailAddress(row),
  };
}

// Frischer Stand des öffentlichen Eintrags. `entry.recipient` ist die Adresse
// für die Mail und verlässt den Arbeitsspeicher nie.
async function readPushTarget(source, entryId) {
  const entry = source.sourceKind === 'legacy'
    ? await readLegacyPushTarget(source.sourceAppId, entryId)
    : await readWorkspacePushTarget(source, entryId);
  return { entry, mail: entry.recipient !== null };
}

// Der Eintrag hat sich zwischen Lesen und Schreiben geändert.
class PushConflictError extends Error {}

// gRPC-Status, mit dem Firestore eine verletzte Vorbedingung meldet.
const FIRESTORE_FAILED_PRECONDITION = 9;

// Schreibt nur, wenn der Eintrag seit dem Lesen unverändert ist. Ein Schreiben,
// das nach Ablauf der Zeitgrenze noch unterwegs ist, kann so keinen inzwischen
// veröffentlichten neueren Stand überholen.
async function writeEntryIfUnchanged(source, entry, fields) {
  // Ohne gelesenen Stand gäbe es keine Bedingung (die Bibliothek prüft bei
  // `undefined` nichts): dann gar nicht schreiben.
  if (!entry.version) throw new Error('Entry version missing');

  // Der Altbestand liegt in Firestore, auch wenn diese App in Postgres lebt:
  // deshalb nicht writeTimestamp().
  if (source.sourceKind === 'legacy') {
    try {
      await db.collection('suggestions').doc(entry.id).update(
        { ...fields, tagUpdatedAt: admin.firestore.FieldValue.serverTimestamp() },
        { lastUpdateTime: entry.version }
      );
    } catch (error) {
      if (error?.code === FIRESTORE_FAILED_PRECONDITION) throw new PushConflictError();
      throw error;
    }
    return;
  }
  const written = await repos.suggestions.updateIfUnchanged(entry.id, entry.version, {
    ...fields, tagUpdatedAt: new Date(),
  });
  if (!written) throw new PushConflictError();
}

// Dieselben Felder wie die jeweilige Statusroute, ohne je `approved` zu setzen,
// plus ein Verlaufseintrag mit festem Akteur.
async function writePublicStatus(source, entry, status) {
  if (entry.status === status) return;
  const legacy = source.sourceKind === 'legacy';
  const fields = { status, tag: mapStatusToLegacyTag(entry.type, status) };
  const activity = {
    ticketId: entry.id,
    action: 'status_changed',
    oldValue: entry.status,
    newValue: status,
    detail: `Status geändert: ${entry.status || 'keiner'} → ${status}`,
    actor: 'admin',
  };

  await writeEntryIfUnchanged(source, entry, fields);

  // Der Status steht; ein fehlender Verlaufseintrag macht daraus keinen Fehler.
  // Nicht über logActivity(): Das schriebe unter Postgres nie nach Firestore.
  try {
    if (legacy) {
      await db.collection('activity').add({
        tenantId: LEGACY_TENANT_ID, ...activity, createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    } else {
      await repos.activity.log({ tenantId: entry.tenantId, ...activity });
    }
  } catch {
    console.error(`Push activity entry failed (entry ${entry.id}).`);
  }
}

// Warum gerade keine Mail ginge, obwohl eine fällig wäre.
function missingMailSetup(source) {
  if (!process.env.RESEND_API_KEY) return PUSH_MESSAGES.noMailSetup;
  if (source.sourceKind === 'legacy' && !legacySenderAddress()) return PUSH_MESSAGES.noLegacySender;
  return null;
}

// Einziger Aufrufer ist confirmPush. Wirft, wenn die Mail nicht rausging.
async function sendPushMail(source, entry, status) {
  const legacy = source.sourceKind === 'legacy';
  const from = legacy ? legacySenderAddress() : senderAddress();
  if (missingMailSetup(source) || !from || !entry.recipient) throw new Error(PUSH_MESSAGES.mailFailed);
  const build = legacy ? buildLegacyStatusMail : buildTenantStatusMail;
  const { subject, html } = build({
    entryId: entry.id,
    title: entry.title,
    appName: entry.appName,
    entryType: entry.type,
    status,
    entryUrl: entry.entryUrl,
    tenantId: entry.tenantId,
  });
  const { error } = await new Resend(process.env.RESEND_API_KEY).emails.send({
    from, to: entry.recipient, subject, html,
  });
  if (error) throw new Error(PUSH_MESSAGES.mailFailed);
}

// Für Lesen und Schreiben an der Quelle zusammen. Die Function läuft höchstens
// 30 Sekunden, und der interne Statuswechsel soll seine Antwort sicher bekommen.
const FEEDBACK_PUSH_TIMEOUT_MS = 8000;

// Bricht das Warten nach der Zeitgrenze ab. Die Arbeit selbst läuft weiter;
// `attempt.expired` sagt ihr, dass sie nichts mehr schreiben darf. Mailen kann
// sie ohnehin nie.
async function withPushDeadline(attempt, work) {
  let timer;
  const deadline = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      attempt.expired = true;
      reject(new FeedbackSourceError(PUSH_MESSAGES.timeout));
    }, FEEDBACK_PUSH_TIMEOUT_MS);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

// Arbeit unter einem gewonnenen Anspruch: lesen, entscheiden, schreiben. Mailt
// nie; ist eine Mail fällig, bleibt der Anspruch bestehen (`mailDue`).
async function writeClaimedPush({ token: claimId, link }, attempt, { mode, mailRequested }) {
  const confirmed = mode === 'confirm';
  const release = async (fields = {}) => repos.feedback.releasePush(claimId, { status: attempt.status, ...fields });

  const { entry, mail } = await readPushTarget(link, link.entryId);
  const ticket = await repos.suggestions.findById(link.suggestionId);
  if (attempt.expired) return { result: 'expired' };
  const decision = decidePush({
    internalStatus: ticket?.status, entry, mail, explicitTest: attempt.status === TEST_STATUS,
  });

  // Der frische Eintrag (oder das Ticket) verlangt einen anderen Status.
  if (decision.target && decision.target !== attempt.status) {
    if (!(await repos.feedback.retargetPush(claimId, attempt.status, decision.target))) {
      await release();
      return { result: 'busy' };
    }
    attempt.status = decision.target;
    // Ein Klick gilt nur für den Status, den er genannt hat.
    if (confirmed) {
      await release({ reason: decision.reason || 'busy', mail });
      return { result: 'error', message: PUSH_MESSAGES.changed };
    }
  }
  const { status } = attempt;

  if (decision.action === 'clear') {
    await repos.feedback.dropPush(claimId, { status });
    return confirmed ? { result: 'error', message: PUSH_MESSAGES.changed } : { result: 'none' };
  }
  if (decision.action === 'none') {
    await repos.feedback.dropPush(claimId, { status, publicStatus: entry.status });
    return { result: 'none' };
  }
  if (!confirmed && decision.action === 'wait') {
    await release({ reason: decision.reason, mail });
    return { result: 'waiting', reason: decision.reason };
  }
  if (confirmed && mail) {
    // Eine Mail nur, wenn die Karte sie angekündigt und der Klick sie verlangt hat.
    if (!(mailRequested && link.pendingMail)) {
      await release({ reason: 'mail', mail: true });
      return { result: 'error', message: PUSH_MESSAGES.mailNeedsClick };
    }
    const missing = missingMailSetup(link);
    if (missing) {
      await release({ reason: 'mail', mail: true, error: missing });
      return { result: 'error', message: missing };
    }
  }

  const held = await repos.feedback.holdsPush(claimId, status);
  if (attempt.expired) return { result: 'expired' };
  if (!held) {
    await release();
    return { result: 'busy' };
  }
  await writePublicStatus(link, entry, status);

  if (confirmed && mail) return { result: 'written', mailDue: true, claimId, status, source: link, entry };
  await repos.feedback.finishPush(claimId, { publicStatus: status });
  return { result: 'written', status };
}

// Anspruch nehmen und die wartende Änderung `target` abarbeiten. `mode: 'auto'`
// schreibt nur, was weder eine Mail noch ein Rückschritt wäre.
async function runPush(tenant, link, { mode, target, mailRequested = false, expectEntryId }) {
  const claim = await repos.feedback.claimPush({
    tenantId: tenant.id, suggestionId: link.suggestionId, expectStatus: target, expectEntryId,
  });
  if (!claim) return { result: 'busy' };

  const attempt = { status: target };
  try {
    return await withPushDeadline(attempt, writeClaimedPush(claim, attempt, { mode, mailRequested }));
  } catch (error) {
    // Ein geänderter Eintrag ist kein Fehler der Quelle: Die Änderung wartet
    // weiter, wie bei einem besetzten Anspruch.
    const conflict = error instanceof PushConflictError;
    let message = error instanceof FeedbackSourceError ? error.message : PUSH_MESSAGES.failed;
    if (conflict) message = PUSH_MESSAGES.conflict;
    console.error(`Push failed (link ${claim.link.id}): ${message}`);
    const claimId = claim.token;
    const reason = conflict ? 'busy' : 'failed';
    await repos.feedback.releasePush(claimId, { status: attempt.status, reason, error: message });
    return conflict ? { result: 'busy', conflict } : { result: 'error', message };
  }
}

// Der Klick in der Konsole: der einzige Weg, auf dem eine Mail rausgeht.
async function confirmPush(req, tenant, suggestionId, { entryId, status, mail } = {}) {
  // Nur ein angemeldeter Owner. Admin-Passwort (type 'admin'), API-Schlüssel und
  // Skripte kommen hier nicht durch.
  if (req.tenantAuth?.type !== 'session' || req.tenantAuth.role !== 'owner') return { forbidden: true };

  const link = await repos.feedback.findLink(tenant.id, suggestionId);
  if (!link) return { result: 'error', message: PUSH_MESSAGES.notLinked };
  if (!link.pushEnabled) return { result: 'error', message: PUSH_MESSAGES.pushOff };
  // Der Klick gilt nur für den Eintrag, den die Karte gezeigt hat. Die Quelle
  // dazu kann nicht wechseln: upsertSource lehnt das ab, solange es an ihr
  // Verknüpfungen gibt, auch gelöste.
  if (link.entryId !== entryId) return { result: 'busy', message: PUSH_MESSAGES.changed };
  if (!link.pendingStatus || link.pendingStatus !== status) {
    return { result: 'busy', message: link.pendingStatus ? PUSH_MESSAGES.changed : PUSH_MESSAGES.nothingPending };
  }

  const outcome = await runPush(tenant, link, {
    mode: 'confirm', target: status, mailRequested: mail === true, expectEntryId: entryId,
  });
  if (outcome.conflict) return { result: 'busy', message: PUSH_MESSAGES.conflict };
  if (outcome.result === 'busy') {
    return {
      result: 'busy',
      message: link.pushStage === 'mailing' ? PUSH_MESSAGES.mailUnclear : PUSH_MESSAGES.busy,
    };
  }
  if (outcome.result === 'none') return { result: 'published_no_mail', message: PUSH_MESSAGES.alreadyPublic };
  if (outcome.result !== 'written') return outcome;
  if (!outcome.mailDue) return { result: 'published_no_mail' };

  // Gilt der Anspruch nicht mehr (verworfen oder neu vergeben), geht keine Mail.
  if (!(await repos.feedback.markMailing(outcome.claimId))) {
    return { result: 'published_no_mail', message: PUSH_MESSAGES.mailFailed };
  }
  let failure = null;
  try {
    await sendPushMail(outcome.source, outcome.entry, outcome.status);
  } catch {
    failure = PUSH_MESSAGES.mailFailed;
    console.error(`Push mail failed (link ${outcome.source.id}).`);
  }
  // Scheitert nur das Abschließen, bleibt der Anspruch in `mailing`: Die Karte
  // meldet „unklar“, und niemand mailt ein zweites Mal.
  try {
    await repos.feedback.finishPush(outcome.claimId, { publicStatus: outcome.status, error: failure });
  } catch {
    console.error(`Push could not be closed (link ${outcome.source.id}).`);
  }
  return failure ? { result: 'published_no_mail', message: failure } : { result: 'published' };
}

const WAITING_MESSAGES = {
  mail: PUSH_MESSAGES.waitingMail,
  backward: PUSH_MESSAGES.waitingBackward,
};

// Ergebnis eines automatischen Laufs als {result, message?} für die Antwort.
function describeAutoPush(outcome) {
  if (outcome.result === 'written') {
    return { result: 'written', message: `Öffentlich veröffentlicht: ${outcome.status}.` };
  }
  if (outcome.result === 'waiting') return { result: 'waiting', message: WAITING_MESSAGES[outcome.reason] };
  if (outcome.result === 'busy') {
    const message = outcome.conflict ? PUSH_MESSAGES.waitingConflict : PUSH_MESSAGES.waitingBusy;
    return { result: 'waiting', message };
  }
  if (outcome.result === 'error') return { result: 'error', message: outcome.message };
  return { result: 'none' };
}

// Zieht den öffentlichen Eintrag nach, nachdem intern `status` gespeichert ist.
// Wirft nie: Der interne Statuswechsel gilt in jedem Fall.
async function pushAfterStatusChange(tenant, suggestionId, status) {
  if (!feedbackEnabled(tenant)) return { result: 'none' };
  try {
    const link = await repos.feedback.findLink(tenant.id, suggestionId);
    if (!link?.pushEnabled) return { result: 'none' };
    // Die wartende Änderung spiegelt immer den aktuellen internen Stand; ein
    // überholter Aufruf (`ifTicketStatus`) setzt nichts.
    // Beim Zurückholen zählt, ob öffentlich „später“ steht. Der gespeicherte
    // Stand kann veraltet sein, deshalb hier immer annehmen: Der Lauf liest
    // frisch und verwirft das Ziel, wenn es nicht stimmt.
    const target = targetFor(status, link.publicType, { publicStatus: LATER_STATUS });
    const pending = await repos.feedback.setPending({
      tenantId: tenant.id, suggestionId, status: target, reason: 'busy', ifTicketStatus: status,
    });
    if (!target || !pending) return { result: 'none' };
    return describeAutoPush(await runPush(tenant, link, { mode: 'auto', target }));
  } catch {
    console.error(`Push after status change failed (ticket ${suggestionId}).`);
    return { result: 'error', message: PUSH_MESSAGES.failed };
  }
}

// Für die Antwort der Statusrouten: `publicPush` nur, wenn es etwas zu sagen
// gibt. Ohne Verknüpfung bleibt die Antwort, wie sie war.
async function publicPushField(tenant, suggestionId, changed, status) {
  if (!changed) return {};
  const publicPush = await pushAfterStatusChange(tenant, suggestionId, status);
  return publicPush.result === 'none' ? {} : { publicPush };
}

// „Öffentlich auf Im Test setzen“: bewusst, für ein Ticket, das intern im Test
// ist. Mailt nie; ginge eine Mail, entsteht nur die wartende Änderung.
async function pushPublicTest(tenant, suggestionId) {
  const none = message => ({ result: 'none', message });
  try {
    const link = await repos.feedback.findLink(tenant.id, suggestionId);
    if (!link) return none(PUSH_MESSAGES.notLinked);
    if (!link.pushEnabled) return none(PUSH_MESSAGES.pushOff);
    const pending = await repos.feedback.setPending({
      tenantId: tenant.id, suggestionId, status: TEST_STATUS, reason: 'busy', ifTicketStatus: TEST_STATUS,
    });
    if (!pending) return none(PUSH_MESSAGES.notInTest);
    const outcome = await runPush(tenant, link, { mode: 'auto', target: TEST_STATUS });
    return outcome.result === 'none' ? none(PUSH_MESSAGES.alreadyPublic) : describeAutoPush(outcome);
  } catch {
    console.error(`Public test push failed (ticket ${suggestionId}).`);
    return { result: 'error', message: PUSH_MESSAGES.failed };
  }
}

// Gemeinsamer Rahmen der Konsolen-Routen: nur private Workspaces, gültige ID,
// und die Antwort bringt den neuen Stand mit.
function feedbackPushRoute(handle) {
  return async (req, res) => {
    const tenant = req.adminTenant;
    try {
      if (!feedbackEnabled(tenant)) return res.status(409).json({ error: FEEDBACK_ONLY_PRIVATE });
      const { suggestionId } = req.params;
      if (!/^[a-zA-Z0-9_-]+$/.test(suggestionId)) {
        return res.status(400).json({ error: 'Invalid suggestion ID' });
      }
      const outcome = await handle(req, tenant, suggestionId);
      if (outcome.status) return res.status(outcome.status).json({ error: outcome.error });
      const state = await loadFeedbackState(tenant)
        .catch(() => console.error('Error loading feedback state after push.'));
      res.json({ ...outcome.body, state });
    } catch {
      console.error(`Error handling feedback push (ticket ${req.params.suggestionId}).`);
      res.status(500).json({ error: PUSH_MESSAGES.failed });
    }
  };
}

const OWNER_ONLY = { status: 403, error: PUSH_MESSAGES.ownerOnly };

const handleFeedbackPublish = feedbackPushRoute(async (req, tenant, suggestionId) => {
  const outcome = await confirmPush(req, tenant, suggestionId, {
    entryId: req.body?.entryId, status: req.body?.status, mail: req.body?.mail,
  });
  if (outcome.forbidden) return OWNER_ONLY;
  const { result, message } = outcome;
  return { body: { result, message } };
});

// Verwerfen entscheidet über eine öffentliche Änderung: auch nur mit Sitzung.
const handleFeedbackDiscard = feedbackPushRoute(async (req, tenant, suggestionId) => {
  if (req.tenantAuth?.type !== 'session') return OWNER_ONLY;
  const link = await repos.feedback.findLink(tenant.id, suggestionId);
  if (!link) return { body: { success: false } };
  const entryId = req.body?.entryId;
  if (link.entryId !== entryId) return { body: { success: false, message: PUSH_MESSAGES.changed } };
  const success = await repos.feedback.discardPending({ tenantId: tenant.id, suggestionId, entryId });
  return { body: { success } };
});

const handleFeedbackPublicTest = feedbackPushRoute(async (req, tenant, suggestionId) => {
  const { errorStatus, error } = await loadSuggestionForTenant(tenant.id, suggestionId);
  if (error) return { status: errorStatus, error };
  return { body: { publicPush: await pushPublicTest(tenant, suggestionId) } };
});

async function handleApiPublicTest(req, res) {
  const { tenant } = req.apiAuth;
  try {
    if (!feedbackEnabled(tenant)) return res.status(409).json({ error: FEEDBACK_ONLY_PRIVATE });
    const { suggestionData, errorStatus, error } = await loadApiKeySuggestionById(req, req.params.suggestionId);
    if (error) return res.status(errorStatus).json({ error });
    res.json({ publicPush: await pushPublicTest(tenant, suggestionData.id) });
  } catch {
    console.error(`Error handling public test push (ticket ${req.params.suggestionId}).`);
    res.status(500).json({ error: PUSH_MESSAGES.failed });
  }
}

// Eigener Zähler fürs Holen: rateLimitByApiKey zählt alle Aufrufe eines
// Schlüssels in einem Topf, mit Grenze 10 wäre das Holen nach wenigen anderen
// Aufrufen gesperrt.
const feedbackFetchRateStore = new Map();

function rateLimitFeedbackFetchByApiKey(windowMs, maxRequests) {
  return (req, res, next) => {
    const now = Date.now();
    const keyId = req.apiAuth.keyId;
    const requests = (feedbackFetchRateStore.get(keyId) || []).filter(time => time > now - windowMs);
    if (requests.length >= maxRequests) {
      return res.status(429).json({ error: 'API key rate limit exceeded. Please slow down.' });
    }
    requests.push(now);
    feedbackFetchRateStore.set(keyId, requests);
    next();
  };
}

// Ein Probelauf braucht nur Leserecht, ein echtes Holen legt Tickets an.
function requireWriteScopeForFetch(req, res, next) {
  if (req.body?.dryRun !== true && !req.apiAuth.scopes.includes('suggestions:write')) {
    return res.status(403).json({ error: 'API key is missing required scope(s): suggestions:write' });
  }
  next();
}

const feedbackConsoleActor = req => req.tenantAuth?.user?.email || 'admin';

app.get('/api/admin/tenants/:tenantSlug/feedback', requireTenantAccess(), (req, res) => handleFeedbackState(res, req.adminTenant));
app.post('/api/admin/tenants/:tenantSlug/feedback/fetch', requireTenantAccess(['owner', 'admin']), rateLimit(60000, 10), (req, res) => handleFeedbackFetch(req, res, req.adminTenant, feedbackConsoleActor(req)));
app.put('/api/admin/tenants/:tenantSlug/suggestions/:suggestionId/link', requireTenantAccess(['owner', 'admin']), (req, res) => handleFeedbackLink(req, res, req.adminTenant));
app.delete('/api/admin/tenants/:tenantSlug/suggestions/:suggestionId/link', requireTenantAccess(['owner', 'admin']), (req, res) => handleFeedbackLink(req, res, req.adminTenant));

app.get('/api/v1/feedback', requireApiKey(['suggestions:read']), rateLimitByApiKey(60000, 60), (req, res) => handleFeedbackState(res, req.apiAuth.tenant));
app.post('/api/v1/feedback/fetch', requireApiKey(['suggestions:read']), rateLimitFeedbackFetchByApiKey(60000, 10), requireWriteScopeForFetch, (req, res) => handleFeedbackFetch(req, res, req.apiAuth.tenant, `api:${req.apiAuth.keyId}`));
app.put('/api/v1/suggestions/:suggestionId/link', requireApiKey(['suggestions:write']), rateLimitByApiKey(60000, 60), (req, res) => handleFeedbackLink(req, res, req.apiAuth.tenant));
app.delete('/api/v1/suggestions/:suggestionId/link', requireApiKey(['suggestions:write']), rateLimitByApiKey(60000, 60), (req, res) => handleFeedbackLink(req, res, req.apiAuth.tenant));

// Zurückschreiben. Bestätigen und Verwerfen: nur Owner mit Sitzung.
app.post('/api/admin/tenants/:tenantSlug/feedback/links/:suggestionId/publish', requireTenantAccess(['owner']), rateLimit(60000, 20), handleFeedbackPublish);
app.post('/api/admin/tenants/:tenantSlug/feedback/links/:suggestionId/discard', requireTenantAccess(['owner']), rateLimit(60000, 20), handleFeedbackDiscard);
app.post('/api/admin/tenants/:tenantSlug/feedback/links/:suggestionId/test', requireTenantAccess(['owner', 'admin']), rateLimit(60000, 20), handleFeedbackPublicTest);
app.post('/api/v1/suggestions/:suggestionId/public-test', requireApiKey(['suggestions:status']), rateLimitByApiKey(60000, 60), handleApiPublicTest);

// Teilen-Link (RL-033): ein Board eines privaten Workspaces, nur lesend. Der
// Token steht nur einmal in der Antwort aufs Erzeugen, die Datenbank kennt nur
// seinen Hash. Die App loggt ihn nicht; als Teil der Adresse steht er aber in
// den Zugriffslogs des Hosters.
const SHARE_ONLY_PRIVATE = 'Teilen-Links gibt es nur in privaten Workspaces.';
const SHARE_LINK_FAILED = 'Der Teilen-Link ließ sich nicht ändern.';

function shareEnabled(tenant) {
  return usePostgres() && tenant.status === 'private';
}

// Das Board muss zum Workspace gehören, sonst kennt der Pfad es nicht.
async function findShareBoard(tenant, appId) {
  const board = await repos.apps.findById(String(appId));
  return board && board.tenantId === tenant.id ? board : null;
}

app.get('/api/admin/tenants/:tenantSlug/share-links', requireTenantAccess(), async (req, res) => {
  try {
    if (!shareEnabled(req.adminTenant)) return res.status(409).json({ error: SHARE_ONLY_PRIVATE });
    res.json({ links: await repos.boardShareLinks.listByTenant(req.adminTenant.id) });
  } catch (error) {
    console.error('Error reading share links:', error.message);
    res.status(500).json({ error: 'Failed to read share links' });
  }
});

// Erzeugen und Ersetzen sind derselbe Schritt: Der neue Link macht den alten
// ungültig. Der Klartext steht nur in dieser Antwort.
app.put('/api/admin/tenants/:tenantSlug/apps/:appId/share-link', requireTenantAccess(['owner', 'admin']), rateLimit(60000, 10, new Map()), async (req, res) => {
  try {
    const tenant = req.adminTenant;
    if (!shareEnabled(tenant)) return res.status(409).json({ error: SHARE_ONLY_PRIVATE });
    if (!(await findShareBoard(tenant, req.params.appId))) return res.status(404).json({ error: 'Board not found' });

    const token = buildInviteToken();
    const saved = await repos.boardShareLinks.replace({
      appId: String(req.params.appId),
      tenantId: tenant.id,
      tokenHash: buildInviteTokenHash(token),
      createdBy: req.tenantAuth.user?.id || null,
    });
    if (!saved) return res.status(404).json({ error: 'Board not found' });

    res.setHeader('Cache-Control', 'no-store');
    res.json({ path: `/t/${token}`, sharedSince: saved.sharedSince, token });
  } catch (error) {
    console.error('Error creating share link:', error.message);
    res.status(500).json({ error: SHARE_LINK_FAILED });
  }
});

app.delete('/api/admin/tenants/:tenantSlug/apps/:appId/share-link', requireTenantAccess(['owner', 'admin']), rateLimit(60000, 10, new Map()), async (req, res) => {
  try {
    const tenant = req.adminTenant;
    if (!shareEnabled(tenant)) return res.status(409).json({ error: SHARE_ONLY_PRIVATE });
    if (!(await findShareBoard(tenant, req.params.appId))) return res.status(404).json({ error: 'Board not found' });

    await repos.boardShareLinks.remove(String(req.params.appId), tenant.id);
    res.json({ removed: true });
  } catch (error) {
    console.error('Error removing share link:', error.message);
    res.status(500).json({ error: SHARE_LINK_FAILED });
  }
});

// Öffentlich, allein über den Token aufgelöst. Falsch, ersetzt, beendet,
// falsch geformt, gesperrter Workspace oder Firestore: dieselbe Antwort.
// Die Header stehen vor dem Limit, damit auch die 429 nichts im Cache lässt.
const sharedReadLimit = rateLimit(60000, 60, new Map());
app.get('/api/shared/:token', (req, res, next) => { applyShareHeaders(res); next(); }, sharedReadLimit, async (req, res) => {
  const notFound = () => res.status(404).json({ error: 'Not found' });
  try {
    if (!usePostgres() || !isShareToken(req.params.token)) return notFound();
    const shared = await repos.boardShareLinks.readByTokenHash(buildInviteTokenHash(req.params.token));
    if (!shared) return notFound();
    res.json(buildSharedBoard(shared));
  } catch (error) {
    console.error('Error reading shared board:', error.message);
    res.status(500).json({ error: 'Failed to read shared board' });
  }
});

// Die Seite selbst kennt den Token nur aus der Adresse und holt die Daten über
// die Route darüber; sie liefert deshalb für jeden Token dieselbe Hülle.
app.get('/t/:token', (req, res) => {
  applySharePageHeaders(res);
  res.sendFile(path.join(__dirname, '../public/t.html'), { headers: { 'Cache-Control': 'no-store' } });
});

// SPA-Fallback: pfad-basierte Board-URLs (/{tenant}/{board}/{view}) auf die
// öffentliche Shell mappen. Läuft NACH allen API-Routen und express.static,
// lässt /api/*, statische Assets und reservierte Seiten unangetastet.
app.get('*', (req, res, next) => {
  if (!shouldServeAppShell(req.method, req.path)) {
    return next();
  }
  return sendBoardShell(req, res);
});

// Lokale Entwicklung und Stripe-CLI-Webhook-Tests. Vercel importiert nur das
// Express-App-Objekt; deshalb darf der Listener dort nicht automatisch starten.
if (require.main === module) {
  const port = Number(process.env.PORT || 3000);
  app.listen(port, () => {
    console.log(`Roadlight läuft auf http://localhost:${port}`);
  });
}

// For Vercel serverless functions
module.exports = app;
