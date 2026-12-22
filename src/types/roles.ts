/**
 * A role name. 'Admin' is built in and can never be renamed or deleted; the other roles
 * (by default Warehouse, QA and Operation) can be added, renamed and deleted by an Admin.
 */
export type UserRole = string;

/** The built-in administrator role. */
export const ADMIN_ROLE = 'Admin';

/** Old role names (before 2026-12) and their new names. Applied once to saved data at start-up. */
export const RENAMED_ROLES: Record<string, string> = {
  'Warehouse Manager': 'Warehouse',
  Picker: 'QA',
  Receiver: 'Operation'
};

/** Longest role name allowed (the SQL Server column is NVARCHAR(40)). */
export const MAX_ROLE_NAME_LENGTH = 40;

/** Returns an error message, or null when the role name is acceptable. */
export function roleNameProblem(name: unknown): string | null {
  if (typeof name !== 'string' || !name.trim()) return 'Enter a role name.';
  const n = name.trim();
  if (n.length > MAX_ROLE_NAME_LENGTH) return `A role name can have at most ${MAX_ROLE_NAME_LENGTH} characters.`;
  if (!/^[A-Za-z0-9 &().,_-]+$/.test(n)) return 'A role name may only use letters, numbers, spaces and & ( ) . , _ -';
  if (!/[A-Za-z0-9]/.test(n)) return 'A role name must contain at least one letter or number.';
  return null;
}

export type AuditCategory = 'INVENTORY' | 'INBOUND' | 'PICKING' | 'QUARANTINE' | 'ROLE_MANAGEMENT' | 'SYSTEM';

export interface AuditLogEntry {
  id: string;
  timestamp: string;
  userId: string;
  userName: string;
  userRole: UserRole;
  actionCategory: AuditCategory;
  actionType: string;
  targetEntity: string;
  details: string;
  severity: 'INFO' | 'WARNING' | 'CRITICAL';
  ipAddress?: string;
}

export type WmsPermission =
  | 'inventory:read'
  | 'inventory:write'
  | 'inbound:receive'
  | 'traceability:view'
  | 'quarantine:manage'
  | 'orders:view'
  | 'orders:pick'
  | 'orders:manage'
  | 'mssql:console'
  | 'settings:manage';

/** Every permission, in the order shown in the Role Permissions Matrix. */
export const ALL_WMS_PERMISSIONS: WmsPermission[] = [
  'inventory:read', 'inventory:write', 'inbound:receive', 'traceability:view', 'quarantine:manage',
  'orders:view', 'orders:pick', 'orders:manage', 'mssql:console', 'settings:manage'
];

export interface UserProfile {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  avatarUrl?: string;
  department: string;
  shift: string;
  badgeCode: string;
  /** True after an Admin set a temporary password: the person must choose their own at the next sign-in. */
  mustChangePassword?: boolean;
}

export interface RoleDefinition {
  role: UserRole;
  title: string;
  description: string;
  color: 'rose' | 'blue' | 'amber' | 'emerald';
  permissions: WmsPermission[];
}

/** The standard roles a new installation starts with. */
export const ROLE_DEFINITIONS: Record<UserRole, RoleDefinition> = {
  Admin: {
    role: 'Admin',
    title: 'System Administrator',
    description: 'Full unrestricted authority across all WMS operations, T-SQL database studio, security settings, and emergency lot holds.',
    color: 'rose',
    permissions: [
      'inventory:read',
      'inventory:write',
      'inbound:receive',
      'traceability:view',
      'quarantine:manage',
      'orders:view',
      'orders:pick',
      'orders:manage',
      'mssql:console',
      'settings:manage'
    ]
  },
  Warehouse: {
    role: 'Warehouse',
    title: 'Warehouse',
    description: 'Stock, stock movements, receiving, sales orders and allocation, picking, and quarantine holds.',
    color: 'blue',
    permissions: [
      'inventory:read',
      'inventory:write',
      'inbound:receive',
      'traceability:view',
      'quarantine:manage',
      'orders:view',
      'orders:pick',
      'orders:manage'
    ]
  },
  QA: {
    role: 'QA',
    title: 'QA',
    description: 'Views stock, lot traceability and orders; runs pick walks. An Admin can change these rights in the Role Permissions Matrix.',
    color: 'amber',
    permissions: [
      'inventory:read',
      'traceability:view',
      'orders:view',
      'orders:pick'
    ]
  },
  Operation: {
    role: 'Operation',
    title: 'Operation',
    description: 'Goods receipt, lot logging and stock changes; views lot traceability.',
    color: 'emerald',
    permissions: [
      'inventory:read',
      'inventory:write',
      'inbound:receive',
      'traceability:view'
    ]
  }
};

export const INITIAL_USERS: UserProfile[] = [
  {
    id: 'USR-101',
    name: 'Sarah Connor',
    email: 's.connor@apexwms.io',
    role: 'Admin',
    department: 'WMS Operations & Security',
    shift: 'First Shift (07:00 - 15:30)',
    badgeCode: 'BDG-9081'
  },
  {
    id: 'USR-102',
    name: 'Marcus Vance',
    email: 'm.vance@apexwms.io',
    role: 'Warehouse',
    department: 'Warehouse Floor Management',
    shift: 'First Shift (07:00 - 15:30)',
    badgeCode: 'BDG-4420'
  },
  {
    id: 'USR-103',
    name: 'Dave Miller',
    email: 'd.miller@apexwms.io',
    role: 'QA',
    department: 'Outbound Order Pick & Pack',
    shift: 'Second Shift (15:00 - 23:30)',
    badgeCode: 'BDG-1102'
  },
  {
    id: 'USR-104',
    name: 'Elena Rostova',
    email: 'e.rostova@apexwms.io',
    role: 'Operation',
    department: 'Inbound Dock & Goods Receipt',
    shift: 'First Shift (07:00 - 15:30)',
    badgeCode: 'BDG-7731'
  }
];

export function hasPermission(role: UserRole, permission: WmsPermission, customRolePermissions?: Record<UserRole, WmsPermission[]>): boolean {
  const perms = customRolePermissions ? customRolePermissions[role] : ROLE_DEFINITIONS[role]?.permissions;
  return perms ? perms.includes(permission) : false;
}

// ---------------------------------------------------------------------------
// Role colours (Tailwind classes must be written out in full so the build keeps them)
// ---------------------------------------------------------------------------
export interface RoleColorClasses {
  avatar: string; // solid background for the initials circle
  badge: string; // light badge with border
  text: string; // coloured heading text
}

const ROLE_COLOR_SET: Record<string, RoleColorClasses> = {
  rose: { avatar: 'bg-rose-600', badge: 'bg-rose-100 text-rose-800 border border-rose-200', text: 'text-rose-700' },
  blue: { avatar: 'bg-blue-600', badge: 'bg-blue-100 text-blue-800 border border-blue-200', text: 'text-blue-700' },
  amber: { avatar: 'bg-amber-600', badge: 'bg-amber-100 text-amber-800 border border-amber-200', text: 'text-amber-700' },
  emerald: { avatar: 'bg-emerald-600', badge: 'bg-emerald-100 text-emerald-800 border border-emerald-200', text: 'text-emerald-700' },
  purple: { avatar: 'bg-purple-600', badge: 'bg-purple-100 text-purple-800 border border-purple-200', text: 'text-purple-700' },
  cyan: { avatar: 'bg-cyan-600', badge: 'bg-cyan-100 text-cyan-800 border border-cyan-200', text: 'text-cyan-700' },
  indigo: { avatar: 'bg-indigo-600', badge: 'bg-indigo-100 text-indigo-800 border border-indigo-200', text: 'text-indigo-700' },
  orange: { avatar: 'bg-orange-600', badge: 'bg-orange-100 text-orange-800 border border-orange-200', text: 'text-orange-700' },
  teal: { avatar: 'bg-teal-600', badge: 'bg-teal-100 text-teal-800 border border-teal-200', text: 'text-teal-700' }
};
const EXTRA_ROLE_COLORS = ['purple', 'cyan', 'indigo', 'orange', 'teal'];

/** Colour classes for a role: fixed for the standard roles, picked from the name for added roles. */
export function roleColor(role: UserRole): RoleColorClasses {
  const fixed = ROLE_DEFINITIONS[role]?.color;
  if (fixed) return ROLE_COLOR_SET[fixed];
  let h = 0;
  for (const ch of String(role || '')) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return ROLE_COLOR_SET[EXTRA_ROLE_COLORS[h % EXTRA_ROLE_COLORS.length]];
}
