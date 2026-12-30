import 'dotenv/config';
import express from 'express';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import compression from 'compression';
import { GoogleGenAI } from '@google/genai';
import {
  INITIAL_SKUS,
  INITIAL_LOCATIONS,
  INITIAL_BATCHES,
  INITIAL_ORDERS,
  INITIAL_STOCK_MOVEMENTS,
  INITIAL_AUDIT_LOGS,
  INITIAL_PURCHASE_ORDERS,
  INITIAL_MSSQL_SCHEMA,
  INITIAL_CUSTOMERS,
  INITIAL_FACILITIES,
  INITIAL_ZONES
} from './src/data/initialData';
import { INITIAL_USERS, UserProfile, UserRole, WmsPermission, ADMIN_ROLE, ROLE_DEFINITIONS, ALL_WMS_PERMISSIONS, roleNameProblem } from './src/types/roles';
import { calculateOptimizedPickRoute } from './src/utils/routeOptimizer';
import { Batch, PickOrder, StockMovement, ProductSKU, Location, AuditLogEntry, PurchaseOrder, CustomerProfile, WarehouseFacility, StorageZone } from './src/types/wms';
import { Persistence, MemoryStore, SqlServerStore, connectWithRetry, sqlConfigFromEnv, Store } from './server/store';
import { SHOW_BIN_LOCATIONS, UNASSIGNED_BIN_ID, UNASSIGNED_BIN_ZONE, resolveBinId } from './src/config/binLocations';
import {
  hashPassword,
  verifyPassword,
  passwordProblem,
  signToken,
  verifyToken,
  throttleCheck,
  throttleFail,
  throttleClear,
  requiredPermissions,
  isAllowed,
  defaultRolePermissions,
  renameOldRoles,
  RolePermissions
} from './server/auth';
import {
  AGENT_TOOLS,
  executeAgentTool,
  generateOpenApiSpec,
  AgentContext
} from './server/agent';

const app = express();
const rawServerPort = process.env.PORT ? Number(process.env.PORT) : NaN;
const PORT = Number.isFinite(rawServerPort) && rawServerPort > 0 ? rawServerPort : 3000;
const TOKEN_HOURS = Number(process.env.SESSION_HOURS || 12);

/** A user as stored in the database (includes the password hash, which is never sent to clients). */
type StoredUser = UserProfile & { passwordHash?: string; disabled?: boolean };

// In-memory working copy of the database. Every change is written to the database
// before the response is sent (see the request pipeline below).
let skusState: ProductSKU[] = [];
let locationsState: Location[] = [];
let batchesState: Batch[] = [];
let ordersState: PickOrder[] = [];
let stockMovementsState: StockMovement[] = [];
let auditLogsState: AuditLogEntry[] = [];
let purchaseOrdersState: PurchaseOrder[] = [];
let usersState: StoredUser[] = [];
let customersState: CustomerProfile[] = [];
let facilitiesState: WarehouseFacility[] = [];
let zonesState: StorageZone[] = [];
let deletedCategoriesState: string[] = [];
let rolePermsState: RolePermissions = defaultRolePermissions();
// Admin tick: when true, stock-out actions may take a batch below zero (default: refused).
let allowNegativeStock = false;
let authSecret = '';
let agentApiKey = '';
let mssqlSimulateOffline = false;

let store: Store;
let persistence: Persistence;
let sqlConnectionError: string | null = null;
let configuredSqlServer: { host: string; port: number | string; database: string } | null = null;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** Local server time as 'YYYY-MM-DD HH:mm:ss' (the PC's own timezone, e.g. Malaysia). */
function nowStamp(): string {
  const d = new Date();
  const p = (v: number) => String(v).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

let uidCounter = 0;
/** Short unique id fragment that cannot repeat (time + counter + random). */
function uid(): string {
  uidCounter = (uidCounter + 1) % 1296;
  return (
    Date.now().toString(36).toUpperCase() +
    uidCounter.toString(36).toUpperCase().padStart(2, '0') +
    crypto.randomBytes(2).toString('hex').toUpperCase()
  );
}

/** Readable numeric id like ORD-48213 that is guaranteed not to exist yet. */
/** The facility new lots go to when none is chosen: the first ACTIVE facility (else the first one). */
function defaultFacilityId(): string {
  return (facilitiesState.find((f) => f.status === 'ACTIVE') || facilitiesState[0])?.id || '';
}

/** Find a facility by id, code or name (any case). */
function findFacility(given: unknown): WarehouseFacility | undefined {
  const g = String(given ?? '').trim().toLowerCase();
  if (!g) return undefined;
  return facilitiesState.find((f) => f.id.toLowerCase() === g || f.code.toLowerCase() === g || f.name.toLowerCase() === g);
}

/** Facility for a new lot: the given one if it exists, otherwise the default facility. */
function resolveFacilityId(given?: unknown): string {
  return findFacility(given)?.id || defaultFacilityId();
}

function numId<T extends { id: string }>(prefix: string, existing: T[], key: (row: T) => string | undefined = (r) => r.id): string {
  const taken = new Set(existing.map((r) => key(r)));
  for (let i = 0; i < 50; i++) {
    const candidate = `${prefix}-${Math.floor(10000 + Math.random() * 90000)}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${prefix}-${uid()}`;
}

const isValidDate = (v: any) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) && !Number.isNaN(new Date(v).getTime());
const todayStr = () => nowStamp().slice(0, 10);
/** True when the best-before date is before today (expired stock is never shipped). */
const isExpired = (bbd: string) => isValidDate(bbd) && bbd.slice(0, 10) < todayStr();

function publicUser(u: StoredUser): UserProfile {
  const { passwordHash, disabled, ...rest } = u as any;
  return rest as UserProfile;
}


// --- stock helpers -----------------------------------------------------------
const itemRequested = (i: any): number => Number(i.orderQtyCtn ?? i.requestedQty ?? 0);
const itemFulfilled = (i: any): number => Number(i.fulfillmentQty ?? i.pickedQty ?? 0);
const isPositive = (v: any): boolean => (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '')) && Number.isFinite(Number(v)) && Number(v) > 0;

/** Batches that may be shipped, earliest best-before first (FEFO). Never quarantined, recalled or expired. */
function fefoBatches(sku: string): Batch[] {
  return batchesState
    .filter((b) => b.sku === sku && b.status === 'ACTIVE' && b.quantityOnHand > 0 && !isExpired(b.bestBeforeDate))
    .sort((a, b) => new Date(a.bestBeforeDate).getTime() - new Date(b.bestBeforeDate).getTime());
}

function recalcOrderTotals(order: PickOrder) {
  let ordered = 0;
  let allocated = 0;
  let fulfilled = 0;
  order.items.forEach((item) => {
    ordered += itemRequested(item);
    allocated += Number(item.allocateQty ?? 0);
    fulfilled += itemFulfilled(item);
  });
  order.totalOrderCtn = ordered;
  order.totalAllocatedCtn = allocated;
  order.totalFulfilledCtn = fulfilled;
  order.totalOutstandingCtn = Math.max(0, ordered - fulfilled);
}

/** Stock reserved for OTHER open orders for this SKU (not yet picked). */
function reservedByOthers(sku: string, exceptOrderId: string): number {
  let total = 0;
  ordersState.forEach((o) => {
    if (o.id === exceptOrderId) return;
    if (o.status === 'CANCELLED' || o.status === 'COMPLETED' || o.status === 'DONE') return;
    o.items.forEach((i) => {
      if (i.sku !== sku) return;
      total += Math.max(0, Number(i.allocateQty ?? i.requestedQty ?? 0) - itemFulfilled(i));
    });
  });
  return total;
}

/** Shippable stock for a SKU that is not already reserved for other open orders. */
function freeStockFor(sku: string, exceptOrderId: string): number {
  const onHand = fefoBatches(sku).reduce((sum, b) => sum + b.quantityOnHand, 0);
  return Math.max(0, onHand - reservedByOthers(sku, exceptOrderId));
}

function newMovement(m: Omit<StockMovement, 'id' | 'timestamp'>): StockMovement {
  return { id: `LOG-${uid()}`, timestamp: nowStamp(), ...m };
}

function stateForPersistence() {
  return {
    skus: skusState,
    locations: locationsState,
    batches: batchesState,
    orders: ordersState,
    stockMovements: stockMovementsState,
    auditLogs: auditLogsState,
    purchaseOrders: purchaseOrdersState,
    users: usersState,
    customers: customersState,
    facilities: facilitiesState,
    zones: zonesState
  };
}

function currentMeta(): Record<string, string> {
  return {
    deletedCategories: JSON.stringify(deletedCategoriesState),
    rolePermissions: JSON.stringify(rolePermsState),
    allowNegativeStock: JSON.stringify(allowNegativeStock),
    agentApiKey: agentApiKey
  };
}

function applyLoaded(s: any) {
  skusState = s.skus;
  locationsState = s.locations;
  batchesState = s.batches;
  ordersState = s.orders;
  stockMovementsState = s.stockMovements;
  auditLogsState = s.auditLogs;
  purchaseOrdersState = s.purchaseOrders;
  usersState = s.users;
  customersState = s.customers;
  facilitiesState = s.facilities;
  zonesState = s.zones;
}

async function reloadFromDb() {
  const loaded = await persistence.loadAll();
  applyLoaded(loaded);
  const dc = await persistence.getMeta('deletedCategories');
  deletedCategoriesState = dc ? JSON.parse(dc) : [];
  const rp = await persistence.getMeta('rolePermissions');
  // The saved list is the full list of roles (an Admin can add and delete roles), so it is not merged
  // with the standard roles. Admin always exists.
  rolePermsState = rp ? JSON.parse(rp) : defaultRolePermissions();
  if (!rolePermsState[ADMIN_ROLE]) rolePermsState = { [ADMIN_ROLE]: [...ROLE_DEFINITIONS[ADMIN_ROLE].permissions], ...rolePermsState };
  const an = await persistence.getMeta('allowNegativeStock');
  allowNegativeStock = an ? JSON.parse(an) === true : false;
  const ak = await persistence.getMeta('agentApiKey');
  if (ak) agentApiKey = ak;
  if (dc) persistence.setSavedMeta('deletedCategories', dc);
  if (rp) persistence.setSavedMeta('rolePermissions', rp);
  if (an) persistence.setSavedMeta('allowNegativeStock', an);
  if (ak) persistence.setSavedMeta('agentApiKey', ak);
}

// ---------------------------------------------------------------------------
// Start-up: connect to the database, load data, first-run seeding
// ---------------------------------------------------------------------------
async function initialize() {
  const kind = (process.env.WMS_STORE || 'mssql').toLowerCase();
  if (kind === 'memory') {
    console.warn('[WMS] Using the in-memory store (data is lost on restart). For testing only.');
    store = new MemoryStore();
    await store.init();
  } else {
    const cfg = sqlConfigFromEnv(process.env);
    configuredSqlServer = {
      host: cfg.server,
      port: cfg.port,
      database: cfg.database
    };
    if (process.env.NODE_ENV === 'production') {
      // Live service: never run on temporary memory, because anything entered would be lost.
      // After a PC restart SQL Server can need a minute or more, so wait for it.
      if (!cfg.user || !cfg.password) throw new Error('MSSQL_USER and MSSQL_PASSWORD must be set in .env');
      console.log(`[WMS] Connecting to SQL Server ${cfg.server}${cfg.instanceName ? '\\' + cfg.instanceName : ':' + cfg.port}, database ${cfg.database} ...`);
      store = await connectWithRetry(() => new SqlServerStore(cfg));
      console.log(`[WMS] Connected to SQL Server at ${cfg.server}:${cfg.port}`);
    } else if (!cfg.user || !cfg.password) {
      sqlConnectionError = 'MSSQL_USER and MSSQL_PASSWORD are not fully configured';
      console.warn(`[WMS] ${sqlConnectionError}. Starting with in-memory store fallback.`);
      store = new MemoryStore();
      await store.init();
    } else {
      console.log(`[WMS] Connecting to SQL Server ${cfg.server}${cfg.instanceName ? '\\' + cfg.instanceName : ':' + cfg.port}, database ${cfg.database} ...`);
      try {
        const sqlStore = new SqlServerStore(cfg);
        await sqlStore.init();
        store = sqlStore;
        sqlConnectionError = null;
        console.log(`[WMS] Connected to SQL Server at ${cfg.server}:${cfg.port}`);
      } catch (err: any) {
        sqlConnectionError = err?.message || String(err);
        console.warn(`[WMS] SQL Server connection failed (${sqlConnectionError}).`);
        console.warn('[WMS] Falling back to in-memory store so the web service remains online and healthy.');
        store = new MemoryStore();
        await store.init();
      }
    }
  }
  persistence = new Persistence(store);
  await reloadFromDb();

  // One-time rename of the standard roles (2026-12): Warehouse Manager -> Warehouse, Picker -> QA,
  // Receiver -> Operation. Done once only (flag "rolesRenamed"), so a role an Admin later creates
  // with an old name is never touched.
  const meta: Record<string, string> = {};
  if (!(await persistence.getMeta('rolesRenamed'))) {
    const renamed = renameOldRoles(rolePermsState, usersState);
    rolePermsState = renamed.perms;
    const renamedUsers = renamed.renamedUsers;
    meta.rolesRenamed = '1';
    if (renamedUsers > 0) console.log(`[WMS] Renamed roles (Warehouse Manager -> Warehouse, Picker -> QA, Receiver -> Operation) for ${renamedUsers} user(s).`);
  }

  // Secret used to sign login tokens: from .env, otherwise generated once and kept in the database.
  authSecret = process.env.AUTH_SECRET || (await persistence.getMeta('authSecret')) || '';
  if (!authSecret) {
    authSecret = crypto.randomBytes(48).toString('base64url');
    meta.authSecret = authSecret;
  }

  // AI Agent API Access Key (configured in env, database, or generated)
  if (!agentApiKey) {
    agentApiKey = process.env.AGENT_API_KEY || (await persistence.getMeta('agentApiKey')) || '';
  }
  if (!agentApiKey) {
    agentApiKey = `wms_live_${crypto.randomBytes(20).toString('hex')}`;
    meta.agentApiKey = agentApiKey;
  }

  // First run: load starter data once.
  const seeded = await persistence.getMeta('seeded');
  if (!seeded) {
    const mode = (process.env.SEED_MODE || (process.env.NODE_ENV === 'production' ? 'master' : 'demo')).toLowerCase(); // master | demo | none
    if (mode !== 'none') {
      if (skusState.length === 0) skusState = INITIAL_SKUS.map((x) => ({ ...x }));
      if (locationsState.length === 0) locationsState = INITIAL_LOCATIONS.map((x) => ({ ...x }));
      if (zonesState.length === 0) zonesState = INITIAL_ZONES.map((x) => ({ ...x }));
      if (facilitiesState.length === 0) facilitiesState = INITIAL_FACILITIES.map((x) => ({ ...x }));
      if (customersState.length === 0) customersState = INITIAL_CUSTOMERS.map((x) => ({ ...x }));
      if (mode === 'demo') {
        batchesState = batchesState.length ? batchesState : INITIAL_BATCHES.map((x) => ({ ...x }));
        ordersState = ordersState.length ? ordersState : JSON.parse(JSON.stringify(INITIAL_ORDERS));
        stockMovementsState = stockMovementsState.length ? stockMovementsState : INITIAL_STOCK_MOVEMENTS.map((x) => ({ ...x }));
        auditLogsState = auditLogsState.length ? auditLogsState : INITIAL_AUDIT_LOGS.map((x) => ({ ...x }));
        purchaseOrdersState = purchaseOrdersState.length ? purchaseOrdersState : INITIAL_PURCHASE_ORDERS.map((x) => ({ ...x }));
        const demoPw = process.env.DEMO_USER_PASSWORD || 'Demo12345!';
        INITIAL_USERS.forEach((u) => {
          if (!usersState.some((x) => x.id === u.id)) usersState.push({ ...u, passwordHash: hashPassword(demoPw) });
        });
        console.log(`[WMS] Demo data loaded. Demo users (${INITIAL_USERS.map((u) => u.email).join(', ')}) have password: ${demoPw}`);
      }
    }
    meta.seeded = mode;
  }

  // Ensure demo accounts exist in development environments so all roles can be tested
  if (process.env.NODE_ENV !== 'production') {
    const demoPw = process.env.DEMO_USER_PASSWORD || 'Demo12345!';
    INITIAL_USERS.forEach((u) => {
      const existing = usersState.find((x) => x.id === u.id || x.email.toLowerCase() === u.email.toLowerCase());
      if (!existing) {
        usersState.push({ ...u, passwordHash: hashPassword(demoPw) });
      } else if (!existing.passwordHash) {
        existing.passwordHash = hashPassword(demoPw);
      }
    });
  }

  // First run or dev: create the administrator account.
  const adminEmail = (process.env.ADMIN_EMAIL || 'admin@mayralab.local').trim();
  const adminPw = process.env.ADMIN_PASSWORD || 'Admin12345!';
  const existingAdmin = usersState.find((u) => u.email.toLowerCase() === adminEmail.toLowerCase() || u.id === 'USR-ADMIN');

  if (!existingAdmin) {
    usersState.push({
      id: 'USR-ADMIN',
      name: 'System Administrator',
      email: adminEmail,
      role: 'Admin',
      department: 'Management',
      shift: 'Any',
      badgeCode: 'BDG-ADMIN',
      passwordHash: hashPassword(adminPw)
    });
    console.log('================================================================');
    console.log(' Administrator account ready:');
    console.log(`   Login:    ${adminEmail}`);
    console.log(`   Password: ${adminPw}`);
    console.log('================================================================');
  } else if (!process.env.ADMIN_PASSWORD && process.env.NODE_ENV !== 'production') {
    existingAdmin.passwordHash = hashPassword('Admin12345!');
  }

  // While bin locations are hidden, make sure the placeholder bin exists so stock in bin "0"
  // still belongs to a storage zone (dashboards, heatmap and pick routes look up the zone through the bin).
  if (!SHOW_BIN_LOCATIONS && !locationsState.some((l) => l.id === UNASSIGNED_BIN_ID)) {
    locationsState.push({
      id: UNASSIGNED_BIN_ID,
      aisle: '-',
      rack: 0,
      shelf: 0,
      bin: '0',
      zone: UNASSIGNED_BIN_ZONE,
      gridX: 0,
      gridY: 13,
      capacityKg: 1000000,
      currentKg: 0
    } as Location);
    console.log(`[WMS] Bin locations are hidden: created placeholder bin "${UNASSIGNED_BIN_ID}" in zone ${UNASSIGNED_BIN_ZONE}.`);
  }

  // Every lot belongs to a facility. Lots from before facilities were used (or whose facility
  // was removed) go to the default facility.
  const fallbackFacility = defaultFacilityId();
  if (fallbackFacility) {
    let moved = 0;
    batchesState.forEach((b) => {
      if (!b.facilityId || !facilitiesState.some((f) => f.id === b.facilityId)) {
        b.facilityId = fallbackFacility;
        moved++;
      }
    });
    if (moved > 0) console.log(`[WMS] Put ${moved} lot(s) without a facility into facility ${fallbackFacility}.`);
  }

  await persistence.commit(stateForPersistence() as any, { ...currentMeta(), ...meta });
  for (const [k, v] of Object.entries(meta)) persistence.setSavedMeta(k, v);
}

// ---------------------------------------------------------------------------
// Request pipeline:  CORS -> sign-in check -> one-at-a-time lock -> handler
//                    -> write changes to the database -> send the response
// ---------------------------------------------------------------------------
app.use((req, res, next) => {
  // The desktop app is served from file:// and signs in with a bearer token (no cookies),
  // so any origin may call the API; the token is what protects it.
  res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*');
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
app.use(compression());
app.use(express.json({ limit: '10mb' }));

let lockTail: Promise<void> = Promise.resolve();
function acquireLock(): Promise<() => void> {
  let release!: () => void;
  const mine = new Promise<void>((r) => (release = r));
  const prev = lockTail;
  lockTail = lockTail.then(() => mine);
  return prev.then(() => release);
}

const ALLOWED_WHILE_PASSWORD_CHANGE = new Set(['GET /api/auth/me', 'POST /api/auth/change-password', 'POST /api/audit-logs']);

const PUBLIC_API = new Set([
  'GET /api/health',
  'GET /api/mssql/ping',
  'POST /api/mssql/toggle-simulate-offline',
  'POST /api/auth/login',
  'GET /api/agent/v1/openapi.json',
  'GET /api/agent/v1/tools',
  'POST /api/local/reset-password' // checked in the handler: this PC only + key file
]);

app.use('/api', async (req, res, next) => {
  const full = `${req.method} /api${req.path}`.replace(/\/$/, '');
  const isPublic = PUBLIC_API.has(full);

  if (!isPublic) {
    const header = String(req.headers.authorization || '').trim();
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    const apiKeyHeader = String(req.headers['x-api-key'] || '').trim();

    let user: StoredUser | undefined;

    // Check if authenticating via AI Agent API Key
    if (agentApiKey && (apiKeyHeader === agentApiKey || token === agentApiKey)) {
      user = {
        id: 'USR-AI-AGENT',
        name: 'Apex AI Agent',
        email: 'ai-agent@mayralab.local',
        role: 'Admin',
        department: 'Autonomous Systems',
        shift: '24/7 Automation',
        badgeCode: 'BDG-AGENT'
      };
      (req as any).isAgent = true;
    } else {
      const payload = token ? verifyToken(token, authSecret) : null;
      user = payload ? usersState.find((u) => u.id === payload.uid && !u.disabled) : undefined;
    }

    if (!user) {
      return res.status(401).json({ error: 'Please sign in or provide a valid X-API-Key.', code: 'AUTH_REQUIRED' });
    }
    const need = requiredPermissions(req.method, `/api${req.path}`.replace(/\/$/, ''));
    if (!isAllowed(user.role, need, rolePermsState)) {
      return res.status(403).json({ error: `Your role (${user.role}) is not allowed to do this.` });
    }
    // AI Agent API: only the Admin role when signed in (external agents use the X-API-Key instead).
    if (full.split(' ')[1].startsWith('/api/agent/') && !(req as any).isAgent && user.role !== ADMIN_ROLE) {
      return res.status(403).json({ error: 'Only an Admin can use the AI Agent API page.' });
    }
    (req as any).user = user;

    // Temporary password (set by an Admin or the reset command): until the person chooses their own,
    // they may only see who they are, change the password, and write the sign-out audit entry.
    if (user.mustChangePassword && !(req as any).isAgent && !ALLOWED_WHILE_PASSWORD_CHANGE.has(full)) {
      return res.status(403).json({ error: 'Choose a new password first.', code: 'PASSWORD_CHANGE_REQUIRED' });
    }
  }

  if (
    full === 'GET /api/health' ||
    full === 'GET /api/mssql/ping' ||
    full === 'POST /api/mssql/toggle-simulate-offline' ||
    full === 'GET /api/agent/v1/openapi.json' ||
    full === 'GET /api/agent/v1/tools'
  ) return next();

  // Everything else runs one request at a time, so two computers can never change
  // the same stock at the same moment.
  const release = await acquireLock();
  let released = false;
  const done = () => {
    if (!released) {
      released = true;
      release();
    }
  };
  res.on('close', done);

  const firstAuditBefore = auditLogsState[0]?.id;
  const origJson = res.json.bind(res);
  let sent = false;
  (res as any).json = (body: any) => {
    if (sent) return res;
    sent = true;
    (async () => {
      try {
        if (res.statusCode >= 400 && !res.locals.keepChanges) {
          // The request failed: throw away any half-finished changes.
          const dirtyState = await persistenceIsDirty();
          if (dirtyState) await reloadFromDb();
        } else {
          // Tag new audit entries with the signed-in user and their network address.
          const u = (req as any).user as StoredUser | undefined;
          for (const a of auditLogsState) {
            if (a.id === firstAuditBefore) break;
            if (u && !res.locals.keepAuditUser) {
              a.userId = u.id;
              a.userName = u.name;
              a.userRole = u.role;
            }
            a.ipAddress = String(req.ip || '').replace('::ffff:', '');
          }
          await persistence.commit(stateForPersistence() as any, currentMeta());
        }
        origJson(body);
      } catch (err: any) {
        console.error('[WMS] Database write failed:', err?.message || err);
        try {
          await reloadFromDb();
        } catch (e: any) {
          console.error('[WMS] Reload after failure also failed:', e?.message || e);
        }
        res.status(503);
        origJson({ error: 'The database could not save this change. Nothing was changed. Please try again.' });
      } finally {
        done();
      }
    })();
    return res;
  };
  next();
});

async function persistenceIsDirty(): Promise<boolean> {
  try {
    return await persistence.hasChanges(stateForPersistence() as any, currentMeta());
  } catch {
    return true;
  }
}

// Lazy Gemini AI Client initialization
function getGenAIClient() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build'
      }
    }
  });
}

// ==========================================
// SIGN-IN & PERMISSIONS
// ==========================================

// POST /api/auth/login - sign in with e-mail (or badge code) + password
app.post('/api/auth/login', (req, res) => {
  const { email, password } = req.body || {};
  const ident = String(email || '').trim().toLowerCase();
  if (!ident || typeof password !== 'string' || !password) {
    return res.status(400).json({ error: 'Enter your e-mail and password.' });
  }

  const throttleKey = `${ident}|${req.ip}`;
  const wait = throttleCheck(throttleKey);
  if (wait > 0) {
    return res.status(429).json({ error: `Too many wrong passwords. Try again in ${wait} seconds.` });
  }

  const user = usersState.find((u) => !u.disabled && (u.email.toLowerCase() === ident || (u.badgeCode || '').toLowerCase() === ident));
  // Always run the hash check so timing does not reveal whether the account exists.
  const ok = verifyPassword(password, user?.passwordHash ?? hashPassword('x'));
  if (!user || !ok) {
    throttleFail(throttleKey);
    auditLogsState.unshift({
      id: `AUD-${uid()}`,
      timestamp: nowStamp(),
      userId: user?.id || 'UNKNOWN',
      userName: user?.name || ident,
      userRole: user?.role || '',
      actionCategory: 'SYSTEM',
      actionType: 'LOGIN_FAILED',
      targetEntity: ident,
      details: `Failed sign-in attempt for '${ident}'.`,
      severity: 'WARNING',
      ipAddress: String(req.ip || '').replace('::ffff:', '')
    });
    res.locals.keepChanges = true; // still record the failed attempt in the audit log
    return res.status(401).json({ error: 'Wrong e-mail or password.' });
  }

  throttleClear(throttleKey);
  const token = signToken({ uid: user.id, exp: Math.floor(Date.now() / 1000) + TOKEN_HOURS * 3600 }, authSecret);
  auditLogsState.unshift({
    id: `AUD-${uid()}`,
    timestamp: nowStamp(),
    userId: user.id,
    userName: user.name,
    userRole: user.role,
    actionCategory: 'SYSTEM',
    actionType: 'USER_LOGIN',
    targetEntity: `User ${user.name}`,
    details: `${user.name} (${user.role}) signed in.`,
    severity: 'INFO',
    ipAddress: String(req.ip || '').replace('::ffff:', '')
  });
  res.json({ token, user: publicUser(user), rolePermissions: rolePermsState });
});

// GET /api/auth/me - who am I (also used to check a saved token is still valid)
app.get('/api/auth/me', (req, res) => {
  res.json({ user: publicUser((req as any).user), rolePermissions: rolePermsState });
});

// POST /api/auth/change-password - change my own password
app.post('/api/auth/change-password', (req, res) => {
  const me = (req as any).user as StoredUser;
  const { currentPassword, newPassword } = req.body || {};
  if (!verifyPassword(String(currentPassword || ''), me.passwordHash)) {
    return res.status(400).json({ error: 'Current password is wrong.' });
  }
  const problem = passwordProblem(newPassword);
  if (problem) return res.status(400).json({ error: problem });
  if (newPassword === currentPassword) return res.status(400).json({ error: 'Choose a password that is different from the current one.' });
  me.passwordHash = hashPassword(newPassword);
  me.mustChangePassword = false;
  auditLogsState.unshift({
    id: `AUD-${uid()}`,
    timestamp: nowStamp(),
    userId: me.id,
    userName: me.name,
    userRole: me.role,
    actionCategory: 'ROLE_MANAGEMENT',
    actionType: 'PASSWORD_CHANGED',
    targetEntity: me.name,
    details: `${me.name} changed their own password.`,
    severity: 'INFO'
  });
  res.json({ success: true });
});

// GET/PUT /api/settings - warehouse-wide switches (only an Admin may change them)
app.get('/api/settings', (req, res) => {
  res.json({ allowNegativeStock });
});
app.put('/api/settings', (req, res) => {
  const me = (req as any).user as StoredUser;
  if (me.role !== 'Admin') {
    return res.status(403).json({ error: 'Only an Admin can change warehouse settings.' });
  }
  const { allowNegativeStock: next } = req.body || {};
  if (typeof next !== 'boolean') {
    return res.status(400).json({ error: 'allowNegativeStock must be true or false.' });
  }
  if (next !== allowNegativeStock) {
    allowNegativeStock = next;
    auditLogsState.unshift({
      id: `AUD-${uid()}`,
      timestamp: nowStamp(),
      userId: me.id,
      userName: me.name,
      userRole: me.role,
      actionCategory: 'SYSTEM',
      actionType: 'NEGATIVE_STOCK_SETTING',
      targetEntity: 'Warehouse settings',
      details: next
        ? 'Negative stock ALLOWED: stock-outs may now take a batch below zero.'
        : 'Negative stock NOT allowed: stock-outs are refused when a batch has too little stock.',
      severity: next ? 'WARNING' : 'INFO',
      ipAddress: String(req.ip || '').replace('::ffff:', '')
    } as AuditLogEntry);
  }
  res.json({ allowNegativeStock });
});

// GET/PUT /api/role-permissions - which role may do what (shared by all computers)
app.get('/api/role-permissions', (req, res) => {
  res.json(rolePermsState);
});
app.put('/api/role-permissions', (req, res) => {
  // Only the Admin role may change the Role Permissions Matrix (not just anyone with "settings:manage").
  if ((req as any).user?.role !== ADMIN_ROLE) {
    return res.status(403).json({ error: 'Only an Admin can change role permissions.' });
  }
  const incoming = req.body as RolePermissions;
  const valid = ALL_WMS_PERMISSIONS;
  const roles: UserRole[] = Object.keys(rolePermsState);
  const next = {} as RolePermissions;
  for (const r of roles) {
    const list = incoming?.[r];
    if (!Array.isArray(list) || list.some((p) => !valid.includes(p))) {
      return res.status(400).json({ error: `Invalid permission list for role ${r}.` });
    }
    next[r] = [...new Set(list)];
  }
  // The Admin role can never lock itself out of user/permission management.
  for (const must of ['settings:manage', 'inventory:read'] as WmsPermission[]) {
    if (!next.Admin.includes(must)) next.Admin.push(must);
  }
  rolePermsState = next;
  res.json(rolePermsState);
});

// ---------------------------------------------------------------------------
// Add / rename / delete roles (Admin only). Admin itself can't be renamed or deleted.
// ---------------------------------------------------------------------------
function requireAdmin(req: express.Request, res: express.Response): StoredUser | null {
  const me = (req as any).user as StoredUser | undefined;
  if (!me || me.role !== ADMIN_ROLE) {
    res.status(403).json({ error: 'Only an Admin can add, rename or delete roles.' });
    return null;
  }
  return me;
}

/** Name of an existing role that matches ignoring upper/lower case, if any. */
function sameRoleName(name: string, except?: string): string | undefined {
  const lower = name.toLowerCase();
  return Object.keys(rolePermsState).find((r) => r !== except && r.toLowerCase() === lower);
}

function roleAudit(me: StoredUser, actionType: string, target: string, details: string, severity: AuditLogEntry['severity']) {
  auditLogsState.unshift({
    id: `AUD-${uid()}`,
    timestamp: nowStamp(),
    userId: me.id,
    userName: me.name,
    userRole: me.role,
    actionCategory: 'ROLE_MANAGEMENT',
    actionType,
    targetEntity: `Role ${target}`,
    details,
    severity
  } as AuditLogEntry);
}

// POST /api/roles  { name } - add a role. It starts with "View Inventory" only.
app.post('/api/roles', (req, res) => {
  const me = requireAdmin(req, res);
  if (!me) return;
  const problem = roleNameProblem(req.body?.name);
  if (problem) return res.status(400).json({ error: problem });
  const name = String(req.body.name).trim();
  const clash = sameRoleName(name);
  if (clash) return res.status(400).json({ error: `A role named '${clash}' already exists.` });
  rolePermsState = { ...rolePermsState, [name]: ['inventory:read'] };
  roleAudit(me, 'ROLE_CREATED', name, `Admin ${me.name} added role '${name}' (starts with View Inventory only).`, 'WARNING');
  res.json(rolePermsState);
});

// PUT /api/roles/:name  { newName } - rename a role. Users with that role move to the new name.
app.put('/api/roles/:name', (req, res) => {
  const me = requireAdmin(req, res);
  if (!me) return;
  const oldName = req.params.name;
  if (!roleExists(oldName)) return res.status(404).json({ error: `Role '${oldName}' not found.` });
  if (oldName === ADMIN_ROLE) return res.status(400).json({ error: 'The Admin role cannot be renamed.' });
  const problem = roleNameProblem(req.body?.newName);
  if (problem) return res.status(400).json({ error: problem });
  const newName = String(req.body.newName).trim();
  if (newName === oldName) return res.json(rolePermsState);
  const clash = sameRoleName(newName, oldName);
  if (clash) return res.status(400).json({ error: `A role named '${clash}' already exists.` });

  // Rebuild the list so the role keeps its place in the matrix.
  const next: RolePermissions = {};
  for (const [r, perms] of Object.entries(rolePermsState)) next[r === oldName ? newName : r] = perms;
  rolePermsState = next;
  const moved = usersState.filter((u) => u.role === oldName);
  moved.forEach((u) => (u.role = newName));
  roleAudit(me, 'ROLE_RENAMED', newName, `Admin ${me.name} renamed role '${oldName}' to '${newName}' (${moved.length} user(s) moved).`, 'WARNING');
  res.json(rolePermsState);
});

// DELETE /api/roles/:name - delete a role that no user has.
app.delete('/api/roles/:name', (req, res) => {
  const me = requireAdmin(req, res);
  if (!me) return;
  const name = req.params.name;
  if (!roleExists(name)) return res.status(404).json({ error: `Role '${name}' not found.` });
  if (name === ADMIN_ROLE) return res.status(400).json({ error: 'The Admin role cannot be deleted.' });
  const holders = usersState.filter((u) => u.role === name);
  if (holders.length > 0) {
    return res.status(400).json({
      error: `${holders.length} user(s) still have the role '${name}' (${holders.map((u) => u.name).join(', ')}). Give them another role first.`
    });
  }
  const next: RolePermissions = {};
  for (const [r, perms] of Object.entries(rolePermsState)) if (r !== name) next[r] = perms;
  rolePermsState = next;
  roleAudit(me, 'ROLE_DELETED', name, `Admin ${me.name} deleted role '${name}'.`, 'CRITICAL');
  res.json(rolePermsState);
});

// ---------------------------------------------------------------------------
// Password reset from the server PC itself (deploy/windows/reset-password.cjs)
// ---------------------------------------------------------------------------
// For when nobody can sign in as Admin. ApexWMS keeps its data in memory, so the reset must go
// through the running service, never straight into SQL Server. Only accepted when the request
// comes from this same computer AND carries the key that ApexWMS writes to "reset-password.key"
// in its own folder at every start (only people signed in to Windows on the server can read it).
const RESET_KEY_FILE = process.env.RESET_KEY_FILE || path.join(process.cwd(), 'reset-password.key');
const resetKey = crypto.randomBytes(32).toString('hex');

function writeResetKeyFile() {
  try {
    fs.writeFileSync(RESET_KEY_FILE, resetKey, { mode: 0o600 });
  } catch (err: any) {
    console.warn(`[WMS] Could not write ${RESET_KEY_FILE}; the reset-password command will not work: ${err?.message || err}`);
  }
}

function isFromThisComputer(req: express.Request): boolean {
  const addr = String(req.socket.remoteAddress || '');
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

// POST /api/local/reset-password  { login, password }  header X-Reset-Key
app.post('/api/local/reset-password', (req, res) => {
  const given = Buffer.from(String(req.headers['x-reset-key'] || ''));
  const expected = Buffer.from(resetKey);
  if (!isFromThisComputer(req) || given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    return res.status(403).json({ error: 'Run the reset-password command on the server PC itself, in the ApexWMS folder.' });
  }
  const ident = String(req.body?.login || '').trim().toLowerCase();
  const password = req.body?.password;
  const problem = passwordProblem(password);
  if (!ident) return res.status(400).json({ error: 'Give the e-mail (or badge code) of the account.' });
  if (problem) return res.status(400).json({ error: problem });
  const user = usersState.find((u) => u.email.toLowerCase() === ident || (u.badgeCode || '').toLowerCase() === ident);
  if (!user) return res.status(404).json({ error: `No account with e-mail or badge code '${ident}'.` });

  user.passwordHash = hashPassword(password);
  user.mustChangePassword = true;
  auditLogsState.unshift({
    id: `AUD-${uid()}`,
    timestamp: nowStamp(),
    userId: user.id,
    userName: user.name,
    userRole: user.role,
    actionCategory: 'ROLE_MANAGEMENT',
    actionType: 'PASSWORD_RESET_ON_SERVER',
    targetEntity: user.name,
    details: `Password of ${user.name} (${user.email}) was reset with the reset-password command on the server PC. It is temporary: they must choose a new one at sign-in.`,
    severity: 'CRITICAL'
  } as AuditLogEntry);
  res.json({ success: true, name: user.name, email: user.email, role: user.role });
});

// ==========================================
// API ROUTES
// ==========================================

// GET /api/health  (no sign-in needed; used by the desktop app to test the server address)
app.get('/api/health', (req, res) => {
  res.json({
    status: 'online',
    system: 'ApexWMS Service',
    timestamp: new Date().toISOString()
  });
});

// GET /api/customers - List all customer profiles
app.get('/api/customers', (req, res) => {
  res.json(customersState);
});

// POST /api/customers - Create new customer profile
app.post('/api/customers', (req, res) => {
  const { companyName, contactPerson, email, phone, address, customerCode, creditLimit, paymentTerms, preferredZone, notes } = req.body;

  if (!companyName || !companyName.trim()) {
    return res.status(400).json({ error: 'Company Name is required.' });
  }

  const id = numId('CUST', customersState);
  const code = customerCode || `CUST-${companyName.slice(0, 3).toUpperCase()}`;

  const newCustomer: CustomerProfile = {
    id,
    customerCode: code,
    companyName: companyName.trim(),
    contactPerson: contactPerson || 'Purchasing Manager',
    email: email || '',
    phone: phone || '',
    address: address || '',
    creditLimit: Number(creditLimit || 100000),
    paymentTerms: paymentTerms || 'NET 30',
    preferredZone: preferredZone || 'Outbound Express Bay 1',
    status: 'ACTIVE',
    notes: notes || ''
  };

  customersState.unshift(newCustomer);

  const timestampStr = nowStamp();
  auditLogsState.unshift({
    id: `AUD-${uid()}`,
    timestamp: timestampStr,
    userId: 'USR-ADMIN-101',
    userName: 'Sales Operations Manager',
    userRole: 'Admin',
    actionCategory: 'INVENTORY',
    actionType: 'CUSTOMER_CREATED',
    targetEntity: code,
    details: `Created new customer profile: ${companyName} (${code}).`,
    severity: 'INFO'
  });

  res.json({ success: true, customer: newCustomer, customers: customersState });
});

// PUT /api/customers/:id - Update customer profile
app.put('/api/customers/:id', (req, res) => {
  const { id } = req.params;
  const decodedId = decodeURIComponent(id);
  const index = customersState.findIndex((c) => c.id === decodedId || c.customerCode === decodedId || c.id === id || c.customerCode === id);

  if (index === -1) {
    return res.status(404).json({ error: `Customer '${decodedId}' not found.` });
  }

  customersState[index] = {
    ...customersState[index],
    ...req.body
  };

  auditLogsState.unshift({
    id: `LOG-${uid()}`,
    timestamp: nowStamp(),
    userId: 'USR-101',
    userName: 'Operations Lead',
    userRole: 'Admin',
    actionCategory: 'INVENTORY',
    actionType: 'CUSTOMER_UPDATED',
    targetEntity: customersState[index].customerCode,
    details: `Updated customer profile: ${customersState[index].companyName} (${customersState[index].customerCode}).`,
    severity: 'INFO'
  });

  res.json({ success: true, customer: customersState[index], customers: customersState });
});

// DELETE /api/customers/:id - Delete customer profile
app.delete('/api/customers/:id', (req, res) => {
  const { id } = req.params;
  const decodedId = decodeURIComponent(id);
  const index = customersState.findIndex((c) => c.id === decodedId || c.customerCode === decodedId || c.id === id || c.customerCode === id);

  if (index === -1) {
    return res.status(404).json({ error: `Customer '${decodedId}' not found.` });
  }

  const removed = customersState.splice(index, 1)[0];

  auditLogsState.unshift({
    id: `LOG-${uid()}`,
    timestamp: nowStamp(),
    userId: 'USR-101',
    userName: 'Operations Lead',
    userRole: 'Admin',
    actionCategory: 'INVENTORY',
    actionType: 'CUSTOMER_DELETED',
    targetEntity: removed.customerCode,
    details: `Deleted customer profile: ${removed.companyName} (${removed.customerCode}).`,
    severity: 'WARNING'
  });

  res.json({ success: true, deletedId: removed.id, customers: customersState });
});

// GET /api/inventory - Full inventory state
app.get('/api/inventory', (req, res) => {
  // Sync SKUs & Catcher Gourmet Internal Sheet Balance Matrix state with live database batches and stock movements
  syncInventoryAndMatrixState();

  // Enrich batches with location details & expiry status
  const now = new Date().getTime();
  const enrichedBatches = batchesState.map((batch) => {
    const bbdTime = new Date(batch.bestBeforeDate).getTime();
    const daysUntilExpiry = Math.ceil((bbdTime - now) / (1000 * 3600 * 24));

    let expiryAlert: 'HEALTHY' | 'EXPIRING_SOON' | 'CRITICAL' | 'EXPIRED' = 'HEALTHY';
    if (daysUntilExpiry < 0) {
      expiryAlert = 'EXPIRED';
    } else if (daysUntilExpiry <= 14) {
      expiryAlert = 'CRITICAL';
    } else if (daysUntilExpiry <= 30) {
      expiryAlert = 'EXPIRING_SOON';
    }

    const loc = locationsState.find((l) => l.id === batch.locationId);

    return {
      ...batch,
      daysUntilExpiry,
      expiryAlert,
      locationDetails: loc
    };
  });

  res.json({
    skus: skusState,
    locations: locationsState,
    batches: enrichedBatches,
    stockMovements: stockMovementsState,
    facilities: facilitiesState,
    zones: zonesState
  });
});

// POST /api/inventory/lot-facility  { batchId, facilityId } - move a whole lot to another facility
app.post('/api/inventory/lot-facility', (req, res) => {
  const me = (req as any).user as StoredUser;
  const batch = batchesState.find((b) => b.id === req.body?.batchId);
  if (!batch) return res.status(404).json({ error: 'Lot not found.' });
  const target = findFacility(req.body?.facilityId);
  if (!target) return res.status(400).json({ error: `Facility '${req.body?.facilityId ?? ''}' not found.` });
  const from = facilitiesState.find((f) => f.id === batch.facilityId);
  if (batch.facilityId === target.id) return res.json({ success: true, batch });
  batch.facilityId = target.id;
  stockMovementsState.unshift(newMovement({
    type: 'TRANSFER',
    sku: batch.sku,
    itemName: batch.itemName,
    batchNo: batch.batchNo,
    fromLocation: from ? from.code : '-',
    toLocation: target.code,
    quantity: batch.quantityOnHand,
    operator: me.name,
    referenceDoc: 'Facility change'
  }));
  auditLogsState.unshift({
    id: `AUD-${uid()}`,
    timestamp: nowStamp(),
    userId: me.id,
    userName: me.name,
    userRole: me.role,
    actionCategory: 'INVENTORY',
    actionType: 'LOT_FACILITY_CHANGED',
    targetEntity: `${batch.sku} / ${batch.batchNo}`,
    details: `Moved lot ${batch.batchNo} (${batch.quantityOnHand} on hand) from ${from ? from.name : 'no facility'} to ${target.name}.`,
    severity: 'INFO'
  });
  res.json({ success: true, batch });
});

// POST /api/inventory/receive - Inbound stock receiving with Batch No & Best Before Date
app.post('/api/inventory/receive', (req, res) => {
  const { sku, batchNo, manufactureDate, bestBeforeDate, supplier, quantity, unitCost, category } = req.body;
  // While bin locations are hidden, every receipt goes to the placeholder bin (see src/config/binLocations.ts).
  const locationId = resolveBinId(req.body.locationId);

  if (!sku || !batchNo || !bestBeforeDate || !locationId || quantity === undefined || quantity === null || quantity === '') {
    return res.status(400).json({ error: 'Missing required fields: sku, batchNo, bestBeforeDate, locationId, quantity' });
  }
  if (!isPositive(quantity)) {
    return res.status(400).json({ error: 'Quantity must be a number greater than 0.' });
  }
  if (!isValidDate(bestBeforeDate)) {
    return res.status(400).json({ error: 'Best-before date is not a valid date (use YYYY-MM-DD).' });
  }
  if (manufactureDate && !isValidDate(manufactureDate)) {
    return res.status(400).json({ error: 'Manufacture date is not a valid date (use YYYY-MM-DD).' });
  }

  const skuObj = skusState.find((s) => s.sku === sku);
  if (!skuObj) {
    return res.status(404).json({ error: `SKU ${sku} not found.` });
  }
  if (req.body.facilityId && !findFacility(req.body.facilityId)) {
    return res.status(400).json({ error: `Facility '${req.body.facilityId}' not found.` });
  }

  if (category) {
    skuObj.category = category;
  }

  const qty = Number(quantity);
  const newLotId = `LOT-${uid()}`;
  const timestampStr = nowStamp();

  const newBatch: Batch = {
    id: newLotId,
    batchNo: String(batchNo).trim(),
    sku,
    category: category || skuObj.category,
    itemName: skuObj.name,
    manufactureDate: manufactureDate || todayStr(),
    bestBeforeDate,
    supplier: supplier || 'Standard Supplier',
    locationId,
    facilityId: resolveFacilityId(req.body.facilityId),
    quantityOnHand: qty,
    quantityAllocated: 0,
    quantityAvailable: qty,
    unitCost: Number(unitCost || 5.0),
    status: 'ACTIVE',
    receivedAt: timestampStr,
    notes: 'Inbound received via Floor Mobile App'
  };

  batchesState.unshift(newBatch);

  const newLog = newMovement({
    type: 'INBOUND_RECEIVE',
    sku,
    itemName: skuObj.name,
    batchNo: newBatch.batchNo,
    toLocation: locationId,
    quantity: qty,
    operator: (req as any).user?.name || 'Floor Op (Mobile Scanner)',
    referenceDoc: `PO-INBOUND-${Math.floor(1000 + Math.random() * 9000)}`
  });

  stockMovementsState.unshift(newLog);

  res.json({ success: true, batch: newBatch, movement: newLog });
});

// POST /api/inventory/quarantine - Quarantine hold / release for product recall & traceability
//   body: { batchNo, sku?, quarantineReason?, action?: 'HOLD' | 'RELEASE' }
//   Without `action` it flips the current state (what the screen's button does).
app.post('/api/inventory/quarantine', (req, res) => {
  const { batchNo, sku, quarantineReason, action } = req.body;

  if (!batchNo) return res.status(400).json({ error: 'batchNo is required.' });
  if (action !== undefined && action !== 'HOLD' && action !== 'RELEASE') {
    return res.status(400).json({ error: "action must be 'HOLD' or 'RELEASE'." });
  }

  const targetBatches = batchesState.filter((b) => b.batchNo === batchNo && (!sku || b.sku === sku));
  if (targetBatches.length === 0) {
    return res.status(404).json({ error: `Batch No ${batchNo} not found.` });
  }
  if (targetBatches.some((b) => b.status === 'RECALLED' || b.status === 'EXPIRED')) {
    return res.status(400).json({ error: `Batch ${batchNo} is ${targetBatches.find((b) => b.status === 'RECALLED' || b.status === 'EXPIRED')!.status} and cannot be held or released here.` });
  }

  const hold = action ? action === 'HOLD' : targetBatches[0].status !== 'QUARANTINED';
  const newStatus: Batch['status'] = hold ? 'QUARANTINED' : 'ACTIVE';

  targetBatches.forEach((batch) => {
    batch.status = newStatus;
    batch.quantityAvailable = hold ? 0 : Math.max(0, batch.quantityOnHand - batch.quantityAllocated);
    batch.notes = quarantineReason ? `${hold ? 'Quarantine Notice' : 'Release Note'}: ${quarantineReason}` : batch.notes;
  });

  const movementLog = newMovement({
    type: hold ? 'QUARANTINE_HOLD' : 'QUARANTINE_RELEASE',
    sku: targetBatches[0].sku,
    itemName: targetBatches[0].itemName,
    batchNo,
    fromLocation: hold ? undefined : 'QUARANTINE_LOCKER',
    toLocation: hold ? 'QUARANTINE_LOCKER' : targetBatches[0].locationId,
    quantity: targetBatches.reduce((sum, b) => sum + b.quantityOnHand, 0),
    operator: (req as any).user?.name || 'QA Safety Auditor',
    referenceDoc: `${hold ? 'RECALL' : 'RELEASE'}-${Math.floor(100 + Math.random() * 900)}`
  });

  stockMovementsState.unshift(movementLog);
  syncInventoryAndMatrixState();

  res.json({
    success: true,
    batchNo,
    newStatus,
    updatedCount: targetBatches.length,
    movementLog
  });
});

// ----- MES integration (added 2026-11-24 to the wms-main-m build) -----
app.post("/api/integration/mes/finished-goods", (req, res) => {
  if (!(req as any).isAgent) {
    return res.status(403).json({ error: "This endpoint is only for the MES server (send the X-API-Key header)." });
  }
  // Started without SQL Server: stock is only in memory and will be lost. Refuse, so the MES
  // keeps the lots and retries, instead of marking them as sent.
  if (sqlConnectionError) {
    return res.status(503).json({ error: "ApexWMS is not connected to SQL Server. The lots were not received; the MES will retry." });
  }
  const items = Array.isArray(req.body) ? req.body : req.body?.items;
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: "Send { items: [...] } with at least one finished-goods lot." });
  }
  if (items.length > 500) {
    return res.status(400).json({ error: "Send at most 500 lots per request." });
  }
  const operator = "MES Integration";
  const round = (n: number) => Math.round(n * 1e3) / 1e3;
  const results: Array<{ lotNumber: string; status: string; message: string; wmsBatchId?: string }> = [];
  let changed = false;
  for (const raw of items) {
    const lotNumber = String(raw?.lotNumber ?? "").trim();
    const mesBatchNumber = String(raw?.batchNumber ?? "").trim();
    const sku = String(raw?.sku ?? "").trim();
    const qtyProduced = Number(raw?.quantityProduced);
    const expiryDate = String(raw?.expiryDate ?? "").slice(0, 10);
    const productionDate = String(raw?.productionDate ?? "").slice(0, 10);
    const wantHold = String(raw?.qcStatus ?? "Released") === "Quarantined";
    const fail = (message: string) => results.push({ lotNumber, status: "ERROR", message });
    if (!lotNumber) {
      fail("lotNumber is required.");
      continue;
    }
    if (!sku) {
      fail("sku is required.");
      continue;
    }
    if (!Number.isFinite(qtyProduced) || qtyProduced < 0) {
      fail("quantityProduced must be a number of 0 or more.");
      continue;
    }
    if (!isValidDate(expiryDate)) {
      fail("expiryDate must be a valid date (YYYY-MM-DD).");
      continue;
    }
    const skuObj = skusState.find((s) => s.sku === sku);
    if (!skuObj) {
      fail(`SKU ${sku} does not exist in ApexWMS. Create it first, then the MES will retry.`);
      continue;
    }
    const key = lotNumber.toUpperCase();
    const batch = batchesState.find((b) => b.source === "MES" && (b.mesLotNumber || "").toUpperCase() === key);
    if (!batch) {
      const clash = batchesState.find((b) => b.sku === sku && b.batchNo.toUpperCase() === key);
      if (clash) {
        fail(`Batch ${lotNumber} for ${sku} already exists in ApexWMS but was not created by the MES. Check it by hand.`);
        continue;
      }
      if (qtyProduced === 0) {
        results.push({ lotNumber, status: "SKIPPED", message: "Quantity is 0; nothing received." });
        continue;
      }
      const qty = round(qtyProduced);
      const newBatch: Batch = {
        id: `LOT-${uid()}`,
        batchNo: lotNumber,
        sku,
        category: skuObj.category,
        itemName: skuObj.name,
        manufactureDate: isValidDate(productionDate) ? productionDate : todayStr(),
        bestBeforeDate: expiryDate,
        supplier: "In-house production (MES)",
        locationId: resolveBinId(undefined) || UNASSIGNED_BIN_ID,
        // MES lots land in bin "0" (bins are not used) and in the default facility
        facilityId: defaultFacilityId(),
        quantityOnHand: qty,
        quantityAllocated: 0,
        quantityAvailable: wantHold ? 0 : qty,
        unitCost: Number(raw?.unitCost) > 0 ? Number(raw.unitCost) : 0,
        status: wantHold ? "QUARANTINED" : "ACTIVE",
        receivedAt: nowStamp(),
        notes: `Received automatically from MES${mesBatchNumber ? ` batch ${mesBatchNumber}` : ""}${wantHold ? " (on MES QC hold)" : ""}`,
        source: "MES",
        mesLotNumber: lotNumber,
        mesBatchNumber,
        mesReceivedQty: qty,
        mesHold: wantHold
      };
      batchesState.unshift(newBatch);
      stockMovementsState.unshift(newMovement({
        type: "INBOUND_RECEIVE",
        sku,
        itemName: skuObj.name,
        batchNo: lotNumber,
        toLocation: newBatch.locationId,
        quantity: qty,
        operator,
        referenceDoc: `MES-${mesBatchNumber || lotNumber}`
      }));
      changed = true;
      results.push({ lotNumber, status: "CREATED", message: `Received ${qty} ${skuObj.unit || ""}`.trim(), wmsBatchId: newBatch.id });
      continue;
    }
    const notes: string[] = [];
    const delta = round(qtyProduced - (batch.mesReceivedQty ?? 0));
    // The MES corrects the cost when the material invoice arrives. 0 = the MES has no cost yet.
    const newCost = Number(raw?.unitCost);
    const costChanged = Number.isFinite(newCost) && newCost > 0 && newCost !== batch.unitCost;
    const onlyCostChanged =
      costChanged && delta === 0 && batch.bestBeforeDate === expiryDate && wantHold === Boolean(batch.mesHold);
    // A recalled or expired lot still takes a corrected cost, but nothing else.
    if ((batch.status === "RECALLED" || batch.status === "EXPIRED") && !onlyCostChanged) {
      fail(`Batch ${lotNumber} is ${batch.status} in ApexWMS; MES changes are not applied. Check it by hand.`);
      continue;
    }
    if (delta !== 0) {
      const newOnHand = round(batch.quantityOnHand + delta);
      if (newOnHand < 0 || newOnHand < batch.quantityAllocated) {
        fail(`MES lowered the lot by ${Math.abs(delta)}, but only ${batch.quantityOnHand - batch.quantityAllocated} is unallocated in ApexWMS. Adjust it by hand.`);
        continue;
      }
      batch.quantityOnHand = newOnHand;
      batch.mesReceivedQty = round(qtyProduced);
      stockMovementsState.unshift(newMovement({
        type: "ADJUSTMENT",
        sku,
        itemName: batch.itemName,
        batchNo: batch.batchNo,
        fromLocation: delta < 0 ? batch.locationId : "MES_CORRECTION",
        toLocation: delta >= 0 ? batch.locationId : "MES_CORRECTION",
        quantity: Math.abs(delta),
        operator,
        referenceDoc: `MES-${mesBatchNumber || lotNumber}`
      }));
      notes.push(`quantity ${delta > 0 ? "+" : ""}${delta}`);
    }
    if (batch.bestBeforeDate !== expiryDate) {
      batch.bestBeforeDate = expiryDate;
      notes.push(`best-before ${expiryDate}`);
    }
    if (wantHold && batch.status === "ACTIVE") {
      batch.status = "QUARANTINED";
      batch.mesHold = true;
      stockMovementsState.unshift(newMovement({
        type: "QUARANTINE_HOLD",
        sku,
        itemName: batch.itemName,
        batchNo: batch.batchNo,
        fromLocation: batch.locationId,
        toLocation: "QUARANTINE_LOCKER",
        quantity: batch.quantityOnHand,
        operator,
        referenceDoc: `MES-QC-${mesBatchNumber || lotNumber}`
      }));
      notes.push("put on hold (MES QC)");
    } else if (!wantHold && batch.status === "QUARANTINED" && batch.mesHold) {
      batch.status = "ACTIVE";
      batch.mesHold = false;
      stockMovementsState.unshift(newMovement({
        type: "QUARANTINE_RELEASE",
        sku,
        itemName: batch.itemName,
        batchNo: batch.batchNo,
        fromLocation: "QUARANTINE_LOCKER",
        toLocation: batch.locationId,
        quantity: batch.quantityOnHand,
        operator,
        referenceDoc: `MES-QC-${mesBatchNumber || lotNumber}`
      }));
      notes.push("released from hold (MES QC)");
    }
    if (costChanged) {
      notes.push(`unit cost ${batch.unitCost} -> ${newCost}`);
      batch.unitCost = newCost;
    }
    batch.quantityAvailable = batch.status === "ACTIVE" ? Math.max(0, round(batch.quantityOnHand - batch.quantityAllocated)) : 0;
    if (notes.length) {
      changed = true;
      results.push({ lotNumber, status: "UPDATED", message: notes.join(", "), wmsBatchId: batch.id });
    } else {
      results.push({ lotNumber, status: "UNCHANGED", message: "Already up to date.", wmsBatchId: batch.id });
    }
  }
  if (changed) {
    syncInventoryAndMatrixState();
    const done = results.filter((r) => r.status === "CREATED" || r.status === "UPDATED");
    auditLogsState.unshift({
      id: `AUD-${uid()}`,
      timestamp: nowStamp(),
      userId: "USR-MES",
      userName: operator,
      userRole: "Admin",
      actionCategory: "INBOUND",
      actionType: "MES_FINISHED_GOODS_SYNC",
      targetEntity: done.map((r) => r.lotNumber).slice(0, 10).join(", "),
      details: `MES sync: ${done.map((r) => `${r.lotNumber} ${r.status.toLowerCase()} (${r.message})`).join("; ")}`.slice(0, 1e3),
      severity: "INFO"
    });
    res.locals.keepAuditUser = true;
  }
  const count = (s: string) => results.filter((r) => r.status === s).length;
  res.json({
    success: count("ERROR") === 0,
    created: count("CREATED"),
    updated: count("UPDATED"),
    unchanged: count("UNCHANGED"),
    skipped: count("SKIPPED"),
    errors: count("ERROR"),
    results
  });
});

// POST /api/inventory/outbound - Loose Stock Out / Outbound Request with Remark & Purpose, linked to Sales Order update
app.post('/api/inventory/outbound', (req, res) => {
  const {
    sku,
    batchNo,
    quantity,
    outboundPurpose,
    remark,
    operator,
    destination,
    salesOrderId,
    salesOrderItemId,
    createSalesOrderRecord,
    customerName
  } = req.body;

  if (!sku || !isPositive(quantity)) {
    return res.status(400).json({ error: 'Missing required fields or invalid quantity (> 0).' });
  }
  const qtyNum = Number(quantity);

  const skuObj = skusState.find((s) => s.sku === sku);
  if (!skuObj) {
    return res.status(404).json({ error: `SKU ${sku} not found in inventory master.` });
  }

  // 1) Check the sales order FIRST, so a typo can never ship stock without an order.
  let existingOrder: PickOrder | null = null;
  if (salesOrderId) {
    existingOrder = ordersState.find((o) => o.id === salesOrderId || o.salesOrderNo === salesOrderId) || null;
    if (!existingOrder) {
      return res.status(404).json({ error: `Sales Order ${salesOrderId} not found. Nothing was shipped.` });
    }
    if (existingOrder.isLocked) {
      return res.status(400).json({ error: `Sales Order ${salesOrderId} is locked. Unlock it first.` });
    }
  }

  // 2) Decide which batch(es) the stock comes from.
  const picks: Array<{ batch: Batch; qty: number }> = [];
  if (batchNo && batchNo !== 'AUTO_FEFO') {
    const chosen = batchesState.find((b) => b.batchNo === batchNo && b.sku === sku);
    if (!chosen) {
      return res.status(404).json({ error: `Batch ${batchNo} for SKU ${sku} not found.` });
    }
    if (chosen.status !== 'ACTIVE') {
      return res.status(400).json({ error: `Batch ${batchNo} is ${chosen.status} and cannot be shipped.` });
    }
    if (chosen.quantityOnHand < qtyNum && !allowNegativeStock) {
      return res.status(400).json({
        error: `Insufficient stock in batch ${chosen.batchNo}. Available on hand: ${chosen.quantityOnHand}, Requested Outbound: ${qtyNum}.`
      });
    }
    picks.push({ batch: chosen, qty: qtyNum });
  } else {
    // FEFO: take from the earliest best-before first and continue into the next batch if needed.
    const candidates = fefoBatches(sku);
    const totalAvailable = candidates.reduce((sum, b) => sum + b.quantityOnHand, 0);
    // With negative stock allowed, a SKU with no stock left may still ship from its earliest usable batch.
    const fallback = allowNegativeStock
      ? batchesState
          .filter((b) => b.sku === sku && b.status === 'ACTIVE' && !isExpired(b.bestBeforeDate))
          .sort((a, b) => new Date(a.bestBeforeDate).getTime() - new Date(b.bestBeforeDate).getTime())[0]
      : undefined;
    if (candidates.length === 0 && !fallback) {
      return res.status(400).json({ error: `No shippable (active, non-expired) batches with stock for SKU ${sku}.` });
    }
    if (totalAvailable < qtyNum && !allowNegativeStock) {
      return res.status(400).json({
        error: `Insufficient stock for SKU ${sku}. Shippable on hand: ${totalAvailable}, Requested Outbound: ${qtyNum}.`
      });
    }
    let remaining = qtyNum;
    for (const b of candidates) {
      if (remaining <= 0) break;
      const take = Math.min(b.quantityOnHand, remaining);
      picks.push({ batch: b, qty: take });
      remaining -= take;
    }
    if (remaining > 0) {
      // Negative stock allowed: the shortfall goes on the last batch used (or the fallback batch).
      const last = picks.length ? picks[picks.length - 1] : null;
      if (last) last.qty += remaining;
      else picks.push({ batch: fallback!, qty: remaining });
    }
  }

  const timestampStr = nowStamp();
  const purposeStr = outboundPurpose || 'Loose Stock Out Request';
  const remarkStr = remark ? String(remark).trim() : 'No remark specified';
  const destLocation = destination || 'Outbound Loose Dispatch Area';
  const opName = operator || (req as any).user?.name || 'Warehouse Dispatch Operator';

  // 3) Deduct physical batch stock.
  picks.forEach(({ batch, qty }) => {
    batch.quantityOnHand -= qty;
    batch.quantityAvailable = Math.max(0, batch.quantityOnHand - batch.quantityAllocated);
  });
  const targetBatch = picks[0].batch;
  const batchList = picks.map((p) => `${p.batch.batchNo} x${p.qty}`).join(', ');

  let linkedOrder: PickOrder | null = null;
  let referenceDocNumber = `OUT-LOOSE-${Math.floor(1000 + Math.random() * 9000)}`;

  // Case 1: Linked to an existing Sales Order
  if (existingOrder) {
    linkedOrder = existingOrder;
    referenceDocNumber = linkedOrder.salesOrderNo || linkedOrder.id;

    // Find target line item in the sales order
    let targetItem = salesOrderItemId
      ? linkedOrder.items.find((i) => i.id === salesOrderItemId)
      : linkedOrder.items.find((i) => i.sku === sku);

    if (!targetItem) {
      // If not found in order, add as an additional loose item row
      targetItem = {
        id: `ITEM-${linkedOrder.id}-${linkedOrder.items.length + 1}`,
        sku,
        itemName: skuObj.name,
        requestedQty: qtyNum,
        orderQtyCtn: qtyNum,
        allocateQty: qtyNum,
        fulfillmentQty: qtyNum,
        outstandingQty: 0,
        pickedQty: qtyNum,
        isPicked: true,
        remark: `[Loose Out: ${purposeStr}] ${remarkStr}`
      };
      linkedOrder.items.push(targetItem);
    } else {
      // Update existing item fulfillment
      targetItem.fulfillmentQty = (targetItem.fulfillmentQty || 0) + qtyNum;
      targetItem.pickedQty = (targetItem.pickedQty || 0) + qtyNum;
      const requested = targetItem.orderQtyCtn ?? targetItem.requestedQty ?? 0;
      targetItem.outstandingQty = Math.max(0, requested - targetItem.fulfillmentQty);
      targetItem.isPicked = targetItem.fulfillmentQty >= requested;

      const timestampNote = timestampStr.slice(11, 16);
      targetItem.remark = targetItem.remark
        ? `${targetItem.remark} | [${timestampNote} Loose Out ${qtyNum} CTN (${purposeStr}): ${remarkStr}]`
        : `[Loose Out ${qtyNum} CTN (${purposeStr}): ${remarkStr}]`;
    }

    recalcOrderTotals(linkedOrder);

    // Update Sales Order status
    if ((linkedOrder.totalFulfilledCtn || 0) >= (linkedOrder.totalOrderCtn || 0) && (linkedOrder.totalOrderCtn || 0) > 0) {
      linkedOrder.fulfillmentStatus = 'FULFILLED';
      linkedOrder.status = 'DONE';
    } else {
      linkedOrder.fulfillmentStatus = 'PARTIAL';
    }

    linkedOrder.remark = linkedOrder.remark
      ? `${linkedOrder.remark} | [Loose Outbound: ${qtyNum} CTN of ${sku} (${purposeStr})]`
      : `[Loose Outbound: ${qtyNum} CTN of ${sku} (${purposeStr}): ${remarkStr}]`;
  } else if (createSalesOrderRecord) {
    // Case 2: Standalone loose outbound with option to create a tracked Sales Order record
    const soNumber = numId('SO-LOOSE', ordersState, (o) => o.salesOrderNo);
    const newOrderId = numId('ORD', ordersState);
    referenceDocNumber = soNumber;

    linkedOrder = {
      id: newOrderId,
      salesOrderNo: soNumber,
      poNumber: `LOOSE-REQ-${Math.floor(1000 + Math.random() * 9000)}`,
      customerName: customerName ? customerName.trim() : `Loose Request (${purposeStr})`,
      orderDate: timestampStr,
      requiredDeliveryDate: timestampStr.slice(0, 10),
      status: 'DONE',
      priority: 'NORMAL',
      destinationZone: destLocation,
      fulfillmentStatus: 'FULFILLED',
      totalOrderCtn: qtyNum,
      totalAllocatedCtn: qtyNum,
      totalFulfilledCtn: qtyNum,
      totalOutstandingCtn: 0,
      remark: `[Purpose: ${purposeStr}] ${remarkStr}`,
      items: [
        {
          id: `ITEM-${newOrderId}-1`,
          sku,
          itemName: skuObj.name,
          requestedQty: qtyNum,
          orderQtyCtn: qtyNum,
          allocateQty: qtyNum,
          fulfillmentQty: qtyNum,
          outstandingQty: 0,
          pickedQty: qtyNum,
          isPicked: true,
          remark: `Loose stock out: ${remarkStr}`
        }
      ]
    };

    ordersState.unshift(linkedOrder);
  }

  // 4) One stock movement per batch the stock came from.
  const movements = picks.map(({ batch, qty }) =>
    newMovement({
      type: 'DISPATCH',
      sku,
      itemName: skuObj.name,
      batchNo: batch.batchNo,
      fromLocation: batch.locationId,
      toLocation: destLocation,
      quantity: qty,
      operator: opName,
      referenceDoc: referenceDocNumber
    })
  );
  movements.slice().reverse().forEach((m) => stockMovementsState.unshift(m));
  const movementLog = movements[0];

  // Sync entire inventory balance matrix & reserved calculations
  syncInventoryAndMatrixState();

  const warnings: string[] = [];
  const skuAfter = skusState.find((s) => s.sku === sku);
  if (skuAfter && (skuAfter.exactQty ?? 0) < 0) {
    warnings.push(`Open orders have reserved more ${sku} than is now in stock (short by ${Math.abs(skuAfter.exactQty!)}). Re-check allocations.`);
  }
  picks.filter((p) => p.batch.quantityOnHand < 0).forEach((p) =>
    warnings.push(`Batch ${p.batch.batchNo} is now NEGATIVE (${p.batch.quantityOnHand}). Negative stock is allowed by the Admin setting; receive or adjust stock to correct it.`)
  );

  const auditEntry: AuditLogEntry = {
    id: `AUD-${uid()}`,
    timestamp: timestampStr,
    userId: 'USR-OPERATOR-101',
    userName: opName,
    userRole: 'Warehouse',
    actionCategory: 'INVENTORY',
    actionType: 'STOCK_OUT_DISPATCH',
    targetEntity: `${sku} / ${targetBatch.batchNo}`,
    details: `Outbound loose stock of ${qtyNum} CTN (${purposeStr}). Remark: "${remarkStr}". Deducted from ${batchList}. ${
      linkedOrder ? `Updated Sales Order ${linkedOrder.salesOrderNo || linkedOrder.id}.` : ''
    }`,
    severity: 'INFO'
  };
  auditLogsState.unshift(auditEntry);

  res.json({
    success: true,
    message: `Successfully outbounded ${qtyNum} CTN of ${skuObj.name} (${picks.length > 1 ? 'Lots ' : 'Lot '}${picks.map((p) => p.batch.batchNo).join(', ')}).`,
    batch: targetBatch,
    batchesUsed: picks.map((p) => ({ batchNo: p.batch.batchNo, qty: p.qty })),
    warnings,
    movement: movementLog,
    movements,
    order: linkedOrder,
    skus: skusState,
    batches: batchesState,
    orders: ordersState,
    auditLog: auditEntry
  });
});

// POST /api/inventory/adjust - Stock Take Adjustment (Physical Count Variance, Add, Deduct)
app.post('/api/inventory/adjust', (req, res) => {
  const { sku, batchNo, adjustmentType, countedQuantity, reasonCode, notes, operator, locationId } = req.body;

  if (!sku || countedQuantity === undefined || countedQuantity === null || countedQuantity === '') {
    return res.status(400).json({ error: 'Missing required fields: sku, countedQuantity' });
  }

  const type: 'SET_EXACT' | 'ADD' | 'SUBTRACT' = adjustmentType || 'SET_EXACT';
  if (!['SET_EXACT', 'ADD', 'SUBTRACT'].includes(type)) {
    return res.status(400).json({ error: `Unknown adjustment type '${type}'.` });
  }
  const qtyNum = Number(countedQuantity);
  if (!Number.isFinite(qtyNum) || qtyNum < 0 || (type !== 'SET_EXACT' && qtyNum === 0)) {
    return res.status(400).json({
      error: type === 'SET_EXACT' ? 'Counted quantity must be a number, 0 or more.' : 'Quantity must be a number greater than 0.'
    });
  }

  const skuObj = skusState.find((s) => s.sku === sku);
  if (!skuObj) {
    return res.status(404).json({ error: `SKU ${sku} not found.` });
  }

  const timestampStr = nowStamp();
  let variance = 0;

  // Find the targeted batch (batch numbers are only unique per SKU).
  let targetBatch: Batch | null = null;
  if (batchNo) {
    targetBatch = batchesState.find((b) => b.batchNo === batchNo && b.sku === sku) || null;
  } else {
    const skuBatches = batchesState.filter((b) => b.sku === sku);
    if (skuBatches.length > 1) {
      return res.status(400).json({ error: `SKU ${sku} has ${skuBatches.length} batches. Choose which batch you counted.` });
    }
    targetBatch = skuBatches[0] || null;
  }

  if (targetBatch) {
    const prevQty = targetBatch.quantityOnHand;
    if (type === 'SET_EXACT') {
      variance = qtyNum - prevQty;
      targetBatch.quantityOnHand = qtyNum;
    } else if (type === 'ADD') {
      variance = qtyNum;
      targetBatch.quantityOnHand += qtyNum;
    } else {
      if (qtyNum > prevQty && !allowNegativeStock) {
        return res.status(400).json({ error: `Cannot subtract ${qtyNum}; batch ${targetBatch.batchNo} only has ${prevQty} on hand.` });
      }
      variance = -qtyNum;
      targetBatch.quantityOnHand = prevQty - qtyNum;
    }
    targetBatch.quantityAvailable = Math.max(0, targetBatch.quantityOnHand - targetBatch.quantityAllocated);
    targetBatch.notes = notes ? `Stock Take Adj (${reasonCode || 'CYCLE_COUNT'}): ${notes}` : targetBatch.notes;
  } else {
    if (type === 'SUBTRACT') {
      return res.status(400).json({ error: `SKU ${sku} has no stock batch to subtract from.` });
    }
    // If no batch exists, create an adjustment batch lot
    const newBatchNo = batchNo || `BATCH-ADJ-${uid()}`;
    const newQty = qtyNum;
    variance = newQty;

    targetBatch = {
      id: `LOT-ADJ-${uid()}`,
      batchNo: newBatchNo,
      sku,
      itemName: skuObj.name,
      manufactureDate: todayStr(),
      bestBeforeDate: new Date(Date.now() + 180 * 24 * 3600 * 1000).toISOString().split('T')[0],
      supplier: 'Stock Take Adjustment',
      locationId: SHOW_BIN_LOCATIONS ? locationId || 'BAY-ADJ-01' : UNASSIGNED_BIN_ID,
      facilityId: resolveFacilityId(req.body.facilityId),
      quantityOnHand: newQty,
      quantityAllocated: 0,
      quantityAvailable: newQty,
      unitCost: skuObj.unitCost || 14.5,
      status: 'ACTIVE',
      receivedAt: timestampStr,
      notes: `Created via Stock Take Adjustment (${reasonCode || 'CYCLE_COUNT'})`
    };
    batchesState.unshift(targetBatch);
  }

  // Record Stock Movement log
  const movementLog = newMovement({
    type: 'ADJUSTMENT',
    sku,
    itemName: skuObj.name,
    batchNo: targetBatch.batchNo,
    fromLocation: variance < 0 ? targetBatch.locationId || 'BAY-MAIN' : 'ADJUSTMENT_VIRTUAL',
    toLocation: variance >= 0 ? targetBatch.locationId || 'BAY-MAIN' : 'SHRINKAGE_DISPOSAL',
    quantity: Math.abs(variance),
    operator: operator || (req as any).user?.name || 'Stock Auditor',
    referenceDoc: `ADJ-${reasonCode || 'CYCLE_COUNT'}-${Math.floor(1000 + Math.random() * 9000)}`
  });
  stockMovementsState.unshift(movementLog);

  syncInventoryAndMatrixState();

  // Record Audit Log Entry
  const auditEntry: AuditLogEntry = {
    id: `AUD-${uid()}`,
    timestamp: timestampStr,
    userId: 'USR-AUDITOR-202',
    userName: operator || 'Stock Take Auditor',
    userRole: 'Warehouse',
    actionCategory: 'INVENTORY',
    actionType: 'STOCK_ADJUSTED',
    targetEntity: sku,
    details: `Stock Take Adjustment for ${skuObj.name} (${sku}): Mode=${type}, Quantity=${qtyNum}, Net Variance=${variance > 0 ? '+' : ''}${variance} units. Reason: ${reasonCode || 'CYCLE_COUNT'}. Notes: ${notes || 'None'}`,
    severity: variance === 0 ? 'INFO' : Math.abs(variance) > 50 ? 'WARNING' : 'INFO'
  };
  auditLogsState.unshift(auditEntry);

  res.json({
    success: true,
    variance,
    batch: targetBatch,
    sku: skuObj,
    movement: movementLog,
    audit: auditEntry
  });
});

// POST /api/inventory/import-skus - Bulk CSV SKU Import
//
// Stock on hand is always the total of a SKU's batches (the Inventory screens add up
// batches). So the initialQty column is saved as an "opening stock" batch for the SKU,
// stored in the placeholder bin while bin locations are hidden.
const OPENING_BATCH_NO = 'OPENING-STOCK';

app.post('/api/inventory/import-skus', (req, res) => {
  const { items, operator, mode = 'OVERWRITE' } = req.body;
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'No valid SKU items provided in request array.' });
  }
  if (!['OVERWRITE', 'SKIP_EXISTING', 'MERGE_STOCK'].includes(mode)) {
    return res.status(400).json({ error: `Unknown import mode '${mode}'.` });
  }

  const importedSKUs: ProductSKU[] = [];
  const rejected: Array<{ row: number; sku?: string; reason: string }> = [];
  const stockNotChanged: string[] = [];
  let addedCount = 0;
  let updatedCount = 0;
  let skippedCount = 0;
  let openingStockTotal = 0;
  const timestampStr = nowStamp();

  // A blank cell means 0; a typed number (including 0) is kept as typed.
  const numOrZero = (v: any): number => {
    if (v === undefined || v === null || String(v).trim() === '') return 0;
    return Number(v);
  };

  // Set (or add to) the SKU's opening-stock batch.
  const applyOpeningStock = (skuObj: ProductSKU, qty: number, how: 'SET' | 'ADD', bestBefore?: string) => {
    const idx = batchesState.findIndex((b) => b.sku === skuObj.sku && b.batchNo === OPENING_BATCH_NO);
    if (idx >= 0) {
      const b = batchesState[idx];
      const newQty = how === 'ADD' ? (b.quantityOnHand || 0) + qty : qty;
      b.quantityOnHand = newQty;
      b.quantityAvailable = b.status === 'ACTIVE' ? Math.max(0, newQty - (b.quantityAllocated || 0)) : 0;
      b.itemName = skuObj.name;
      b.unitCost = skuObj.unitCost;
      if (bestBefore) b.bestBeforeDate = bestBefore;
      return;
    }
    if (qty <= 0) return;
    batchesState.unshift({
      id: `LOT-OPEN-${uid()}`,
      batchNo: OPENING_BATCH_NO,
      sku: skuObj.sku,
      itemName: skuObj.name,
      manufactureDate: todayStr(),
      bestBeforeDate: bestBefore || new Date(Date.now() + 365 * 24 * 3600 * 1000).toISOString().split('T')[0],
      supplier: 'Opening Balance',
      locationId: UNASSIGNED_BIN_ID,
      facilityId: defaultFacilityId(),
      quantityOnHand: qty,
      quantityAllocated: 0,
      quantityAvailable: qty,
      unitCost: skuObj.unitCost,
      status: 'ACTIVE',
      receivedAt: timestampStr,
      notes: 'Opening stock from SKU CSV import'
    });
  };

  items.forEach((item, rowIdx) => {
    const reject = (reason: string) => rejected.push({ row: rowIdx + 1, sku: item?.sku ? String(item.sku) : undefined, reason });
    if (!item || !item.sku || !item.name) return reject('Missing SKU code or name.');

    const skuCode = String(item.sku).trim().toUpperCase();
    const existingIndex = skusState.findIndex((s) => s.sku === skuCode);

    const minLevel = Number(item.minStockLevel) || 20;
    const reorderQty = Number(item.reorderQuantity) || 50;
    const cost = numOrZero(item.unitCost);
    const initQty = numOrZero(item.initialQty ?? item.currentQty);
    if (!Number.isFinite(cost) || cost < 0) return reject(`Unit cost '${item.unitCost}' is not a valid number.`);
    if (!Number.isFinite(initQty) || initQty < 0) return reject(`Initial quantity '${item.initialQty}' is not a valid number.`);
    const bestBefore = item.bestBeforeDate && isValidDate(item.bestBeforeDate) ? String(item.bestBeforeDate) : undefined;

    const skuPayload: ProductSKU = {
      sku: skuCode,
      name: String(item.name).trim(),
      category: String(item.category || 'General Products').trim(),
      currentQty: initQty,
      exactQty: initQty,
      stockIn: initQty,
      stockOut: 0,
      reserved: 0,
      balanceForward: initQty,
      minStockLevel: minLevel,
      reorderQuantity: reorderQty,
      reorderPoint: minLevel,
      safetyStock: Math.round(minLevel / 2),
      weightPerUnitKg: Number(item.weightPerUnitKg) || 1.2,
      barcode: String(item.barcode || skuCode),
      unitCost: cost,
      unit: String(item.unit || 'Bottle').trim(),
      storageZone: item.storageZone || 'DRY',
      description: String(item.description ?? '').trim(),
      monthlyBalances: {
        JAN: initQty, FEB: initQty, MAR: initQty, APR: initQty, MAY: initQty, JUN: initQty,
        JUL: initQty, AUG: initQty, SEP: initQty, OCT: initQty, NOV: initQty, DEC: initQty
      }
    };

    if (existingIndex >= 0) {
      if (mode === 'SKIP_EXISTING') {
        skippedCount++;
        return; // Skip modifying existing
      } else if (mode === 'MERGE_STOCK') {
        const existing = skusState[existingIndex];
        existing.stockIn = (existing.stockIn || 0) + initQty;
        if (initQty > 0) {
          applyOpeningStock(existing, initQty, 'ADD', bestBefore);
          openingStockTotal += initQty;
        }
        updatedCount++;
        importedSKUs.push(existing);
      } else {
        // OVERWRITE mode: replace catalog details. The quantity is only replaced when the
        // SKU's stock came from an earlier import (no real received batches), so stock that
        // was received, picked or adjusted in the warehouse is never silently overwritten.
        const hasRealBatches = batchesState.some(
          (b) => b.sku === skuCode && b.batchNo !== OPENING_BATCH_NO && (b.quantityOnHand || 0) > 0
        );
        if (hasRealBatches) {
          const { currentQty, exactQty, stockIn, stockOut, reserved, balanceForward, monthlyBalances, ...catalogOnly } = skuPayload;
          skusState[existingIndex] = { ...skusState[existingIndex], ...catalogOnly };
          if (initQty > 0) stockNotChanged.push(skuCode);
        } else {
          skusState[existingIndex] = { ...skusState[existingIndex], ...skuPayload };
          applyOpeningStock(skusState[existingIndex], initQty, 'SET', bestBefore);
          openingStockTotal += initQty;
        }
        updatedCount++;
        importedSKUs.push(skusState[existingIndex]);
      }
    } else {
      skusState.push(skuPayload);
      applyOpeningStock(skuPayload, initQty, 'SET', bestBefore);
      openingStockTotal += initQty;
      addedCount++;
      importedSKUs.push(skuPayload);
    }
  });

  // Recalculate SKU stock from the batches so every screen shows the same numbers.
  syncInventoryAndMatrixState();

  // Audit Log Entry
  const auditEntry: AuditLogEntry = {
    id: `AUD-${uid()}`,
    timestamp: timestampStr,
    userId: 'USR-CSV-IMP',
    userName: operator || 'System Admin',
    userRole: 'Warehouse',
    actionCategory: 'INVENTORY',
    actionType: 'SKU_CREATED',
    targetEntity: 'SKU Catalog CSV Bulk Import',
    details:
      `Bulk CSV SKU Import (${mode} mode). Total Processed: ${importedSKUs.length} (Added: ${addedCount}, Updated: ${updatedCount}, Skipped: ${skippedCount}, Rejected: ${rejected.length}). ` +
      `Opening stock recorded: ${openingStockTotal} units.` +
      (stockNotChanged.length ? ` Quantity not overwritten for ${stockNotChanged.length} SKU(s) that already hold received stock.` : ''),
    severity: rejected.length || stockNotChanged.length ? 'WARNING' : 'INFO'
  };
  auditLogsState.unshift(auditEntry);

  res.json({
    success: true,
    addedCount,
    updatedCount,
    skippedCount,
    rejectedCount: rejected.length,
    rejected,
    stockNotChanged,
    openingStockTotal,
    totalProcessed: items.length,
    skus: importedSKUs
  });
});

// POST /api/inventory/import-batches - Bulk CSV Batch Lots Import
app.post('/api/inventory/import-batches', (req, res) => {
  const { items, operator, mode = 'OVERWRITE' } = req.body;
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'No valid batch items provided in request array.' });
  }
  if (!['OVERWRITE', 'SKIP_EXISTING', 'MERGE_STOCK'].includes(mode)) {
    return res.status(400).json({ error: `Unknown import mode '${mode}'.` });
  }

  const importedBatches: Batch[] = [];
  const rejected: Array<{ row: number; batchNo?: string; reason: string }> = [];
  let addedCount = 0;
  let updatedCount = 0;
  let skippedCount = 0;
  const timestampStr = nowStamp();

  items.forEach((item, rowIdx) => {
    const reject = (reason: string) => rejected.push({ row: rowIdx + 1, batchNo: item?.batchNo ? String(item.batchNo) : undefined, reason });
    if (!item || !item.batchNo || !item.sku) return reject('Missing batch number or SKU.');

    const batchNoCode = String(item.batchNo).trim().toUpperCase();
    const skuCode = String(item.sku).trim().toUpperCase();
    // A batch number is only unique within one SKU.
    const existingIndex = batchesState.findIndex((b) => b.batchNo === batchNoCode && b.sku === skuCode);

    const rawQty = item.quantityOnHand ?? item.quantity ?? 0;
    const qty = Number(rawQty);
    if (!Number.isFinite(qty) || qty < 0) return reject(`Quantity '${rawQty}' is not a valid number.`);
    if (item.bestBeforeDate && !isValidDate(item.bestBeforeDate)) return reject(`Best-before date '${item.bestBeforeDate}' is not valid (use YYYY-MM-DD).`);
    if (item.manufactureDate && !isValidDate(item.manufactureDate)) return reject(`Manufacture date '${item.manufactureDate}' is not valid (use YYYY-MM-DD).`);

    const skuObj = skusState.find((s) => s.sku === skuCode);
    if (!skuObj) return reject(`SKU ${skuCode} is not in the catalog. Import the SKU first.`);
    const facilityText = String(item.facility ?? item.facilityId ?? '').trim();
    if (facilityText && !findFacility(facilityText)) return reject(`Facility '${facilityText}' not found. Use a facility code or name from Inventory > Facilities.`);

    const cost = Number(item.unitCost) || 14.5;
    const mfgDate = item.manufactureDate || todayStr();
    const bbdDate = item.bestBeforeDate || new Date(Date.now() + 180 * 24 * 3600 * 1000).toISOString().split('T')[0];

    // The screens use QUARANTINED; accept the spelling QUARANTINE in files too.
    const statusText = String(item.status || '').trim().toUpperCase();
    const status: Batch['status'] =
      statusText === 'QUARANTINE' || statusText === 'QUARANTINED' ? 'QUARANTINED' : statusText === 'RECALLED' ? 'RECALLED' : 'ACTIVE';

    const batchPayload: Batch = {
      id: `LOT-IMP-${uid()}`,
      batchNo: batchNoCode,
      sku: skuCode,
      itemName: skuObj.name,
      manufactureDate: mfgDate,
      bestBeforeDate: bbdDate,
      supplier: String(item.supplier || 'CSV Import Supplier').trim(),
      locationId: SHOW_BIN_LOCATIONS ? String(item.locationId || 'BAY-MAIN').trim() : UNASSIGNED_BIN_ID,
      facilityId: resolveFacilityId(facilityText),
      quantityOnHand: qty,
      quantityAllocated: 0,
      quantityAvailable: status === 'ACTIVE' ? qty : 0,
      unitCost: cost,
      status,
      receivedAt: timestampStr,
      notes: String(item.notes || 'Imported via CSV Batch Upload').trim()
    };

    if (existingIndex >= 0) {
      if (mode === 'SKIP_EXISTING') {
        skippedCount++;
        return;
      } else if (mode === 'MERGE_STOCK') {
        const existingB = batchesState[existingIndex];
        existingB.quantityOnHand += qty;
        existingB.quantityAvailable += qty;
        updatedCount++;
        importedBatches.push(existingB);
      } else {
        batchesState[existingIndex] = { ...batchesState[existingIndex], ...batchPayload, id: batchesState[existingIndex].id };
        updatedCount++;
        importedBatches.push(batchesState[existingIndex]);
      }
    } else {
      batchesState.unshift(batchPayload);
      addedCount++;
      importedBatches.push(batchPayload);
    }
  });

  syncInventoryAndMatrixState();

  // Audit Log Entry
  const auditEntry: AuditLogEntry = {
    id: `AUD-${uid()}`,
    timestamp: timestampStr,
    userId: 'USR-CSV-IMP',
    userName: operator || 'System Admin',
    userRole: 'Warehouse',
    actionCategory: 'INVENTORY',
    actionType: 'INBOUND_RECEIVED',
    targetEntity: 'Batch Lots CSV Bulk Import',
    details: `Bulk Batch CSV Import (${mode} mode). Processed: ${items.length} (Added: ${addedCount}, Updated: ${updatedCount}, Skipped: ${skippedCount}, Rejected: ${rejected.length}).`,
    severity: rejected.length ? 'WARNING' : 'INFO'
  };
  auditLogsState.unshift(auditEntry);

  res.json({
    success: true,
    addedCount,
    updatedCount,
    skippedCount,
    rejectedCount: rejected.length,
    rejected,
    totalProcessed: items.length,
    batches: importedBatches
  });
});

// GET /api/purchase-orders - Fetch generated purchase orders
app.get('/api/purchase-orders', (req, res) => {
  res.json(purchaseOrdersState);
});

// Units per carton: a whole number from 1, or empty (null / '') when it is not known yet.
function parseUnitsPerCarton(value: unknown): { ok: boolean; value?: number } {
  if (value === undefined || value === null || String(value).trim() === '') return { ok: true };
  const n = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN;
  return Number.isSafeInteger(n) && n >= 1 ? { ok: true, value: n } : { ok: false };
}
const UNITS_PER_CARTON_ERROR = 'Units per carton must be a whole number, 1 or more (or empty).';

// POST /api/skus - Create new SKU catalog entry
app.post('/api/skus', (req, res) => {
  const { sku, name, category, description, unit, reorderPoint, safetyStock, barcode, storageZone } = req.body;

  if (!sku || !name || !category) {
    return res.status(400).json({ error: 'Missing required SKU parameters: sku, name, category' });
  }

  const existing = skusState.find((s) => s.sku.toLowerCase() === sku.toLowerCase());
  if (existing) {
    return res.status(400).json({ error: `SKU code '${sku}' already exists in catalog.` });
  }

  const unitsPerCarton = parseUnitsPerCarton(req.body.unitsPerCarton);
  if (!unitsPerCarton.ok) return res.status(400).json({ error: UNITS_PER_CARTON_ERROR });

  const newSku: ProductSKU = {
    sku: sku.toUpperCase().trim(),
    name: name.trim(),
    category: category.trim(),
    description: description || `${name} product SKU`,
    unit: unit || 'units',
    reorderPoint: Number(reorderPoint || 100),
    safetyStock: Number(safetyStock || 50),
    weightPerUnitKg: Number(req.body.weightPerUnitKg || 1.2),
    barcode: barcode || `890${Math.floor(100000000 + Math.random() * 900000000)}`,
    storageZone: storageZone || 'DRY',
    ...(unitsPerCarton.value !== undefined && { unitsPerCarton: unitsPerCarton.value })
  };

  skusState.unshift(newSku);

  // Add audit log
  const timestampStr = nowStamp();
  const auditEntry: AuditLogEntry = {
    id: `AUD-${uid()}`,
    timestamp: timestampStr,
    userId: 'USR-ADMIN-101',
    userName: 'Inventory Master',
    userRole: 'Admin',
    actionCategory: 'INVENTORY',
    actionType: 'SKU_CREATED',
    targetEntity: newSku.sku,
    details: `Created new SKU entry '${newSku.sku}' (${newSku.name}) under category '${newSku.category}' with reorder point ${newSku.reorderPoint}.`,
    severity: 'INFO'
  };
  auditLogsState.unshift(auditEntry);

  res.json({ success: true, sku: newSku, auditLog: auditEntry });
});

// PUT /api/skus/:skuCode - Update SKU catalog item details (Category, Name, Description, etc.)
app.put('/api/skus/:skuCode', (req, res) => {
  const { skuCode } = req.params;
  const { name, category, description, unit, reorderPoint, safetyStock, storageZone, weightPerUnitKg } = req.body;

  const targetIndex = skusState.findIndex((s) => s.sku.toLowerCase() === skuCode.toLowerCase());
  if (targetIndex === -1) {
    return res.status(404).json({ error: `SKU '${skuCode}' not found in catalog.` });
  }

  const unitsPerCarton = parseUnitsPerCarton(req.body.unitsPerCarton);
  if (!unitsPerCarton.ok) return res.status(400).json({ error: UNITS_PER_CARTON_ERROR });

  const existing = skusState[targetIndex];
  const oldCategory = existing.category;
  const updatedSku: ProductSKU = {
    ...existing,
    ...(name && { name: name.trim() }),
    ...(category && { category: category.trim() }),
    ...(description !== undefined && { description: description.trim() }),
    ...(unit && { unit: unit.trim() }),
    ...(reorderPoint !== undefined && { reorderPoint: Number(reorderPoint) }),
    ...(safetyStock !== undefined && { safetyStock: Number(safetyStock) }),
    ...(storageZone && { storageZone }),
    ...(weightPerUnitKg !== undefined && { weightPerUnitKg: Number(weightPerUnitKg) })
  };
  // Not sent = keep the saved value; sent empty = clear it.
  if (req.body.unitsPerCarton !== undefined) {
    if (unitsPerCarton.value === undefined) delete updatedSku.unitsPerCarton;
    else updatedSku.unitsPerCarton = unitsPerCarton.value;
  }
  const cartonNote =
    updatedSku.unitsPerCarton !== existing.unitsPerCarton
      ? ` Units per carton changed from ${existing.unitsPerCarton ?? 'not set'} to ${updatedSku.unitsPerCarton ?? 'not set'}.`
      : '';

  skusState[targetIndex] = updatedSku;

  // Also update category on matching batches if category changed
  if (category && category !== oldCategory) {
    batchesState.forEach((b) => {
      if (b.sku.toLowerCase() === skuCode.toLowerCase()) {
        b.category = category.trim();
      }
    });
  }

  // Add audit log
  const timestampStr = nowStamp();
  const auditEntry: AuditLogEntry = {
    id: `AUD-${uid()}`,
    timestamp: timestampStr,
    userId: 'USR-ADMIN-101',
    userName: 'Inventory Master',
    userRole: 'Admin',
    actionCategory: 'INVENTORY',
    actionType: 'SKU_UPDATED',
    targetEntity: updatedSku.sku,
    details: `Updated SKU '${updatedSku.sku}' details. Category changed from '${oldCategory}' to '${updatedSku.category}'.${cartonNote}`,
    severity: 'INFO'
  };
  auditLogsState.unshift(auditEntry);

  res.json({ success: true, sku: updatedSku, auditLog: auditEntry });
});

// DELETE /api/skus/:skuCode - Admin-only: remove a SKU from the catalog.
// Refused while the SKU still has stock, reserved stock, open sales orders or open purchase orders.
// History (stock log, completed/cancelled orders and POs, audit log) is kept.
app.delete('/api/skus/:skuCode', (req, res) => {
  const me = (req as any).user as StoredUser;
  if (!me || me.role !== 'Admin') {
    return res.status(403).json({ error: 'Only an Admin can delete a SKU.' });
  }
  const code = String(req.params.skuCode || '').trim();
  const key = code.toLowerCase();
  const index = skusState.findIndex((s) => s.sku.toLowerCase() === key);
  if (index === -1) {
    return res.status(404).json({ error: `SKU '${code}' not found in catalog.` });
  }
  const target = skusState[index];

  const lotsInUse = batchesState.filter(
    (b) => b.sku.toLowerCase() === key && ((Number(b.quantityOnHand) || 0) !== 0 || (Number(b.quantityAllocated) || 0) > 0)
  );
  const openOrders = ordersState.filter(
    (o) =>
      o.status !== 'CANCELLED' && o.status !== 'COMPLETED' && o.status !== 'DONE' &&
      (o.items || []).some((i) => String(i.sku).toLowerCase() === key)
  );
  const openPos = purchaseOrdersState.filter(
    (po) => String(po.sku).toLowerCase() === key && (po.status === 'ISSUED' || po.status === 'CONFIRMED')
  );

  if (lotsInUse.length || openOrders.length || openPos.length) {
    const reasons: string[] = [];
    if (lotsInUse.length) {
      const onHand = lotsInUse.reduce((sum, b) => sum + (Number(b.quantityOnHand) || 0), 0);
      reasons.push(`${lotsInUse.length} lot${lotsInUse.length > 1 ? 's' : ''} still holding stock (${onHand} on hand)`);
    }
    if (openOrders.length) {
      reasons.push(`${openOrders.length} open sales order${openOrders.length > 1 ? 's' : ''} (${openOrders.slice(0, 5).map((o) => o.salesOrderNo || o.id).join(', ')}${openOrders.length > 5 ? ', ...' : ''})`);
    }
    if (openPos.length) {
      reasons.push(`${openPos.length} open purchase order${openPos.length > 1 ? 's' : ''} (${openPos.slice(0, 5).map((p) => p.id).join(', ')}${openPos.length > 5 ? ', ...' : ''})`);
    }
    return res.status(409).json({
      error: `SKU '${target.sku}' cannot be deleted yet: ${reasons.join('; ')}. Clear these first.`,
      code: 'SKU_IN_USE'
    });
  }

  // Empty lots (0 on hand, nothing reserved) are removed with the SKU so nothing points at a missing product.
  const emptyLots = batchesState.filter((b) => b.sku.toLowerCase() === key);
  for (let i = batchesState.length - 1; i >= 0; i--) {
    if (batchesState[i].sku.toLowerCase() === key) batchesState.splice(i, 1);
  }
  skusState.splice(index, 1);

  auditLogsState.unshift({
    id: `AUD-${uid()}`,
    timestamp: nowStamp(),
    userId: me.id,
    userName: me.name,
    userRole: me.role,
    actionCategory: 'INVENTORY',
    actionType: 'SKU_DELETED',
    targetEntity: target.sku,
    details: `Deleted SKU '${target.sku}' (${target.name}, category '${target.category}', unit price ${typeof target.unitCost === 'number' ? target.unitCost.toFixed(2) : 'not set'}).${emptyLots.length ? ` Also removed ${emptyLots.length} empty lot record${emptyLots.length > 1 ? 's' : ''}.` : ''}`,
    severity: 'WARNING'
  });

  res.json({ success: true, deleted: target.sku, removedEmptyLots: emptyLots.length });
});

// DELETE /api/batches/:id - Admin only: delete one empty batch/lot record.
// Only empty lots can go: 0 on hand and not named on any open sales order.
// To remove a lot that still has stock, do a Stock Take Adjustment to 0 first,
// so the write-off is recorded as its own stock movement.
// Past stock movements for the batch number are kept for traceability.
app.delete('/api/batches/:id', (req, res) => {
  const me = (req as any).user as StoredUser;
  if (!me || me.role !== 'Admin') {
    return res.status(403).json({ error: 'Only an Admin can delete a lot.' });
  }
  const id = String(req.params.id || '').trim();
  const index = batchesState.findIndex((b) => b.id === id);
  if (index === -1) {
    return res.status(404).json({ error: `Lot '${id}' was not found. It may already have been deleted. Refresh the page.` });
  }
  const lot = batchesState[index];
  const onHand = Number(lot.quantityOnHand) || 0;

  if (onHand !== 0) {
    return res.status(409).json({
      error: `Lot ${lot.batchNo} (${lot.sku}) still has ${onHand} on hand. Use Adjust to set it to 0 first, then delete it.`,
      code: 'LOT_NOT_EMPTY'
    });
  }

  // Sales orders reserve stock per SKU, and the system spreads that reservation over the
  // SKU's lots by best-before date on every change (any shortfall lands on the last lot,
  // even an empty one). So a reservation on an empty lot is not a real hold on it; after the
  // delete the reservation is simply spread over the remaining lots again.
  // An open order that names this exact lot does block the delete.
  const skuKey = String(lot.sku).toLowerCase();
  const openOrders = ordersState.filter(
    (o) =>
      o.status !== 'CANCELLED' && o.status !== 'COMPLETED' && o.status !== 'DONE' &&
      (o.items || []).some((i) => String(i.sku).toLowerCase() === skuKey && i.allocatedBatchNo === lot.batchNo)
  );
  if (openOrders.length) {
    const names = openOrders.slice(0, 5).map((o) => o.salesOrderNo || o.id).join(', ');
    return res.status(409).json({
      error: `Lot ${lot.batchNo} (${lot.sku}) is named on open sales order${openOrders.length > 1 ? 's' : ''} ${names}${openOrders.length > 5 ? ', ...' : ''}. Change that order's allocation first.`,
      code: 'LOT_ALLOCATED'
    });
  }

  batchesState.splice(index, 1);
  syncInventoryAndMatrixState();

  auditLogsState.unshift({
    id: `AUD-${uid()}`,
    timestamp: nowStamp(),
    userId: me.id,
    userName: me.name,
    userRole: me.role,
    actionCategory: 'INVENTORY',
    actionType: 'LOT_DELETED',
    targetEntity: `Batch ${lot.batchNo}`,
    details: `Deleted empty lot ${lot.batchNo} of SKU ${lot.sku} (${lot.itemName}), bin ${lot.locationId}, best before ${lot.bestBeforeDate}, supplier ${lot.supplier || 'not set'}. Past stock movements for this batch are kept.`,
    severity: 'WARNING'
  });

  res.json({ success: true, deletedId: lot.id, batchNo: lot.batchNo, sku: lot.sku });
});

// PUT /api/sku-pricing - Admin-only: change the unit price (unitCost) of one or more SKUs.
// Body: { updates: [{ sku: 'SKU-1001', unitCost: 12.5 }, ...] }
// Only the SKU's own price changes; lots already in stock keep the cost they were received at.
app.put('/api/sku-pricing', (req, res) => {
  const me = (req as any).user as StoredUser;
  if (!me || me.role !== 'Admin') {
    return res.status(403).json({ error: 'Only an Admin can change SKU unit prices.' });
  }

  const updates = req.body?.updates;
  if (!Array.isArray(updates) || updates.length === 0) {
    return res.status(400).json({ error: 'No price changes were sent.' });
  }
  if (updates.length > 5000) {
    return res.status(400).json({ error: 'Too many price changes in one save (limit 5000).' });
  }

  // Check every row first, so either all prices are saved or none are.
  const planned: Array<{ index: number; oldCost: number | undefined; newCost: number }> = [];
  const seen = new Set<string>();
  for (const u of updates) {
    const code = String(u?.sku ?? '').trim();
    if (!code) return res.status(400).json({ error: 'Each price change needs a SKU code.' });
    const key = code.toLowerCase();
    if (seen.has(key)) return res.status(400).json({ error: `SKU '${code}' appears more than once.` });
    seen.add(key);

    const raw = u?.unitCost;
    const cost = typeof raw === 'string' ? Number(raw.trim()) : Number(raw);
    if (raw === null || raw === undefined || (typeof raw === 'string' && raw.trim() === '') || !Number.isFinite(cost)) {
      return res.status(400).json({ error: `Unit price for '${code}' is not a valid number.` });
    }
    if (cost < 0) return res.status(400).json({ error: `Unit price for '${code}' cannot be negative.` });
    if (cost > 10_000_000) return res.status(400).json({ error: `Unit price for '${code}' is too large.` });

    const index = skusState.findIndex((s) => s.sku.toLowerCase() === key);
    if (index === -1) return res.status(404).json({ error: `SKU '${code}' not found in catalog.` });

    const rounded = Math.round(cost * 100) / 100;
    const oldCost = skusState[index].unitCost;
    if (oldCost === rounded) continue; // unchanged
    planned.push({ index, oldCost, newCost: rounded });
  }

  const changed: ProductSKU[] = [];
  for (const p of planned) {
    const before = skusState[p.index];
    const after: ProductSKU = { ...before, unitCost: p.newCost };
    skusState[p.index] = after;
    changed.push(after);

    const oldText = typeof p.oldCost === 'number' ? p.oldCost.toFixed(2) : 'not set';
    auditLogsState.unshift({
      id: `AUD-${uid()}`,
      timestamp: nowStamp(),
      userId: me.id,
      userName: me.name,
      userRole: me.role,
      actionCategory: 'INVENTORY',
      actionType: 'SKU_PRICE_UPDATED',
      targetEntity: after.sku,
      details: `Unit price of '${after.sku}' (${after.name}) changed from ${oldText} to ${p.newCost.toFixed(2)}.`,
      severity: 'INFO'
    });
  }

  res.json({ success: true, updatedCount: changed.length, skus: changed });
});

// PUT /api/sku-units-per-carton - set units per carton of many SKUs (Import Pack Sizes). All or nothing.
// Body: { updates: [{ sku: 'ML221101', unitsPerCarton: 3 }, ...] }. Nothing else of the SKU changes.
app.put('/api/sku-units-per-carton', (req, res) => {
  const updates = req.body?.updates;
  if (!Array.isArray(updates) || updates.length === 0 || updates.length > 5000) {
    return res.status(400).json({ error: 'Send between 1 and 5000 pack sizes.' });
  }
  const planned: Array<{ index: number; units: number }> = [];
  const seen = new Set<string>();
  for (const u of updates) {
    const code = String(u?.sku ?? '').trim();
    const key = code.toLowerCase();
    if (!code) return res.status(400).json({ error: 'Each pack size needs a SKU code.' });
    if (seen.has(key)) return res.status(400).json({ error: `SKU '${code}' appears more than once.` });
    seen.add(key);
    const units = parseUnitsPerCarton(u?.unitsPerCarton);
    if (!units.ok || units.value === undefined) {
      return res.status(400).json({ error: `Units per carton for '${code}' must be a whole number, 1 or more.` });
    }
    const index = skusState.findIndex((s) => s.sku.toLowerCase() === key);
    if (index === -1) return res.status(404).json({ error: `SKU '${code}' not found in catalog.` });
    if (skusState[index].unitsPerCarton !== units.value) planned.push({ index, units: units.value });
  }

  const me = (req as any).user as StoredUser | undefined;
  for (const { index, units } of planned) {
    const before = skusState[index];
    skusState[index] = { ...before, unitsPerCarton: units };
    auditLogsState.unshift({
      id: `AUD-${uid()}`,
      timestamp: nowStamp(),
      userId: me?.id || 'SYSTEM',
      userName: me?.name || 'System',
      userRole: me?.role || 'Admin',
      actionCategory: 'INVENTORY',
      actionType: 'SKU_UPDATED',
      targetEntity: before.sku,
      details: `Units per carton of '${before.sku}' changed from ${before.unitsPerCarton ?? 'not set'} to ${units} (pack size import).`,
      severity: 'INFO'
    });
  }
  res.json({ success: true, updatedCount: planned.length });
});

// PUT /api/categories/rename - Rename an existing category globally across all SKUs and Batches
app.put('/api/categories/rename', (req, res) => {
  const { oldCategory, newCategory } = req.body;

  if (!oldCategory || !newCategory || !oldCategory.trim() || !newCategory.trim()) {
    return res.status(400).json({ error: 'Both oldCategory and newCategory are required.' });
  }

  const oldCatClean = oldCategory.trim();
  const newCatClean = newCategory.trim();

  let skuCount = 0;
  skusState.forEach((s) => {
    if (s.category.toLowerCase() === oldCatClean.toLowerCase()) {
      s.category = newCatClean;
      skuCount++;
    }
  });

  let batchCount = 0;
  batchesState.forEach((b) => {
    if (b.category && b.category.toLowerCase() === oldCatClean.toLowerCase()) {
      b.category = newCatClean;
      batchCount++;
    }
  });

  const timestampStr = nowStamp();
  const auditEntry: AuditLogEntry = {
    id: `AUD-${uid()}`,
    timestamp: timestampStr,
    userId: 'USR-ADMIN-101',
    userName: 'Inventory Master',
    userRole: 'Admin',
    actionCategory: 'INVENTORY',
    actionType: 'CATEGORY_RENAMED',
    targetEntity: oldCatClean,
    details: `Globally renamed category '${oldCatClean}' to '${newCatClean}' across ${skuCount} SKUs and ${batchCount} batches.`,
    severity: 'INFO'
  };
  auditLogsState.unshift(auditEntry);

  res.json({
    success: true,
    oldCategory: oldCatClean,
    newCategory: newCatClean,
    updatedSkusCount: skuCount,
    updatedBatchesCount: batchCount,
    auditLog: auditEntry
  });
});

// POST /api/categories/delete - Delete a category and reassign SKUs to a target category
app.post('/api/categories/delete', (req, res) => {
  const { categoryName, reassignTo = 'General Products' } = req.body;

  if (!categoryName || !categoryName.trim()) {
    return res.status(400).json({ error: 'categoryName is required.' });
  }

  const catClean = categoryName.trim();
  const targetCat = reassignTo.trim();

  let skuCount = 0;
  skusState.forEach((s) => {
    if (s.category.toLowerCase() === catClean.toLowerCase()) {
      s.category = targetCat;
      skuCount++;
    }
  });

  let batchCount = 0;
  batchesState.forEach((b) => {
    if (b.category && b.category.toLowerCase() === catClean.toLowerCase()) {
      b.category = targetCat;
      batchCount++;
    }
  });

  if (!deletedCategoriesState.includes(catClean)) {
    deletedCategoriesState.push(catClean);
  }

  const timestampStr = nowStamp();
  const auditEntry: AuditLogEntry = {
    id: `AUD-${uid()}`,
    timestamp: timestampStr,
    userId: 'USR-ADMIN-101',
    userName: 'Inventory Master',
    userRole: 'Admin',
    actionCategory: 'INVENTORY',
    actionType: 'CATEGORY_DELETED',
    targetEntity: catClean,
    details: `Deleted category '${catClean}' and reassigned ${skuCount} SKUs to '${targetCat}'.`,
    severity: 'WARNING'
  };
  auditLogsState.unshift(auditEntry);

  res.json({
    success: true,
    deletedCategory: catClean,
    reassignedTo: targetCat,
    updatedSkusCount: skuCount,
    updatedBatchesCount: batchCount,
    auditLog: auditEntry
  });
});

// POST /api/locations - Create a new Warehouse Facility Bin Location
app.post('/api/locations', (req, res) => {
  const { aisle, rack, shelf, bin, zone, capacityKg, gridX, gridY } = req.body;

  if (!aisle || !rack || !shelf || !bin || !zone) {
    return res.status(400).json({ error: 'Missing required location fields: aisle, rack, shelf, bin, zone' });
  }

  const rackNum = Number(rack);
  const shelfNum = Number(shelf);
  const aisleUpper = String(aisle).trim().toUpperCase();
  const binStr = String(bin).trim().padStart(2, '0');
  const id = `${aisleUpper}-${String(rackNum).padStart(2, '0')}-${binStr}`;

  const existing = locationsState.find((l) => l.id === id);
  if (existing) {
    return res.status(400).json({ error: `Location ID ${id} already exists in warehouse grid.` });
  }

  const newLoc = {
    id,
    aisle: aisleUpper,
    rack: rackNum,
    shelf: shelfNum,
    bin: binStr,
    zone: zone || 'DRY',
    gridX: gridX || (aisleUpper === 'A' ? 2 : aisleUpper === 'B' ? 6 : aisleUpper === 'C' ? 10 : 14),
    gridY: gridY || (rackNum * 2),
    capacityKg: Number(capacityKg) || 500,
    currentKg: 0
  };

  locationsState.push(newLoc);

  const timestampStr = nowStamp();
  auditLogsState.unshift({
    id: `AUD-${uid()}`,
    timestamp: timestampStr,
    userId: 'USR-ADMIN-101',
    userName: 'Warehouse Administrator',
    userRole: 'Admin',
    actionCategory: 'INVENTORY',
    actionType: 'LOCATION_CREATED',
    targetEntity: id,
    details: `Created new Putaway Bin Location ${id} in Zone ${zone} (Aisle ${aisleUpper}, Rack ${rackNum}, Capacity ${newLoc.capacityKg}kg).`,
    severity: 'INFO'
  });

  res.json({ success: true, location: newLoc, locations: locationsState });
});

// PUT /api/locations/:id - Update an existing Warehouse Bin Location
app.put('/api/locations/:id', (req, res) => {
  const { id } = req.params;
  const index = locationsState.findIndex((l) => l.id === id);

  if (index === -1) {
    return res.status(404).json({ error: `Location ID ${id} not found.` });
  }

  locationsState[index] = {
    ...locationsState[index],
    ...req.body
  };

  res.json({ success: true, location: locationsState[index], locations: locationsState });
});

// DELETE /api/locations/:id - Delete a Warehouse Bin Location
app.delete('/api/locations/:id', (req, res) => {
  const { id } = req.params;
  const decodedId = decodeURIComponent(id);
  const index = locationsState.findIndex((l) => l.id === decodedId || l.id === id);

  if (index === -1) {
    return res.status(404).json({ error: `Location ID ${decodedId} not found.` });
  }

  // Refuse to delete a bin that still holds stock (it would disappear from picking routes).
  const stillInside = batchesState.filter((b) => b.locationId === locationsState[index].id && b.quantityOnHand > 0);
  if (stillInside.length > 0) {
    return res.status(400).json({
      error: `Location ${locationsState[index].id} still holds stock (${stillInside.map((b) => `${b.batchNo} x${b.quantityOnHand}`).join(', ')}). Move or adjust it first.`
    });
  }

  const removed = locationsState.splice(index, 1)[0];

  const timestampStr = nowStamp();
  auditLogsState.unshift({
    id: `AUD-${uid()}`,
    timestamp: timestampStr,
    userId: 'USR-ADMIN-101',
    userName: 'Warehouse Administrator',
    userRole: 'Admin',
    actionCategory: 'INVENTORY',
    actionType: 'LOCATION_DELETED',
    targetEntity: removed.id,
    details: `Deleted Warehouse Bin Location ${removed.id}.`,
    severity: 'WARNING'
  });

  res.json({ success: true, deletedId: removed.id, locations: locationsState });
});

// ==========================================
// WAREHOUSE FACILITIES API
// ==========================================

// GET /api/facilities
app.get('/api/facilities', (req, res) => {
  res.json(facilitiesState);
});

// POST /api/facilities - Create new warehouse facility
app.post('/api/facilities', (req, res) => {
  const { code, name, address, managerName, contactPhone, status, totalAreaSqFt } = req.body;

  if (!code || !name) {
    return res.status(400).json({ error: 'Facility code and name are required.' });
  }

  const existing = facilitiesState.find((f) => f.code.toUpperCase() === String(code).trim().toUpperCase());
  if (existing) {
    return res.status(400).json({ error: `Facility with code '${code}' already exists.` });
  }

  const newFacility: WarehouseFacility = {
    id: numId('FAC', facilitiesState), // never reuses an id (lots point to it)
    code: String(code).trim().toUpperCase(),
    name: String(name).trim(),
    address: address || '',
    managerName: managerName || 'Unassigned',
    contactPhone: contactPhone || '',
    status: status || 'ACTIVE',
    totalAreaSqFt: Number(totalAreaSqFt) || 25000
  };

  facilitiesState.push(newFacility);

  const timestampStr = nowStamp();
  auditLogsState.unshift({
    id: `AUD-${uid()}`,
    timestamp: timestampStr,
    userId: 'USR-ADMIN-101',
    userName: 'Warehouse Administrator',
    userRole: 'Admin',
    actionCategory: 'INVENTORY',
    actionType: 'FACILITY_CREATED',
    targetEntity: newFacility.id,
    details: `Created new Warehouse Facility '${newFacility.name}' (${newFacility.code}).`,
    severity: 'INFO'
  });

  res.json({ success: true, facility: newFacility, facilities: facilitiesState });
});

// PUT /api/facilities/:id - Update facility profile
app.put('/api/facilities/:id', (req, res) => {
  const { id } = req.params;
  const index = facilitiesState.findIndex((f) => f.id === id || f.code === id);

  if (index === -1) {
    return res.status(404).json({ error: `Facility '${id}' not found.` });
  }

  facilitiesState[index] = {
    ...facilitiesState[index],
    ...req.body,
    id: facilitiesState[index].id // lots point to the id, so it never changes
  };

  const timestampStr = nowStamp();
  auditLogsState.unshift({
    id: `AUD-${uid()}`,
    timestamp: timestampStr,
    userId: 'USR-ADMIN-101',
    userName: 'Warehouse Administrator',
    userRole: 'Admin',
    actionCategory: 'INVENTORY',
    actionType: 'FACILITY_UPDATED',
    targetEntity: facilitiesState[index].id,
    details: `Updated Warehouse Facility profile '${facilitiesState[index].name}' (${facilitiesState[index].code}).`,
    severity: 'INFO'
  });

  res.json({ success: true, facility: facilitiesState[index], facilities: facilitiesState });
});

// DELETE /api/facilities/:id - Delete facility
app.delete('/api/facilities/:id', (req, res) => {
  const { id } = req.params;
  const decodedId = decodeURIComponent(id);
  const index = facilitiesState.findIndex((f) => f.id === decodedId || f.code === decodedId || f.id === id || f.code === id);

  if (index === -1) {
    return res.status(404).json({ error: `Facility '${decodedId}' not found.` });
  }

  const facId = facilitiesState[index].id;
  const lotsHere = batchesState.filter((b) => b.facilityId === facId && b.quantityOnHand !== 0);
  if (lotsHere.length > 0) {
    return res.status(400).json({
      error: `Facility '${facilitiesState[index].name}' still holds ${lotsHere.length} lot(s) with stock. Move or use up that stock first.`
    });
  }
  if (facilitiesState.length <= 1) {
    return res.status(400).json({ error: 'Keep at least one facility: every lot must belong to one.' });
  }
  const deletedFacility = facilitiesState.splice(index, 1)[0];
  // Empty lots of the deleted facility move to the default facility.
  batchesState.forEach((b) => {
    if (b.facilityId === facId) b.facilityId = defaultFacilityId();
  });

  const timestampStr = nowStamp();
  auditLogsState.unshift({
    id: `AUD-${uid()}`,
    timestamp: timestampStr,
    userId: 'USR-ADMIN-101',
    userName: 'Warehouse Administrator',
    userRole: 'Admin',
    actionCategory: 'INVENTORY',
    actionType: 'FACILITY_DELETED',
    targetEntity: decodedId,
    details: `Deleted Warehouse Facility '${deletedFacility.name}' (${deletedFacility.code}).`,
    severity: 'WARNING'
  });

  res.json({ success: true, deletedId: decodedId, facilities: facilitiesState });
});

// ==========================================
// STORAGE ZONES API
// ==========================================

// GET /api/zones
app.get('/api/zones', (req, res) => {
  res.json(zonesState);
});

// POST /api/zones - Create new storage zone
app.post('/api/zones', (req, res) => {
  const { code, title, temperatureRange, description, aisle, icon, themeColor, facilityId, maxCapacityKg } = req.body;

  if (!code || !title) {
    return res.status(400).json({ error: 'Zone code and title are required.' });
  }

  const zoneCodeClean = String(code).trim().toUpperCase().replace(/\s+/g, '_');
  const existing = zonesState.find((z) => z.code === zoneCodeClean);

  if (existing) {
    return res.status(400).json({ error: `Storage zone with code '${zoneCodeClean}' already exists.` });
  }

  const newZone: StorageZone = {
    code: zoneCodeClean,
    title: String(title).trim(),
    temperatureRange: temperatureRange || 'Ambient',
    description: description || '',
    aisle: aisle || 'Aisle A',
    icon: icon || '📦',
    themeColor: themeColor || 'emerald',
    facilityId: facilityId || 'FAC-01',
    maxCapacityKg: Number(maxCapacityKg) || 10000
  };

  zonesState.push(newZone);

  const timestampStr = nowStamp();
  auditLogsState.unshift({
    id: `AUD-${uid()}`,
    timestamp: timestampStr,
    userId: 'USR-ADMIN-101',
    userName: 'Warehouse Administrator',
    userRole: 'Admin',
    actionCategory: 'INVENTORY',
    actionType: 'ZONE_CREATED',
    targetEntity: zoneCodeClean,
    details: `Created new Storage Zone '${newZone.title}' (${zoneCodeClean}).`,
    severity: 'INFO'
  });

  res.json({ success: true, zone: newZone, zones: zonesState });
});

// PUT /api/zones/:code - Update storage zone details
app.put('/api/zones/:code', (req, res) => {
  const { code } = req.params;
  const index = zonesState.findIndex((z) => z.code === code);

  if (index === -1) {
    return res.status(404).json({ error: `Storage zone '${code}' not found.` });
  }

  zonesState[index] = {
    ...zonesState[index],
    ...req.body
  };

  const timestampStr = nowStamp();
  auditLogsState.unshift({
    id: `AUD-${uid()}`,
    timestamp: timestampStr,
    userId: 'USR-ADMIN-101',
    userName: 'Warehouse Administrator',
    userRole: 'Admin',
    actionCategory: 'INVENTORY',
    actionType: 'ZONE_UPDATED',
    targetEntity: code,
    details: `Updated Storage Zone settings for '${zonesState[index].title}' (${code}).`,
    severity: 'INFO'
  });

  res.json({ success: true, zone: zonesState[index], zones: zonesState });
});

// DELETE /api/zones/:code - Delete storage zone
app.delete('/api/zones/:code', (req, res) => {
  const { code } = req.params;
  const decodedCode = decodeURIComponent(code);
  const index = zonesState.findIndex((z) => z.code === decodedCode || z.code === code);

  if (index === -1) {
    return res.status(404).json({ error: `Storage zone '${decodedCode}' not found.` });
  }

  // Safely reassign locations bound to this zone to 'DRY'
  locationsState.forEach((l) => {
    if (l.zone === zonesState[index].code || l.zone === code) {
      l.zone = 'DRY';
    }
  });

  const deletedZone = zonesState.splice(index, 1)[0];

  const timestampStr = nowStamp();
  auditLogsState.unshift({
    id: `AUD-${uid()}`,
    timestamp: timestampStr,
    userId: 'USR-ADMIN-101',
    userName: 'Warehouse Administrator',
    userRole: 'Admin',
    actionCategory: 'INVENTORY',
    actionType: 'ZONE_DELETED',
    targetEntity: decodedCode,
    details: `Deleted Storage Zone '${deletedZone.title}' (${decodedCode}).`,
    severity: 'WARNING'
  });

  res.json({ success: true, deletedCode: decodedCode, zones: zonesState });
});

// POST /api/purchase-orders - Generate purchase order for low-stock SKU
app.post('/api/purchase-orders', (req, res) => {
  const { sku, itemName, supplier, reorderQuantity, unitCost, expectedDeliveryDate, generatedBy, destinationLocationId, notes } = req.body;

  if (!sku || !reorderQuantity) {
    return res.status(400).json({ error: 'Missing required parameters: sku and reorderQuantity' });
  }

  const skuObj = skusState.find((s) => s.sku === sku);
  if (!skuObj) {
    return res.status(404).json({ error: `SKU '${sku}' not found in catalog.` });
  }
  // The PO price always comes from the SKU's price in Unit Pricing (whatever the screen sent is ignored).
  if (typeof skuObj.unitCost !== 'number' || !Number.isFinite(skuObj.unitCost)) {
    return res.status(400).json({
      error: `SKU '${sku}' has no unit price yet. An Admin must set it under Inventory > Unit Pricing before a PO can be raised.`
    });
  }
  const finalQty = Number(reorderQuantity);
  if (!Number.isFinite(finalQty) || finalQty <= 0) {
    return res.status(400).json({ error: 'Order quantity must be a number above 0.' });
  }
  const matchedBatch = batchesState.find((b) => b.sku === sku);
  const timestampStr = nowStamp();
  const newPoId = numId('PO-2026', purchaseOrdersState);

  const finalCost = skuObj.unitCost;

  const newPo: PurchaseOrder = {
    id: newPoId,
    createdAt: timestampStr,
    sku,
    itemName: itemName || skuObj?.name || 'Reorder Product',
    supplier: supplier || matchedBatch?.supplier || 'Primary Global Logistics',
    reorderQuantity: finalQty,
    unitCost: finalCost,
    totalCost: finalQty * finalCost,
    expectedDeliveryDate: expectedDeliveryDate || new Date(Date.now() + 5 * 86400000).toISOString().split('T')[0],
    status: 'ISSUED',
    generatedBy: generatedBy || 'Warehouse',
    destinationLocationId: SHOW_BIN_LOCATIONS ? destinationLocationId || matchedBatch?.locationId || 'A-01-01' : UNASSIGNED_BIN_ID,
    notes: notes || `Auto-PO generated for SKU ${sku} due to low stock / reorder threshold reached.`
  };

  purchaseOrdersState.unshift(newPo);

  // Add an audit log entry for this purchase order creation
  const auditEntry: AuditLogEntry = {
    id: `AUD-${uid()}`,
    timestamp: timestampStr,
    userId: 'USR-ADMIN-101',
    userName: generatedBy || 'Warehouse',
    userRole: 'Admin',
    actionCategory: 'INBOUND',
    actionType: 'PURCHASE_ORDER_GENERATED',
    targetEntity: newPoId,
    details: `Generated Purchase Order ${newPoId} for ${finalQty} units of ${newPo.itemName} (${sku}) at $${finalCost}/unit (Total: $${(finalQty * finalCost).toFixed(2)}).`,
    severity: 'INFO'
  };
  auditLogsState.unshift(auditEntry);

  res.json({ success: true, purchaseOrder: newPo, auditLog: auditEntry });
});

// DELETE /api/purchase-orders/:id - Delete a purchase order
app.delete('/api/purchase-orders/:id', (req, res) => {
  const { id } = req.params;
  const decodedId = decodeURIComponent(id);

  const existingIndex = purchaseOrdersState.findIndex((po) => po.id === decodedId);
  if (existingIndex === -1) {
    return res.status(404).json({ error: `Purchase Order '${decodedId}' not found.` });
  }

  const removedPo = purchaseOrdersState[existingIndex];
  purchaseOrdersState.splice(existingIndex, 1);

  const timestampStr = nowStamp();
  const auditEntry: AuditLogEntry = {
    id: `AUD-${uid()}`,
    timestamp: timestampStr,
    userId: 'USR-ADMIN-101',
    userName: 'Warehouse',
    userRole: 'Admin',
    actionCategory: 'INBOUND',
    actionType: 'PURCHASE_ORDER_DELETED',
    targetEntity: decodedId,
    details: `Deleted Purchase Order ${decodedId} for ${removedPo.reorderQuantity} units of ${removedPo.itemName} (${removedPo.sku}).`,
    severity: 'WARNING'
  };
  auditLogsState.unshift(auditEntry);

  res.json({ success: true, deletedId: decodedId, auditLog: auditEntry });
});

// DELETE /api/stock-movements - Clear all stock movement logs
app.delete('/api/stock-movements', (req, res) => {
  const previousCount = stockMovementsState.length;
  stockMovementsState = [];

  const timestampStr = nowStamp();
  const auditEntry: AuditLogEntry = {
    id: `AUD-${uid()}`,
    timestamp: timestampStr,
    userId: 'USR-ADMIN-101',
    userName: 'Warehouse',
    userRole: 'Admin',
    actionCategory: 'INVENTORY',
    actionType: 'STOCK_MOVEMENTS_CLEARED',
    targetEntity: 'Stock Movement Stream',
    details: `Cleared ${previousCount} stock movement log records from system stream.`,
    severity: 'WARNING'
  };
  auditLogsState.unshift(auditEntry);

  res.json({ success: true, clearedCount: previousCount, stockMovements: [], auditLog: auditEntry });
});

// ==========================================
// USER PROFILE MANAGEMENT API ROUTES
// ==========================================

/** Is this one of the roles in the Role Permissions Matrix? */
function roleExists(role: unknown): boolean {
  return typeof role === 'string' && Object.prototype.hasOwnProperty.call(rolePermsState, role);
}

// GET /api/users - Fetch all team member profiles (never includes password data)
app.get('/api/users', (req, res) => {
  res.json(usersState.map(publicUser));
});

// POST /api/users - Create a new team member profile (with a starting password)
app.post('/api/users', (req, res) => {
  const { name, email, role, department, shift, badgeCode, password } = req.body;

  if (!name || !name.trim() || !email || !email.trim() || !role) {
    return res.status(400).json({ error: 'Name, email, and role are required fields.' });
  }
  if (!roleExists(role)) {
    return res.status(400).json({ error: `Unknown role '${role}'.` });
  }
  const problem = passwordProblem(password);
  if (problem) return res.status(400).json({ error: problem });
  if (usersState.some((u) => u.email.toLowerCase() === email.trim().toLowerCase())) {
    return res.status(400).json({ error: `A user with e-mail ${email.trim()} already exists.` });
  }

  const newUser: StoredUser = {
    id: numId('USR', usersState),
    name: name.trim(),
    email: email.trim(),
    role: role as UserRole,
    department: department?.trim() || 'Warehouse Operations',
    shift: shift?.trim() || 'First Shift (07:00 - 15:30)',
    badgeCode: badgeCode?.trim() || `BDG-${Math.floor(1000 + Math.random() * 9000)}`,
    passwordHash: hashPassword(password),
    mustChangePassword: true // the starting password is temporary
  };

  usersState.push(newUser);

  const auditEntry: AuditLogEntry = {
    id: `AUD-${uid()}`,
    timestamp: nowStamp(),
    userId: 'USR-ADMIN-101',
    userName: 'System Administrator',
    userRole: 'Admin',
    actionCategory: 'ROLE_MANAGEMENT',
    actionType: 'USER_CREATED',
    targetEntity: newUser.name,
    details: `Created new team member profile for ${newUser.name} (${newUser.role}, ${newUser.email}).`,
    severity: 'INFO'
  };
  auditLogsState.unshift(auditEntry);

  res.json({ success: true, user: publicUser(newUser), auditLog: auditEntry });
});

// PUT /api/users/:id - Update an existing team member profile (optionally reset the password)
app.put('/api/users/:id', (req, res) => {
  const { id } = req.params;
  const { name, email, role, department, shift, badgeCode, password } = req.body;

  const userIndex = usersState.findIndex((u) => u.id === id);
  if (userIndex === -1) {
    return res.status(404).json({ error: `User profile ${id} not found.` });
  }
  // Without the "manage settings" right you may only edit your own details - not role or password.
  const caller = (req as any).user as StoredUser;
  if (!isAllowed(caller.role, ['settings:manage'], rolePermsState)) {
    if (caller.id !== id) return res.status(403).json({ error: 'You can only edit your own profile.' });
    if (role !== undefined && role !== caller.role) return res.status(403).json({ error: 'Only an administrator can change a role.' });
    if (password) return res.status(403).json({ error: 'Use "Change password" to change your own password.' });
  }
  if (role !== undefined && !roleExists(role)) {
    return res.status(400).json({ error: `Unknown role '${role}'.` });
  }
  if (password !== undefined && password !== '') {
    const problem = passwordProblem(password);
    if (problem) return res.status(400).json({ error: problem });
  }
  if (email !== undefined && usersState.some((u, i) => i !== userIndex && u.email.toLowerCase() === String(email).trim().toLowerCase())) {
    return res.status(400).json({ error: `A user with e-mail ${String(email).trim()} already exists.` });
  }

  const existingUser = usersState[userIndex];
  // Never remove the last administrator.
  if (role !== undefined && role !== 'Admin' && existingUser.role === 'Admin' && usersState.filter((u) => u.role === 'Admin' && !u.disabled).length <= 1) {
    return res.status(400).json({ error: 'There must be at least one Admin. Make someone else Admin first.' });
  }

  const updatedUser: StoredUser = {
    ...existingUser,
    name: name !== undefined ? name.trim() : existingUser.name,
    email: email !== undefined ? email.trim() : existingUser.email,
    role: role !== undefined ? (role as UserRole) : existingUser.role,
    department: department !== undefined ? department.trim() : existingUser.department,
    shift: shift !== undefined ? shift.trim() : existingUser.shift,
    badgeCode: badgeCode !== undefined ? badgeCode.trim() : existingUser.badgeCode,
    passwordHash: password ? hashPassword(password) : existingUser.passwordHash,
    // A password set by an Admin for someone else is temporary; setting your own is not.
    mustChangePassword: password ? caller.id !== id : existingUser.mustChangePassword
  };

  usersState[userIndex] = updatedUser;

  const auditEntry: AuditLogEntry = {
    id: `AUD-${uid()}`,
    timestamp: nowStamp(),
    userId: 'USR-ADMIN-101',
    userName: 'System Administrator',
    userRole: 'Admin',
    actionCategory: 'ROLE_MANAGEMENT',
    actionType: password ? 'USER_PASSWORD_RESET' : 'USER_PROFILE_UPDATED',
    targetEntity: updatedUser.name,
    details: `Updated team member profile for ${updatedUser.name} (${updatedUser.role}, ${updatedUser.email}).${password ? ' Password was reset.' : ''}`,
    severity: 'INFO'
  };
  auditLogsState.unshift(auditEntry);

  res.json({ success: true, user: publicUser(updatedUser), auditLog: auditEntry });
});

// DELETE /api/users/:id - Delete a team member profile
app.delete('/api/users/:id', (req, res) => {
  const { id } = req.params;

  const targetUser = usersState.find((u) => u.id === id);
  if (!targetUser) {
    return res.status(404).json({ error: `User profile ${id} not found.` });
  }
  if (usersState.length <= 1) {
    return res.status(400).json({ error: 'Cannot delete the only remaining user in the system.' });
  }
  if (targetUser.role === 'Admin' && usersState.filter((u) => u.role === 'Admin' && !u.disabled).length <= 1) {
    return res.status(400).json({ error: 'Cannot delete the last Admin.' });
  }
  if (targetUser.id === (req as any).user?.id) {
    return res.status(400).json({ error: 'You cannot delete your own account while signed in.' });
  }

  usersState = usersState.filter((u) => u.id !== id);

  const auditEntry: AuditLogEntry = {
    id: `AUD-${uid()}`,
    timestamp: nowStamp(),
    userId: 'USR-ADMIN-101',
    userName: 'System Administrator',
    userRole: 'Admin',
    actionCategory: 'ROLE_MANAGEMENT',
    actionType: 'USER_DELETED',
    targetEntity: targetUser.name,
    details: `Deleted team member profile for ${targetUser.name} (${targetUser.role}).`,
    severity: 'WARNING'
  };
  auditLogsState.unshift(auditEntry);

  res.json({ success: true, deletedId: id, auditLog: auditEntry });
});

// GET /api/orders - Get orders
app.get('/api/orders', (req, res) => {
  res.json(ordersState);
});

// Helper function to sync reserved stock & Catcher Gourmet Internal Sheet Balance Matrix across all SKUs based on active batches, orders, and stock movements
function syncInventoryAndMatrixState() {
  const currentMonthCode = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'][new Date().getMonth()];

  // Pre-aggregate active batches by SKU
  const activeBatchesBySku = new Map<string, Batch[]>();
  const batchOnHandBySku = new Map<string, number>();

  batchesState.forEach((batch) => {
    if (batch.status === 'ACTIVE') {
      const existing = activeBatchesBySku.get(batch.sku) || [];
      existing.push(batch);
      activeBatchesBySku.set(batch.sku, existing);

      const currentSum = batchOnHandBySku.get(batch.sku) || 0;
      batchOnHandBySku.set(batch.sku, currentSum + (batch.quantityOnHand || 0));
    }
  });

  // Pre-aggregate stock movements by SKU
  const movementsBySku = new Map<string, { inbound: number; outbound: number }>();
  stockMovementsState.forEach((mov) => {
    const entry = movementsBySku.get(mov.sku) || { inbound: 0, outbound: 0 };
    if (mov.type === 'INBOUND_RECEIVE' || mov.type === 'PUTAWAY') {
      entry.inbound += mov.quantity || 0;
    } else if (mov.type === 'PICKING' || mov.type === 'DISPATCH') {
      entry.outbound += mov.quantity || 0;
    }
    movementsBySku.set(mov.sku, entry);
  });

  // Pre-aggregate reserved stock from open sales orders by SKU
  const reservedStockBySku = new Map<string, number>();
  ordersState.forEach((order) => {
    if (order.status !== 'CANCELLED' && order.status !== 'COMPLETED' && order.status !== 'DONE') {
      order.items.forEach((item) => {
        const itemAlloc = item.allocateQty ?? item.requestedQty ?? 0;
        const itemFulfilled = item.fulfillmentQty ?? item.pickedQty ?? 0;
        const activeAlloc = Math.max(0, itemAlloc - itemFulfilled);
        if (activeAlloc > 0) {
          const currentRes = reservedStockBySku.get(item.sku) || 0;
          reservedStockBySku.set(item.sku, currentRes + activeAlloc);
        }
      });
    }
  });

  const monthsList = [
    'JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'
  ] as const;

  skusState.forEach((skuObj) => {
    const matchingBatches = activeBatchesBySku.get(skuObj.sku) || [];
    const batchOnHand = batchOnHandBySku.get(skuObj.sku) || 0;
    const movs = movementsBySku.get(skuObj.sku) || { inbound: 0, outbound: 0 };
    const skuReserved = reservedStockBySku.get(skuObj.sku) || 0;

    skuObj.reserved = skuReserved;

    const initBal = skuObj.balanceForward ?? skuObj.currentQty ?? batchOnHand;
    skuObj.balanceForward = initBal;

    skuObj.stockIn = movs.inbound > 0 ? (initBal + movs.inbound) : (skuObj.stockIn ?? (initBal + batchOnHand));
    skuObj.stockOut = movs.outbound;

    const realCurrentQty = batchOnHand > 0 || matchingBatches.length > 0 ? batchOnHand : Math.max(0, skuObj.stockIn - skuObj.stockOut);
    skuObj.currentQty = realCurrentQty;
    skuObj.exactQty = realCurrentQty - skuReserved;

    if (!skuObj.monthlyBalances) {
      skuObj.monthlyBalances = {};
    }

    monthsList.forEach((m) => {
      if (skuObj.monthlyBalances![m] === undefined || skuObj.monthlyBalances![m] === null) {
        skuObj.monthlyBalances![m] = realCurrentQty;
      }
    });

    skuObj.monthlyBalances[currentMonthCode as keyof typeof skuObj.monthlyBalances] = realCurrentQty;
  });

  // Re-allocate batches via FEFO for active allocations
  skusState.forEach((skuObj) => {
    let remainingToAlloc = skuObj.reserved || 0;
    const matchingBatches = activeBatchesBySku.get(skuObj.sku) || [];
    if (matchingBatches.length > 0) {
      const sortedBatches = [...matchingBatches].sort(
        (a, b) => new Date(a.bestBeforeDate).getTime() - new Date(b.bestBeforeDate).getTime()
      );

      sortedBatches.forEach((batch, idx) => {
        const isLast = idx === sortedBatches.length - 1;
        let allocForBatch = Math.min(batch.quantityOnHand, remainingToAlloc);
        if (isLast && remainingToAlloc > batch.quantityOnHand) {
          allocForBatch = remainingToAlloc;
        }
        batch.quantityAllocated = allocForBatch;
        batch.quantityAvailable = batch.quantityOnHand - allocForBatch;
        remainingToAlloc -= allocForBatch;
      });
    }
  });
}

// Alias for backward compatibility
const syncReservedStockState = syncInventoryAndMatrixState;

// POST /api/matrix/sync - Force sync Catcher Gourmet Internal Sheet Balance Matrix with Database
app.post('/api/matrix/sync', (req, res) => {
  syncInventoryAndMatrixState();

  const timestampStr = nowStamp();
  const auditEntry: AuditLogEntry = {
    id: `AUD-${uid()}`,
    timestamp: timestampStr,
    userId: 'USR-ADMIN-101',
    userName: 'System Admin',
    userRole: 'Warehouse',
    actionCategory: 'INVENTORY',
    actionType: 'MATRIX_SYNCED',
    targetEntity: 'Catcher Gourmet Internal Sheet Balance Matrix',
    details: `Synchronized Catcher Gourmet Internal Sheet Balance Matrix across ${skusState.length} SKUs with live database batches and stock movement logs.`,
    severity: 'INFO'
  };
  auditLogsState.unshift(auditEntry);

  res.json({
    success: true,
    message: `Successfully synchronized ${skusState.length} SKUs in Catcher Gourmet Internal Sheet Balance Matrix with database`,
    skus: skusState,
    batches: batchesState,
    auditLog: auditEntry
  });
});

// POST /api/sales-orders - Create new Sales Order
app.post('/api/sales-orders', (req, res) => {
  const { salesOrderNo, poNumber, customerName, requiredDeliveryDate, priority, destinationZone, items, remark } = req.body;

  if (!customerName || !items || !Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'Missing required sales order fields: customerName and items array' });
  }

  const timestampStr = nowStamp();
  const soNumber = salesOrderNo || numId('SO-2026', ordersState, (o) => o.salesOrderNo);
  const orderId = numId('ORD', ordersState);

  let totalOrderCtn = 0;
  let totalAllocatedCtn = 0;

  for (const item of items) {
    const q = Number(item?.orderQtyCtn || item?.requestedQty || 0);
    if (!item?.sku || !Number.isFinite(q) || q <= 0) {
      return res.status(400).json({ error: 'Every order line needs a SKU and a quantity greater than 0.' });
    }
    if (!skusState.some((s) => s.sku === item.sku)) {
      return res.status(400).json({ error: `SKU ${item.sku} is not in the catalog.` });
    }
  }

  // You cannot reserve stock you do not have: allocation is capped at what is free.
  const freeLeft = new Map<string, number>();
  const warnings: string[] = [];

  const orderItems = items.map((item: any, idx: number) => {
    const skuObj = skusState.find((s) => s.sku === item.sku);
    const orderQty = Number(item.orderQtyCtn || item.requestedQty || 0);
    const wanted = Number(item.allocateQty !== undefined ? item.allocateQty : orderQty);
    if (!freeLeft.has(item.sku)) freeLeft.set(item.sku, freeStockFor(item.sku, ''));
    const allocQty = Math.max(0, Math.min(wanted, freeLeft.get(item.sku)!));
    freeLeft.set(item.sku, freeLeft.get(item.sku)! - allocQty);
    if (allocQty < wanted) warnings.push(`${item.sku}: only ${allocQty} of ${wanted} could be reserved (not enough free stock).`);

    totalOrderCtn += orderQty;
    totalAllocatedCtn += allocQty;

    return {
      id: `ITEM-${orderId}-${idx + 1}`,
      sku: item.sku,
      itemName: item.itemName || skuObj?.name || item.sku,
      requestedQty: orderQty,
      orderQtyCtn: orderQty,
      allocateQty: allocQty,
      fulfillmentQty: 0,
      outstandingQty: orderQty,
      pickedQty: 0,
      isPicked: false,
      remark: item.remark || ''
    };
  });

  const isFullyAllocated = totalAllocatedCtn >= totalOrderCtn && totalOrderCtn > 0;
  const isPartiallyAllocated = totalAllocatedCtn > 0 && totalAllocatedCtn < totalOrderCtn;

  const newSalesOrder: PickOrder = {
    id: orderId,
    salesOrderNo: soNumber,
    poNumber: poNumber || `PO-${Math.floor(1000 + Math.random() * 9000)}`,
    customerName: customerName.trim(),
    orderDate: timestampStr,
    requiredDeliveryDate: requiredDeliveryDate || new Date(Date.now() + 3 * 86400000).toISOString().split('T')[0],
    status: isFullyAllocated ? 'PENDING' : 'PENDING',
    priority: priority || 'NORMAL',
    destinationZone: destinationZone || 'Outbound Express Bay 1',
    fulfillmentStatus: isFullyAllocated ? 'OUTSTANDING' : isPartiallyAllocated ? 'PARTIAL' : 'OUTSTANDING',
    totalOrderCtn,
    totalAllocatedCtn,
    totalFulfilledCtn: 0,
    totalOutstandingCtn: totalOrderCtn,
    remark: remark || 'New customer sales order created.',
    items: orderItems
  };

  ordersState.unshift(newSalesOrder);

  // Sync reserved stock across catalog
  syncReservedStockState();

  // Audit log
  const auditEntry: AuditLogEntry = {
    id: `AUD-${uid()}`,
    timestamp: timestampStr,
    userId: 'USR-ADMIN-101',
    userName: 'Sales Operations Manager',
    userRole: 'Admin',
    actionCategory: 'INVENTORY',
    actionType: 'SALES_ORDER_CREATED',
    targetEntity: soNumber,
    details: `Created Sales Order ${soNumber} for ${customerName} (${totalOrderCtn} CTN ordered, ${totalAllocatedCtn} CTN allocated/reserved).`,
    severity: 'INFO'
  };
  auditLogsState.unshift(auditEntry);

  res.json({
    success: true,
    order: newSalesOrder,
    warnings,
    skus: skusState,
    batches: batchesState,
    auditLog: auditEntry
  });
});

// PUT /api/sales-orders/:id/allocation - Update allocation quantity & reserve stock
app.put('/api/sales-orders/:id/allocation', (req, res) => {
  const { id } = req.params;
  const { items, remark } = req.body;

  const orderIndex = ordersState.findIndex((o) => o.id === id || o.salesOrderNo === id);
  if (orderIndex === -1) {
    return res.status(404).json({ error: `Sales Order ${id} not found.` });
  }

  const targetOrder = ordersState[orderIndex];
  if (targetOrder.isLocked) {
    return res.status(400).json({ error: `Sales Order ${id} is locked and marked DONE. Unlock it first to modify allocations.` });
  }
  const timestampStr = nowStamp();

  let totalOrderCtn = 0;
  let totalAllocatedCtn = 0;
  let totalFulfilledCtn = 0;

  if (Array.isArray(items)) {
    for (const updateItem of items) {
      for (const f of ['orderQtyCtn', 'requestedQty', 'allocateQty', 'fulfillmentQty']) {
        if (updateItem[f] !== undefined && (!Number.isFinite(Number(updateItem[f])) || Number(updateItem[f]) < 0)) {
          return res.status(400).json({ error: `${f} must be a number, 0 or more.` });
        }
      }
    }
    for (const updateItem of items) {
      const line = targetOrder.items.find((i) => i.sku === updateItem.sku || i.id === updateItem.id);
      if (line && updateItem.allocateQty !== undefined && Number(updateItem.allocateQty) > Number(line.allocateQty ?? 0)) {
        const extra = Number(updateItem.allocateQty) - Number(line.allocateQty ?? 0);
        const free = freeStockFor(line.sku, targetOrder.id) - Math.max(0, Number(line.allocateQty ?? 0) - itemFulfilled(line));
        if (extra > Math.max(0, free)) {
          return res.status(400).json({ error: `Cannot allocate ${updateItem.allocateQty} of ${line.sku}: only ${Math.max(0, Number(line.allocateQty ?? 0) + Math.max(0, free))} can be reserved from current stock.` });
        }
      }
    }
    items.forEach((updateItem: any) => {
      const lineItem = targetOrder.items.find((i) => i.sku === updateItem.sku || i.id === updateItem.id);
      if (lineItem) {
        if (updateItem.orderQtyCtn !== undefined) lineItem.orderQtyCtn = Number(updateItem.orderQtyCtn);
        if (updateItem.requestedQty !== undefined) lineItem.requestedQty = Number(updateItem.requestedQty);
        if (updateItem.allocateQty !== undefined) lineItem.allocateQty = Number(updateItem.allocateQty);
        if (updateItem.fulfillmentQty !== undefined) lineItem.fulfillmentQty = Number(updateItem.fulfillmentQty);
        if (updateItem.remark !== undefined) lineItem.remark = updateItem.remark;

        const orderQty = lineItem.orderQtyCtn ?? lineItem.requestedQty ?? 0;
        const fulQty = lineItem.fulfillmentQty ?? lineItem.pickedQty ?? 0;
        lineItem.outstandingQty = Math.max(0, orderQty - fulQty);
      }
    });
  }

  // Recalculate order totals
  targetOrder.items.forEach((item) => {
    const orderQty = item.orderQtyCtn ?? item.requestedQty ?? 0;
    const allocQty = item.allocateQty ?? 0;
    const fulQty = item.fulfillmentQty ?? item.pickedQty ?? 0;

    totalOrderCtn += orderQty;
    totalAllocatedCtn += allocQty;
    totalFulfilledCtn += fulQty;
  });

  targetOrder.totalOrderCtn = totalOrderCtn;
  targetOrder.totalAllocatedCtn = totalAllocatedCtn;
  targetOrder.totalFulfilledCtn = totalFulfilledCtn;
  targetOrder.totalOutstandingCtn = Math.max(0, totalOrderCtn - totalFulfilledCtn);

  if (remark) {
    targetOrder.remark = remark;
  }

  // Update order fulfillment status
  if (totalFulfilledCtn >= totalOrderCtn && totalOrderCtn > 0) {
    targetOrder.fulfillmentStatus = 'FULFILLED';
    targetOrder.status = 'DONE';
  } else if (totalAllocatedCtn >= totalOrderCtn && totalOrderCtn > 0) {
    targetOrder.fulfillmentStatus = 'OUTSTANDING';
    targetOrder.status = 'PENDING';
  } else {
    targetOrder.fulfillmentStatus = 'PARTIAL';
  }

  // Recalculate global reserved stock & batch allocations
  syncReservedStockState();

  // Audit log
  const auditEntry: AuditLogEntry = {
    id: `AUD-${uid()}`,
    timestamp: timestampStr,
    userId: 'USR-ADMIN-101',
    userName: 'Sales Operations Manager',
    userRole: 'Admin',
    actionCategory: 'INVENTORY',
    actionType: 'SALES_ORDER_ALLOCATION_UPDATED',
    targetEntity: targetOrder.salesOrderNo || targetOrder.id,
    details: `Updated allocation for Sales Order ${targetOrder.salesOrderNo || targetOrder.id}: ${totalAllocatedCtn} CTN allocated / reserved out of ${totalOrderCtn} CTN requested.`,
    severity: 'INFO'
  };
  auditLogsState.unshift(auditEntry);

  res.json({
    success: true,
    order: targetOrder,
    skus: skusState,
    batches: batchesState,
    auditLog: auditEntry
  });
});

// POST /api/sales-orders/:id/auto-allocate - Auto FEFO Allocation (only what is really in stock)
app.post('/api/sales-orders/:id/auto-allocate', (req, res) => {
  const { id } = req.params;

  const targetOrder = ordersState.find((o) => o.id === id || o.salesOrderNo === id);
  if (!targetOrder) {
    return res.status(404).json({ error: `Sales Order ${id} not found.` });
  }
  if (targetOrder.isLocked) {
    return res.status(400).json({ error: `Sales Order ${id} is locked. Unlock it first.` });
  }

  // Shippable stock per SKU, minus what other open orders have already reserved.
  const freeBySku = new Map<string, number>();
  const freeStock = (sku: string) => {
    if (!freeBySku.has(sku)) {
      const onHand = fefoBatches(sku).reduce((sum, b) => sum + b.quantityOnHand, 0);
      freeBySku.set(sku, Math.max(0, onHand - reservedByOthers(sku, targetOrder.id)));
    }
    return freeBySku.get(sku)!;
  };

  const shortages: string[] = [];
  targetOrder.items.forEach((item) => {
    const fulfilled = itemFulfilled(item);
    const stillNeeded = Math.max(0, itemRequested(item) - fulfilled);
    const give = Math.min(stillNeeded, freeStock(item.sku));
    freeBySku.set(item.sku, freeStock(item.sku) - give);
    item.allocateQty = fulfilled + give;
    if (give < stillNeeded) shortages.push(`${item.sku}: short by ${stillNeeded - give}`);
  });

  recalcOrderTotals(targetOrder);
  targetOrder.fulfillmentStatus = shortages.length ? 'PARTIAL' : 'OUTSTANDING';

  // Re-sync reserved stock across system
  syncReservedStockState();

  const timestampStr = nowStamp();
  const auditEntry: AuditLogEntry = {
    id: `AUD-${uid()}`,
    timestamp: timestampStr,
    userId: 'USR-ADMIN-101',
    userName: 'Automated Allocation Engine',
    userRole: 'Admin',
    actionCategory: 'INVENTORY',
    actionType: shortages.length ? 'AUTO_ALLOCATE_PARTIAL' : 'AUTO_ALLOCATE_SUCCESS',
    targetEntity: targetOrder.salesOrderNo || targetOrder.id,
    details: `Auto-allocated FEFO stock for Sales Order ${targetOrder.salesOrderNo || targetOrder.id}. Total allocated: ${targetOrder.totalAllocatedCtn} of ${targetOrder.totalOrderCtn} CTN.${shortages.length ? ' Not enough stock: ' + shortages.join('; ') + '.' : ''}`,
    severity: shortages.length ? 'WARNING' : 'INFO'
  };
  auditLogsState.unshift(auditEntry);

  res.json({
    success: true,
    shortages,
    order: targetOrder,
    skus: skusState,
    batches: batchesState,
    auditLog: auditEntry
  });
});

// DELETE /api/sales-orders/:id - Delete or Cancel Sales Order
app.delete('/api/sales-orders/:id', (req, res) => {
  const { id } = req.params;

  const orderIndex = ordersState.findIndex((o) => o.id === id || o.salesOrderNo === id);
  if (orderIndex === -1) {
    return res.status(404).json({ error: `Sales Order ${id} not found.` });
  }

  const deletedOrder = ordersState[orderIndex];
  if (deletedOrder.isLocked) {
    return res.status(400).json({ error: `Sales Order ${id} is locked and marked DONE. Unlock it first if you wish to delete it.` });
  }
  ordersState.splice(orderIndex, 1);

  // Sync reserved stock state
  syncReservedStockState();

  const timestampStr = nowStamp();
  const auditEntry: AuditLogEntry = {
    id: `AUD-${uid()}`,
    timestamp: timestampStr,
    userId: 'USR-ADMIN-101',
    userName: 'Sales Operations Manager',
    userRole: 'Admin',
    actionCategory: 'INVENTORY',
    actionType: 'SALES_ORDER_DELETED',
    targetEntity: deletedOrder.salesOrderNo || deletedOrder.id,
    details: `Deleted Sales Order ${deletedOrder.salesOrderNo || deletedOrder.id} and released reserved stock allocation.`,
    severity: 'WARNING'
  };
  auditLogsState.unshift(auditEntry);

  res.json({
    success: true,
    deletedId: id,
    skus: skusState,
    batches: batchesState,
    auditLog: auditEntry
  });
});

// POST /api/sales-orders/:id/lock - Lock or unlock a Sales Order
//   Locking marks the order FULFILLED. Any quantity not yet picked is taken out of stock
//   (earliest best-before first). If there is not enough stock the lock is refused, unless
//   the caller sends { forceWithoutStock: true } to lock without touching stock.
app.post('/api/sales-orders/:id/lock', (req, res) => {
  const { id } = req.params;
  const { isLocked, forceWithoutStock } = req.body;

  const targetOrder = ordersState.find((o) => o.id === id || o.salesOrderNo === id);
  if (!targetOrder) {
    return res.status(404).json({ error: `Sales Order ${id} not found.` });
  }

  const shouldLock = isLocked !== undefined ? Boolean(isLocked) : !targetOrder.isLocked;
  const timestampStr = nowStamp();
  const orderRef = targetOrder.salesOrderNo || targetOrder.id;
  const deductions: Array<{ batch: Batch; qty: number; item: (typeof targetOrder.items)[number] }> = [];

  if (shouldLock && !targetOrder.isLocked && !forceWithoutStock) {
    // Work out the stock that still has to leave the warehouse, and check it exists.
    const used = new Map<Batch, number>();
    const missing: string[] = [];
    for (const item of targetOrder.items) {
      let need = Math.max(0, itemRequested(item) - itemFulfilled(item));
      for (const b of fefoBatches(item.sku)) {
        if (need <= 0) break;
        const free = b.quantityOnHand - (used.get(b) || 0);
        if (free <= 0) continue;
        const take = Math.min(free, need);
        used.set(b, (used.get(b) || 0) + take);
        deductions.push({ batch: b, qty: take, item });
        need -= take;
      }
      if (need > 0 && allowNegativeStock) {
        // Negative stock allowed: the shortfall is taken from the last batch used, or the earliest usable batch.
        const lastForItem = [...deductions].reverse().find((d) => d.item === item);
        const target =
          lastForItem?.batch ||
          batchesState
            .filter((b) => b.sku === item.sku && b.status === 'ACTIVE' && !isExpired(b.bestBeforeDate))
            .sort((a, b) => new Date(a.bestBeforeDate).getTime() - new Date(b.bestBeforeDate).getTime())[0];
        if (target) {
          deductions.push({ batch: target, qty: need, item });
          need = 0;
        }
      }
      if (need > 0) missing.push(`${item.sku} (short by ${need})`);
    }
    if (missing.length) {
      return res.status(400).json({
        error: `Cannot lock ${orderRef}: not enough shippable stock for ${missing.join(', ')}. Receive or adjust stock first.`
      });
    }
  }

  targetOrder.isLocked = shouldLock;

  if (shouldLock) {
    targetOrder.status = 'DONE';
    targetOrder.fulfillmentStatus = 'FULFILLED';
    targetOrder.lockedAt = timestampStr;
    targetOrder.lockedBy = (req as any).user?.name;

    // Take the remaining quantity out of stock and log it.
    deductions.forEach(({ batch, qty, item }) => {
      batch.quantityOnHand -= qty;
      batch.quantityAvailable = Math.max(0, batch.quantityOnHand - batch.quantityAllocated);
      stockMovementsState.unshift(
        newMovement({
          type: 'DISPATCH',
          sku: batch.sku,
          itemName: batch.itemName,
          batchNo: batch.batchNo,
          fromLocation: batch.locationId,
          toLocation: targetOrder.destinationZone,
          quantity: qty,
          operator: (req as any).user?.name || 'System',
          referenceDoc: orderRef
        })
      );
      item.fulfillmentQty = itemFulfilled(item) + qty;
    });

    // Mark every line fulfilled.
    targetOrder.items.forEach((item) => {
      const requested = itemRequested(item);
      if (itemFulfilled(item) < requested) item.fulfillmentQty = requested; // only when forced without stock
      item.pickedQty = itemFulfilled(item);
      item.outstandingQty = 0;
      item.isPicked = true;
    });
    recalcOrderTotals(targetOrder);
    targetOrder.totalOutstandingCtn = 0;
  }

  syncReservedStockState();

  const auditEntry: AuditLogEntry = {
    id: `AUD-${uid()}`,
    timestamp: timestampStr,
    userId: 'USR-ADMIN-101',
    userName: 'Sales Operations Manager',
    userRole: 'Admin',
    actionCategory: 'INVENTORY',
    actionType: shouldLock ? 'SALES_ORDER_LOCKED' : 'SALES_ORDER_UNLOCKED',
    targetEntity: orderRef,
    details: shouldLock
      ? `Locked Sales Order ${orderRef} as FULFILLED and DONE.${
          deductions.length
            ? ' Stock taken out: ' + deductions.map((d) => `${d.batch.batchNo} x${d.qty}`).join(', ') + '.'
            : forceWithoutStock
            ? ' Locked WITHOUT changing stock (forced).'
            : ''
        }`
      : `Unlocked Sales Order ${orderRef} for edits.`,
    severity: shouldLock && forceWithoutStock ? 'WARNING' : 'INFO'
  };
  auditLogsState.unshift(auditEntry);

  res.json({
    success: true,
    order: targetOrder,
    skus: skusState,
    batches: batchesState,
    auditLog: auditEntry
  });
});

// POST /api/orders/optimize-route - Calculate optimized picking route
app.post('/api/orders/optimize-route', (req, res) => {
  const { orderId } = req.body;
  const order = ordersState.find((o) => o.id === orderId || o.salesOrderNo === orderId);

  if (!order) {
    return res.status(404).json({ error: `Order ${orderId} not found.` });
  }
  if (order.status === 'COMPLETED' || order.status === 'DONE' || order.status === 'CANCELLED') {
    return res.status(400).json({ error: `Order ${order.salesOrderNo || order.id} is ${order.status}; there is nothing left to pick.` });
  }

  const route = calculateOptimizedPickRoute(order, batchesState, locationsState);
  if (order.status === 'PENDING') order.status = 'OPTIMIZED';

  res.json({ order, route });
});

// POST /api/orders/complete-pick - Record what was picked and deduct it from the batches
//   body: { orderId, pickedItems: [{ batchNo, qty, sku? }] }
//   Safe to retry: a finished order cannot be picked twice, and nothing is changed unless
//   every line in the request is valid.
app.post('/api/orders/complete-pick', (req, res) => {
  const { orderId, pickedItems } = req.body;

  const order = ordersState.find((o) => o.id === orderId || o.salesOrderNo === orderId);
  if (!order) {
    return res.status(404).json({ error: `Order ${orderId} not found.` });
  }
  if (order.status === 'COMPLETED' || order.status === 'DONE' || order.isLocked) {
    return res.status(400).json({ error: `Order ${order.salesOrderNo || order.id} is already ${order.status}. Nothing was picked twice.` });
  }
  if (order.status === 'CANCELLED') {
    return res.status(400).json({ error: `Order ${order.salesOrderNo || order.id} is cancelled.` });
  }
  if (!Array.isArray(pickedItems) || pickedItems.length === 0) {
    return res.status(400).json({ error: 'pickedItems is required (batchNo and qty for each pick).' });
  }

  // ---- 1) validate everything first -------------------------------------------------
  const orderSkus = new Set(order.items.map((i) => i.sku));
  const resolved: Array<{ batch: Batch; qty: number }> = [];
  const perBatchTotal = new Map<Batch, number>();
  const perSkuTotal = new Map<string, number>();

  for (const picked of pickedItems) {
    const { batchNo, qty, sku } = picked || {};
    if (!batchNo || !isPositive(qty)) {
      return res.status(400).json({ error: 'Each pick needs a batchNo and a quantity greater than 0.' });
    }
    const q = Number(qty);
    const candidates = batchesState.filter((b) => b.batchNo === batchNo && (sku ? b.sku === sku : orderSkus.has(b.sku)));
    if (candidates.length === 0) {
      return res.status(404).json({ error: `Batch ${batchNo} not found for this order's products.` });
    }
    if (candidates.length > 1) {
      return res.status(400).json({ error: `Batch ${batchNo} matches more than one product. Include the sku with each pick.` });
    }
    const batch = candidates[0];
    if (!orderSkus.has(batch.sku)) {
      return res.status(400).json({ error: `Batch ${batchNo} (${batch.sku}) is not part of this order.` });
    }
    if (batch.status !== 'ACTIVE') {
      return res.status(400).json({ error: `Batch ${batchNo} is ${batch.status} and cannot be picked.` });
    }
    const totalFromBatch = (perBatchTotal.get(batch) || 0) + q;
    if (totalFromBatch > batch.quantityOnHand && !allowNegativeStock) {
      return res.status(400).json({ error: `Batch ${batchNo} only has ${batch.quantityOnHand} on hand; ${totalFromBatch} was picked.` });
    }
    perBatchTotal.set(batch, totalFromBatch);
    perSkuTotal.set(batch.sku, (perSkuTotal.get(batch.sku) || 0) + q);
    resolved.push({ batch, qty: q });
  }

  for (const [sku, picked] of perSkuTotal) {
    const outstanding = order.items
      .filter((i) => i.sku === sku)
      .reduce((sum, i) => sum + Math.max(0, itemRequested(i) - itemFulfilled(i)), 0);
    if (picked > outstanding) {
      return res.status(400).json({ error: `Picked ${picked} of ${sku} but the order only still needs ${outstanding}.` });
    }
  }

  // ---- 2) apply ---------------------------------------------------------------------
  resolved.forEach(({ batch, qty }) => {
    batch.quantityOnHand -= qty;
    batch.quantityAvailable = Math.max(0, batch.quantityOnHand - batch.quantityAllocated);
    stockMovementsState.unshift(
      newMovement({
        type: 'PICKING',
        sku: batch.sku,
        itemName: batch.itemName,
        batchNo: batch.batchNo,
        fromLocation: batch.locationId,
        toLocation: order.destinationZone,
        quantity: qty,
        operator: (req as any).user?.name || 'Floor Picker (Guided Route)',
        referenceDoc: order.id
      })
    );
  });

  // Credit each order line (a SKU can appear on several lines: fill them in order).
  const creditLeft = new Map(perSkuTotal);
  order.items.forEach((item) => {
    let left = creditLeft.get(item.sku) || 0;
    if (left <= 0) return;
    const give = Math.min(left, Math.max(0, itemRequested(item) - itemFulfilled(item)));
    item.fulfillmentQty = itemFulfilled(item) + give;
    creditLeft.set(item.sku, left - give);
  });
  order.items.forEach((item) => {
    item.pickedQty = itemFulfilled(item);
    item.outstandingQty = Math.max(0, itemRequested(item) - itemFulfilled(item));
    item.isPicked = item.outstandingQty === 0;
  });
  recalcOrderTotals(order);

  const allDone = order.items.every((i) => (i.outstandingQty || 0) === 0);
  order.status = allDone ? 'COMPLETED' : 'IN_PROGRESS';
  order.fulfillmentStatus = allDone ? 'FULFILLED' : 'PARTIAL';

  syncInventoryAndMatrixState();

  res.json({ success: true, order, completed: allDone, outstandingCtn: order.totalOutstandingCtn });
});

// GET /api/audit-logs - Retrieve administrative audit logs
app.get('/api/audit-logs', (req, res) => {
  res.json(auditLogsState);
});

// POST /api/audit-logs - Create a new administrative audit log entry
app.post('/api/audit-logs', (req, res) => {
  const { actionCategory, actionType, targetEntity, details, severity } = req.body;
  const me = (req as any).user as StoredUser;

  if (!actionCategory || !actionType || !details) {
    return res.status(400).json({ error: 'Missing required audit log parameters.' });
  }

  const newAuditEntry: AuditLogEntry = {
    id: `AUD-${uid()}`,
    timestamp: nowStamp(),
    userId: me.id,
    userName: me.name,
    userRole: me.role,
    actionCategory: actionCategory || 'SYSTEM',
    actionType,
    targetEntity: targetEntity || 'System',
    details,
    severity: severity || 'INFO',
    ipAddress: String(req.ip || '').replace('::ffff:', '')
  };

  auditLogsState.unshift(newAuditEntry);
  res.json({ success: true, auditLog: newAuditEntry });
});

// ==========================================
// MS SQL SERVER DATABASE EMULATOR & T-SQL ROUTE
// ==========================================

// GET /api/mssql/ping - Real database connectivity check
app.get('/api/mssql/ping', async (req, res) => {
  const serverHost = configuredSqlServer?.host || process.env.MSSQL_SERVER || (process.env.WMS_STORE === 'memory' ? 'memory' : 'localhost');
  const port = configuredSqlServer?.port ? String(configuredSqlServer.port) : (process.env.MSSQL_PORT || '1433');

  if (mssqlSimulateOffline) {
    return res.status(503).json({
      connected: false,
      status: 'disconnected',
      error: `Simulated outage: pretending SQL Server on ${serverHost}:${port} is unreachable.`,
      databaseName: configuredSqlServer?.database || process.env.MSSQL_DATABASE || 'ApexWMS',
      serverHost,
      port,
      timestamp: new Date().toISOString()
    });
  }

  if (sqlConnectionError || (store instanceof MemoryStore && process.env.WMS_STORE !== 'memory')) {
    return res.status(503).json({
      connected: false,
      status: 'disconnected',
      error: sqlConnectionError ? `Cannot reach SQL Server on ${serverHost}:${port}: ${sqlConnectionError}` : `Cannot reach SQL Server on ${serverHost}:${port}. Operating in memory fallback mode.`,
      databaseName: configuredSqlServer?.database || process.env.MSSQL_DATABASE || 'ApexWMS',
      serverHost,
      port,
      timestamp: new Date().toISOString()
    });
  }

  try {
    const info = await store.ping();
    res.json({
      connected: true,
      status: 'connected',
      databaseName: info.databaseName,
      serverVersion: info.serverVersion,
      serverHost,
      port,
      latencyMs: info.latencyMs,
      activeConnections: 0,
      timestamp: new Date().toISOString()
    });
  } catch (err: any) {
    res.status(503).json({
      connected: false,
      status: 'disconnected',
      error: `Cannot reach SQL Server on ${serverHost}:${port}: ${err?.message || err}`,
      databaseName: configuredSqlServer?.database || process.env.MSSQL_DATABASE || 'ApexWMS',
      serverHost,
      port,
      timestamp: new Date().toISOString()
    });
  }
});

// POST /api/mssql/toggle-simulate-offline - Toggle offline simulation for QA testing
app.post('/api/mssql/toggle-simulate-offline', (req, res) => {
  mssqlSimulateOffline = !mssqlSimulateOffline;
  res.json({
    simulateOffline: mssqlSimulateOffline,
    message: mssqlSimulateOffline
      ? 'Simulated MS SQL Server disconnection activated.'
      : 'MS SQL Server connection restored to normal online state.'
  });
});

app.get('/api/mssql/schema', (req, res) => {
  res.json({
    tables: INITIAL_MSSQL_SCHEMA,
    serverVersion: 'Microsoft SQL Server 2022 (RTM) - 16.0.1000.6 (X64)',
    databaseName: 'ApexWMS_Production'
  });
});

// POST /api/mssql/query - Process T-SQL Queries
app.post('/api/mssql/query', (req, res) => {
  const { sql } = req.body;
  const startTime = Date.now();

  if (!sql || typeof sql !== 'string') {
    return res.status(400).json({ error: 'SQL query string required.' });
  }

  const normalizedSql = sql.trim();

  try {
    let columns: string[] = [];
    let rows: Record<string, any>[] = [];

    // T-SQL Query Parser & Execution against in-memory state
    if (/SELECT.*FROM dbo\.AuditLogs/i.test(normalizedSql)) {
      columns = ['AuditID', 'Timestamp', 'UserID', 'UserName', 'UserRole', 'ActionCategory', 'ActionType', 'TargetEntity', 'Details', 'Severity'];
      rows = auditLogsState.map((a) => ({
        AuditID: a.id,
        Timestamp: a.timestamp,
        UserID: a.userId,
        UserName: a.userName,
        UserRole: a.userRole,
        ActionCategory: a.actionCategory,
        ActionType: a.actionType,
        TargetEntity: a.targetEntity,
        Details: a.details,
        Severity: a.severity
      }));

      if (/WHERE.*ActionCategory.*QUARANTINE/i.test(normalizedSql)) {
        rows = rows.filter((r) => r.ActionCategory === 'QUARANTINE');
      } else if (/WHERE.*ActionCategory.*ROLE_MANAGEMENT/i.test(normalizedSql)) {
        rows = rows.filter((r) => r.ActionCategory === 'ROLE_MANAGEMENT');
      }
    } else if (/SELECT.*FROM dbo\.Batches/i.test(normalizedSql)) {
      columns = ['BatchID', 'BatchNo', 'SKU', 'ItemName', 'BestBeforeDate', 'Supplier', 'LocationID', 'QuantityOnHand', 'Status'];
      rows = batchesState.map((b) => ({
        BatchID: b.id,
        BatchNo: b.batchNo,
        SKU: b.sku,
        ItemName: b.itemName,
        BestBeforeDate: b.bestBeforeDate,
        Supplier: b.supplier,
        LocationID: b.locationId,
        QuantityOnHand: b.quantityOnHand,
        Status: b.status
      }));

      // Filter by WHERE clauses
      if (/WHERE.*Status.*QUARANTINED/i.test(normalizedSql)) {
        rows = rows.filter((r) => r.Status === 'QUARANTINED');
      } else if (/WHERE.*BestBeforeDate/i.test(normalizedSql)) {
        // Expiry filter
        rows = rows.filter((r) => String(r.BestBeforeDate).slice(0, 10) < todayStr());
      }
    } else if (/SELECT.*FROM dbo\.Inventory/i.test(normalizedSql)) {
      columns = ['SKU', 'ItemName', 'Category', 'Unit', 'ReorderPoint', 'SafetyStock', 'WeightPerUnitKg', 'StorageZone'];
      rows = skusState.map((s) => ({
        SKU: s.sku,
        ItemName: s.name,
        Category: s.category,
        Unit: s.unit,
        ReorderPoint: s.reorderPoint,
        SafetyStock: s.safetyStock,
        WeightPerUnitKg: s.weightPerUnitKg,
        StorageZone: s.storageZone
      }));
    } else if (/SELECT.*FROM dbo\.Locations/i.test(normalizedSql)) {
      columns = ['LocationID', 'Aisle', 'RackNumber', 'ShelfLevel', 'Zone', 'CapacityKg', 'CurrentKg'];
      rows = locationsState.map((l) => ({
        LocationID: l.id,
        Aisle: l.aisle,
        RackNumber: l.rack,
        ShelfLevel: l.shelf,
        Zone: l.zone,
        CapacityKg: l.capacityKg,
        CurrentKg: l.currentKg
      }));
    } else if (/SELECT.*FROM dbo\.StockMovements/i.test(normalizedSql)) {
      columns = ['MovementID', 'Timestamp', 'MovementType', 'SKU', 'ItemName', 'BatchNo', 'FromLocation', 'ToLocation', 'Quantity', 'Operator'];
      rows = stockMovementsState.map((m) => ({
        MovementID: m.id,
        Timestamp: m.timestamp,
        MovementType: m.type,
        SKU: m.sku,
        ItemName: m.itemName,
        BatchNo: m.batchNo,
        FromLocation: m.fromLocation || 'N/A',
        ToLocation: m.toLocation || 'N/A',
        Quantity: m.quantity,
        Operator: m.operator
      }));
    } else if (/JOIN|GROUP BY|FEFO/i.test(normalizedSql)) {
      // Complex FEFO Traceability Join
      columns = ['BatchNo', 'SKU', 'ItemName', 'BestBeforeDate', 'LocationID', 'Aisle', 'QuantityOnHand', 'DaysUntilExpiry', 'FEFO_Priority'];
      const now = new Date().getTime();
      rows = batchesState.map((b) => {
        const loc = locationsState.find((l) => l.id === b.locationId);
        const days = Math.ceil((new Date(b.bestBeforeDate).getTime() - now) / (1000 * 3600 * 24));
        return {
          BatchNo: b.batchNo,
          SKU: b.sku,
          ItemName: b.itemName,
          BestBeforeDate: b.bestBeforeDate,
          LocationID: b.locationId,
          Aisle: loc ? loc.aisle : 'A',
          QuantityOnHand: b.quantityOnHand,
          DaysUntilExpiry: days,
          FEFO_Priority: days <= 14 ? 'HIGH - EXPIRE SOON' : 'NORMAL'
        };
      }).sort((a, b) => a.DaysUntilExpiry - b.DaysUntilExpiry);
    } else {
      // Default fallback return query overview
      columns = ['QueryStatus', 'ServerEngine', 'ProcessedStatement'];
      rows = [
        {
          QueryStatus: 'SUCCESS',
          ServerEngine: 'MS SQL Server 2022 Express Edition (ApexWMS Cluster)',
          ProcessedStatement: normalizedSql.slice(0, 100) + '...'
        }
      ];
    }

    const executionTimeMs = Date.now() - startTime + Math.floor(Math.random() * 8 + 3);

    res.json({
      columns,
      rows,
      rowCount: rows.length,
      executionTimeMs,
      sqlQuery: normalizedSql
    });
  } catch (err: any) {
    res.status(500).json({
      error: `MS SQL Exception: ${err.message || 'Syntax error in T-SQL query'}`
    });
  }
});

// ==========================================
// GEMINI AI INTEGRATION ROUTES
// ==========================================

// POST /api/gemini/sql-assistant - NL to T-SQL Query Generator & WMS Assistant
app.post('/api/gemini/sql-assistant', async (req, res) => {
  try {
    const { userPrompt } = req.body;
    if (!userPrompt) {
      return res.status(400).json({ error: 'Prompt is required' });
    }

    const ai = getGenAIClient();
    if (!ai) {
      return res.status(503).json({
        error: 'Gemini API key is missing. Please configure GEMINI_API_KEY in Secrets.'
      });
    }

    const systemInstruction = `You are an expert MS SQL Server DBA and Warehouse Management System (WMS) specialist.
The MS SQL Database 'ApexWMS_Production' has the following schema:
- dbo.Inventory (SKU, ItemName, Category, Unit, ReorderPoint, SafetyStock, WeightPerUnitKg, Barcode, StorageZone)
- dbo.Batches (BatchID, BatchNo, SKU, ManufactureDate, BestBeforeDate, Supplier, LocationID, QuantityOnHand, QuantityAllocated, QuantityAvailable, Status, ReceivedAt)
- dbo.Locations (LocationID, Aisle, RackNumber, ShelfLevel, Zone, CapacityKg, CurrentKg)
- dbo.PickOrders (OrderID, CustomerName, OrderDate, RequiredDeliveryDate, Status, Priority, DestinationZone)
- dbo.StockMovements (MovementID, Timestamp, MovementType, SKU, BatchNo, FromLocation, ToLocation, Quantity, Operator, ReferenceDoc)

When asked to generate a query or report, output:
1. A clean T-SQL query block (e.g. \`\`\`sql ... \`\`\`)
2. A brief 2-sentence explanation of how this query resolves FEFO traceability, inventory status, or route optimization.`;

    const response = await ai.models.generateContent({
      model: 'gemini-3.8-flash',
      contents: userPrompt,
      config: {
        systemInstruction,
        temperature: 0.3
      }
    });

    res.json({ answer: response.text });
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Gemini request failed' });
  }
});

// POST /api/gemini/inventory-insights - Smart Expiry & Route Advisory
app.post('/api/gemini/inventory-insights', async (req, res) => {
  try {
    const ai = getGenAIClient();
    if (!ai) {
      return res.status(503).json({
        error: 'Gemini API key is missing. Configure GEMINI_API_KEY in Secrets.'
      });
    }

    const summaryText = `Current WMS Inventory State:
Total SKUs: ${skusState.length}
Total Batches: ${batchesState.length}
Batches Expiring in < 30 days: ${batchesState.filter(b => {
      const days = Math.ceil((new Date(b.bestBeforeDate).getTime() - Date.now()) / (1000 * 3600 * 24));
      return days <= 30;
    }).map(b => `${b.batchNo} (${b.itemName}, BBD: ${b.bestBeforeDate}, Loc: ${b.locationId})`).join('; ')}

Quarantined Lots: ${batchesState.filter(b => b.status === 'QUARANTINED').map(b => `${b.batchNo} (${b.itemName})`).join(', ') || 'None'}
`;

    const prompt = `${summaryText}

Analyze this warehouse inventory state and provide 3 actionable, high-impact operational recommendations for:
1. FEFO Expiry Risk & Spoilage Prevention
2. Picking Route & Location Slotting Efficiency
3. Lot Quality Control & Traceability Safeguards.

Keep the advice concise, professional, and formatted in clean bullet points with emoji headings.`;

    const response = await ai.models.generateContent({
      model: 'gemini-3.8-flash',
      contents: prompt,
      config: {
        temperature: 0.4
      }
    });

    res.json({ insights: response.text });
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Gemini insight call failed' });
  }
});

// ==========================================
// AI AGENT ACCESS API (V1)
// ==========================================

function getAgentContext(): AgentContext {
  return {
    skus: skusState,
    locations: locationsState,
    batches: batchesState,
    orders: ordersState,
    stockMovements: stockMovementsState,
    auditLogs: auditLogsState,
    allowNegativeStock,
    resolveFacilityId,
    findFacilityId: (given?: string) => findFacility(given)?.id,
    facilityName: (id?: string) => facilitiesState.find((f) => f.id === id)?.name || 'No facility',
    configuredSqlServer,
    sqlConnectionError,
    getGenAIClient,
    nowStamp,
    uid
  };
}

// GET /api/agent/key - View active AI Agent API key (Admin only)
app.get('/api/agent/key', (req, res) => {
  const me = (req as any).user as StoredUser;
  if (me.role !== 'Admin') {
    return res.status(403).json({ error: 'Only an Admin can see the AI Agent API key.' });
  }
  const host = req.get('host') || 'localhost:3000';
  const protocol = req.protocol || 'http';
  res.json({
    apiKey: agentApiKey,
    baseUrl: `${protocol}://${host}/api/agent/v1`,
    toolsCount: AGENT_TOOLS.length,
    status: 'ACTIVE'
  });
});

// POST /api/agent/key/regenerate - Rotate AI Agent API key (Admin only)
app.post('/api/agent/key/regenerate', async (req, res) => {
  const me = (req as any).user as StoredUser;
  if (me.role !== 'Admin') {
    return res.status(403).json({ error: 'Only an Admin can regenerate the AI Agent API key.' });
  }
  const oldKey = agentApiKey;
  agentApiKey = `wms_live_${crypto.randomBytes(20).toString('hex')}`;
  
  auditLogsState.unshift({
    id: `AUD-${uid()}`,
    timestamp: nowStamp(),
    userId: me.id,
    userName: me.name,
    userRole: me.role,
    actionCategory: 'ROLE_MANAGEMENT',
    actionType: 'AGENT_API_KEY_ROTATED',
    targetEntity: 'AI Agent API Key',
    details: `Admin ${me.name} rotated the AI Agent API access key.`,
    severity: 'WARNING',
    ipAddress: String(req.ip || '').replace('::ffff:', '')
  });

  const host = req.get('host') || 'localhost:3000';
  const protocol = req.protocol || 'http';
  res.json({
    apiKey: agentApiKey,
    baseUrl: `${protocol}://${host}/api/agent/v1`,
    message: 'New AI Agent API Key generated successfully.'
  });
});

// GET /api/agent/v1/openapi.json - OpenAPI 3.0 specification for AI Agent integrations
app.get('/api/agent/v1/openapi.json', (req, res) => {
  const host = req.get('host') || 'localhost:3000';
  const protocol = req.protocol || 'http';
  res.json(generateOpenApiSpec(`${protocol}://${host}`));
});

// GET /api/agent/v1/tools - Tool function declarations (Gemini / OpenAI schema)
app.get('/api/agent/v1/tools', (_req, res) => {
  res.json({
    count: AGENT_TOOLS.length,
    tools: AGENT_TOOLS
  });
});

// GET /api/agent/v1/status - Real-time warehouse metrics
app.get('/api/agent/v1/status', async (_req, res) => {
  const outcome = await executeAgentTool('get_warehouse_status', {}, getAgentContext());
  res.json(outcome.data);
});

// GET /api/agent/v1/inventory - Query inventory catalog
app.get('/api/agent/v1/inventory', async (req, res) => {
  const outcome = await executeAgentTool('search_inventory', { query: req.query.query || '', limit: req.query.limit }, getAgentContext());
  if (!outcome.success) return res.status(400).json(outcome);
  res.json(outcome.data);
});

// GET /api/agent/v1/batches - FEFO batches & expiry tracking
app.get('/api/agent/v1/batches', async (req, res) => {
  const outcome = await executeAgentTool('get_expiring_batches', { withinDays: req.query.withinDays || 30, limit: req.query.limit }, getAgentContext());
  if (!outcome.success) return res.status(400).json(outcome);
  res.json(outcome.data);
});

// GET /api/agent/v1/locations - Warehouse location map & capacity
app.get('/api/agent/v1/locations', async (req, res) => {
  const outcome = await executeAgentTool('get_locations', { zone: req.query.zone, aisle: req.query.aisle }, getAgentContext());
  if (!outcome.success) return res.status(400).json(outcome);
  res.json(outcome.data);
});

// GET /api/agent/v1/orders - Pick / sales orders
app.get('/api/agent/v1/orders', async (req, res) => {
  const outcome = await executeAgentTool('list_orders', { status: req.query.status || 'ALL', limit: req.query.limit }, getAgentContext());
  if (!outcome.success) return res.status(400).json(outcome);
  res.json(outcome.data);
});

// POST /api/agent/v1/movements - Transfer stock between locations
app.post('/api/agent/v1/movements', async (req, res) => {
  const outcome = await executeAgentTool('move_stock', req.body || {}, getAgentContext());
  if (!outcome.success) return res.status(400).json(outcome);
  res.json(outcome.data);
});

// POST /api/agent/v1/adjust - Stock adjustment / cycle count
app.post('/api/agent/v1/adjust', async (req, res) => {
  const outcome = await executeAgentTool('adjust_stock', req.body || {}, getAgentContext());
  if (!outcome.success) return res.status(400).json(outcome);
  res.json(outcome.data);
});

// POST /api/agent/v1/execute - Universal AI Agent tool dispatcher
app.post('/api/agent/v1/execute', async (req, res) => {
  const { tool, parameters } = req.body || {};
  if (!tool || typeof tool !== 'string') {
    return res.status(400).json({ success: false, error: 'Field "tool" (string) is required' });
  }
  const outcome = await executeAgentTool(tool, parameters || {}, getAgentContext());
  if (!outcome.success) {
    return res.status(400).json(outcome);
  }
  res.json(outcome);
});

// POST /api/agent/v1/chat - Natural Language Agent Conversation & Inquiry
app.post('/api/agent/v1/chat', async (req, res) => {
  try {
    const { message } = req.body || {};
    if (!message || typeof message !== 'string') {
      return res.status(400).json({ error: 'Field "message" (string) is required' });
    }

    const ai = getGenAIClient();
    const ctx = getAgentContext();
    const statusData = (await executeAgentTool('get_warehouse_status', {}, ctx)).data;

    if (ai) {
      const systemInstruction = `You are the ApexWMS AI Autonomous Warehouse Agent.
You have direct programmatic access to warehouse inventory, batches, locations, FEFO expiry tracking, and pick orders.
Current warehouse metrics:
- Total SKUs: ${statusData.totalSkus}
- Total Quantity on Hand: ${statusData.totalQuantityOnHand} cartons
- Batches Expiring in <=30 days: ${statusData.batchesExpiring30Days}
- Quarantined Batches: ${statusData.quarantinedBatches}
- Pending Orders: ${statusData.openOrders}
- Allow Negative Stock: ${statusData.allowNegativeStock}

Respond professionally, directly, and accurately with precise facts and numbers.
When the user asks about an item, batch, or recommendation, provide exact, actionable answers.`;

      const response = await ai.models.generateContent({
        model: 'gemini-3.8-flash',
        contents: message,
        config: {
          systemInstruction,
          temperature: 0.2
        }
      });
      return res.json({ reply: response.text, statusSnapshot: statusData });
    } else {
      let reply = `ApexWMS Autonomous Agent Status: Warehouse is operational with ${statusData.totalSkus} SKUs and ${statusData.totalQuantityOnHand} cartons on hand across ${batchesState.length} active lots.`;
      const lower = message.toLowerCase();
      if (lower.includes('expir') || lower.includes('fefo')) {
        const exp = (await executeAgentTool('get_expiring_batches', { withinDays: 30 }, ctx)).data;
        reply += `\nThere are ${exp.count} batches expiring in the next 30 days. Priority lots: ` +
          exp.batches.slice(0, 3).map((b: any) => `${b.batchNo} (${b.sku}, BBD: ${b.bestBeforeDate})`).join(', ');
      } else if (lower.includes('order')) {
        reply += `\nThere are ${statusData.openOrders} open pick orders awaiting fulfillment.`;
      }
      return res.json({ reply, statusSnapshot: statusData });
    }
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Agent chat failed' });
  }
});

// ==========================================
// VITE MIDDLEWARE & SERVER STARTUP
// ==========================================

async function startServer() {
  await initialize();
  writeResetKeyFile();

  // Test-only switch (never enabled in production): make the next database write fail,
  // to prove that a failed write leaves nothing half-saved.
  if (process.env.WMS_TEST_HOOKS === '1' && store instanceof MemoryStore) {
    app.post('/api/_test/fail-next-write', (req, res) => {
      (store as MemoryStore).failNextApply = true;
      res.json({ ok: true });
    });
  }

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa'
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(
      express.static(distPath, {
        maxAge: '1d',
        etag: true,
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('.html')) {
            res.setHeader('Cache-Control', 'no-cache, must-revalidate');
          } else {
            res.setHeader('Cache-Control', 'public, max-age=86400, immutable');
          }
        }
      })
    );
    app.get('*', (req, res) => {
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
      res.sendFile(path.join(distPath, 'index.html'), (err) => {
        if (err) res.status(404).send('ApexWMS service is running. Use the desktop app to connect.');
      });
    });
  }

  // Errors from the API handlers (must come after the routes).
  app.use(((err: any, req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error('[WMS] Unhandled error:', err?.stack || err);
    if (!res.headersSent) res.status(err?.status || 500).json({ error: err?.message || 'Server error' });
  }) as any);

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`ApexWMS service running on port ${PORT}`);
  });

  const gracefulShutdown = (signal: string) => {
    console.log(`Received ${signal}. Initiating graceful shutdown...`);
    server.close(async () => {
      try {
        await store.close();
      } catch {
        /* ignore */
      }
      console.log('HTTP server closed. Process exiting.');
      process.exit(0);
    });
    setTimeout(() => {
      console.error('Forceful shutdown timeout.');
      process.exit(1);
    }, 5000);
  };

  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
}

startServer().catch((err) => {
  console.error('[WMS] Could not start:', err?.message || err);
  process.exit(1);
});
