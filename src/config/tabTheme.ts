// One place that decides the colour of each main section.
// The menu tab, the accent strip under the menu and the page background
// all read from here, so they always match.
//
// Tailwind only generates classes it can see written out in full in the
// source code, so every class below must stay a complete literal string
// (do not build them like `bg-${color}-600`).

export type WmsTab =
  | 'inventory'
  | 'salesOrders'
  | 'reports'
  | 'traceability'
  | 'route'
  | 'mssql'
  | 'mobile'
  | 'agentApi';

export interface TabTheme {
  /** Active tab button: solid colour with white text */
  activeTab: string;
  /** Icon colour on an inactive tab */
  icon: string;
  /** Hover style on an inactive tab */
  hover: string;
  /** Thin strip under the menu */
  strip: string;
  /** Light tint behind the page content */
  pageTint: string;
  /** Active colour in the small-screen bottom menu */
  mobileActive: string;
}

export const TAB_THEME: Record<WmsTab, TabTheme> = {
  inventory: {
    activeTab: 'bg-blue-600 text-white shadow-sm',
    icon: 'text-blue-600',
    hover: 'hover:bg-blue-50 hover:text-blue-800',
    strip: 'bg-blue-600',
    pageTint: 'bg-blue-50',
    mobileActive: 'text-blue-600',
  },
  salesOrders: {
    activeTab: 'bg-indigo-600 text-white shadow-sm',
    icon: 'text-indigo-600',
    hover: 'hover:bg-indigo-50 hover:text-indigo-800',
    strip: 'bg-indigo-600',
    pageTint: 'bg-indigo-50',
    mobileActive: 'text-indigo-600',
  },
  reports: {
    activeTab: 'bg-orange-600 text-white shadow-sm',
    icon: 'text-orange-600',
    hover: 'hover:bg-orange-50 hover:text-orange-800',
    strip: 'bg-orange-600',
    pageTint: 'bg-orange-50',
    mobileActive: 'text-orange-600',
  },
  traceability: {
    activeTab: 'bg-emerald-600 text-white shadow-sm',
    icon: 'text-emerald-600',
    hover: 'hover:bg-emerald-50 hover:text-emerald-800',
    strip: 'bg-emerald-600',
    pageTint: 'bg-emerald-50',
    mobileActive: 'text-emerald-600',
  },
  route: {
    activeTab: 'bg-cyan-600 text-white shadow-sm',
    icon: 'text-cyan-600',
    hover: 'hover:bg-cyan-50 hover:text-cyan-800',
    strip: 'bg-cyan-600',
    pageTint: 'bg-cyan-50',
    mobileActive: 'text-cyan-600',
  },
  mssql: {
    activeTab: 'bg-slate-700 text-white shadow-sm',
    icon: 'text-slate-600',
    hover: 'hover:bg-slate-100 hover:text-slate-900',
    strip: 'bg-slate-700',
    pageTint: 'bg-slate-100',
    mobileActive: 'text-slate-800',
  },
  mobile: {
    activeTab: 'bg-amber-500 text-white shadow-sm',
    icon: 'text-amber-600',
    hover: 'hover:bg-amber-50 hover:text-amber-800',
    strip: 'bg-amber-500',
    pageTint: 'bg-amber-50',
    mobileActive: 'text-amber-600',
  },
  agentApi: {
    activeTab: 'bg-purple-600 text-white shadow-sm',
    icon: 'text-purple-600',
    hover: 'hover:bg-purple-50 hover:text-purple-800',
    strip: 'bg-purple-600',
    pageTint: 'bg-purple-50',
    mobileActive: 'text-purple-600',
  },
};
