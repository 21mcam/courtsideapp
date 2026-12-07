// Persistent app chrome for all authed pages: fixed left sidebar on
// desktop, top bar + slide-over drawer on mobile. Rendered as a
// layout route in App.jsx; pages render into <Outlet/>.
//
// Deliberately NOT an h-screen flex shell — the window stays the
// scroll container so AdminCalendar's sticky time labels and fixed
// slide-over keep working.

import { useEffect, useState } from 'react';
import { NavLink, Outlet, useLocation } from 'react-router-dom';
import {
  BarChart3,
  BookOpenCheck,
  CalendarDays,
  CreditCard,
  ExternalLink,
  Home,
  LayoutDashboard,
  LogOut,
  Mail,
  Menu,
  Package,
  Settings,
  Store,
  Ticket,
  UserCog,
  UserRound,
  Users,
  UsersRound,
  X,
} from 'lucide-react';
import { useAuth } from '../auth.jsx';
import { bookingPageUrl } from '../lib/bookingLinks.js';

// Nav is a list of sections: a heading (null = no label) plus items.
// Grouping keeps the 11-item admin sidebar scannable. The setup
// wizard is deliberately NOT here — it's reachable from the Catalog
// page and the first-run dashboard banner, not day-to-day nav.
const ADMIN_NAV = [
  {
    heading: null,
    items: [
      { to: '/', label: 'Dashboard', icon: LayoutDashboard, end: true },
      { to: '/admin/calendar', label: 'Calendar', icon: CalendarDays },
      { to: '/admin/bookings', label: 'Bookings', icon: BookOpenCheck },
      { to: '/admin/classes', label: 'Classes', icon: Users },
    ],
  },
  {
    heading: 'People',
    items: [
      { to: '/admin/members', label: 'Members', icon: UsersRound },
      { to: '/admin/staff', label: 'Staff', icon: UserCog },
      { to: '/admin/email-list', label: 'Email list', icon: Mail },
    ],
  },
  {
    heading: 'Revenue',
    items: [
      { to: '/admin/packs', label: 'Credit packs', icon: Ticket },
      { to: '/admin/stripe', label: 'Payments', icon: CreditCard },
      { to: '/admin/reports', label: 'Reports', icon: BarChart3 },
    ],
  },
  {
    heading: 'Configure',
    items: [
      { to: '/admin/catalog', label: 'Catalog', icon: Package },
      { to: '/admin/settings', label: 'Settings', icon: Settings },
    ],
  },
];

const MEMBER_NAV = [
  {
    heading: null,
    items: [
      { to: '/', label: 'Home', icon: Home, end: true },
      { to: '/book', label: 'Book', icon: CalendarDays },
      { to: '/classes', label: 'Classes', icon: Users },
      { to: '/plans', label: 'Plans', icon: Ticket },
      { to: '/account', label: 'Account', icon: UserRound },
    ],
  },
];

export default function AppShell() {
  const { me, tenant } = useAuth();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const { pathname } = useLocation();

  // Close the mobile drawer whenever the route changes.
  useEffect(() => setDrawerOpen(false), [pathname]);

  // The storefront hangs off the end as its own section: it's the one
  // nav item that LEAVES the app (public page, new tab), and the URL
  // is runtime data, so it can't live in the static ADMIN_NAV.
  const nav = me.memberships.admin
    ? [
        ...ADMIN_NAV,
        {
          heading: null,
          items: [
            {
              href: bookingPageUrl(tenant),
              label: 'Booking page',
              icon: Store,
            },
          ],
        },
      ]
    : MEMBER_NAV;

  return (
    <div className="min-h-screen bg-slate-50">
      {/* Desktop sidebar */}
      <aside className="fixed inset-y-0 left-0 z-30 hidden w-60 flex-col border-r border-slate-200 bg-white md:flex">
        <SidebarContent nav={nav} />
      </aside>

      {/* Mobile top bar */}
      <header className="sticky top-0 z-30 flex h-14 items-center gap-3 border-b border-slate-200 bg-white px-4 md:hidden">
        <button
          onClick={() => setDrawerOpen(true)}
          aria-label="Open menu"
          className="rounded-lg p-1.5 text-slate-600 hover:bg-slate-100"
        >
          <Menu size={20} />
        </button>
        <span className="font-semibold">{me.tenant.name}</span>
      </header>

      {/* Mobile drawer — z-50 so it overlays AdminCalendar's z-40 aside */}
      {drawerOpen && (
        <div className="fixed inset-0 z-50 flex md:hidden">
          <div
            className="fixed inset-0 bg-slate-900/40"
            onClick={() => setDrawerOpen(false)}
          />
          <aside className="relative flex w-64 flex-col bg-white shadow-xl">
            <SidebarContent nav={nav} onClose={() => setDrawerOpen(false)} />
          </aside>
        </div>
      )}

      <main className="md:pl-60">
        <Outlet />
      </main>
    </div>
  );
}

// Shared by the NavLink and external-anchor branches below so the two
// can't drift apart visually.
const navItemClass =
  'flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors';

function SidebarContent({ nav, onClose }) {
  const { me, logout } = useAuth();
  const first = me.user.first_name || '?';
  const roleLabel = me.memberships.admin ? me.memberships.admin.role : 'Member';

  return (
    <>
      {/* Tenant logo area */}
      <div className="flex h-14 items-center gap-2.5 border-b border-slate-200 px-4">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-brand-600 text-sm font-bold text-white">
          {me.tenant.name.charAt(0).toUpperCase()}
        </div>
        <span className="truncate font-semibold">{me.tenant.name}</span>
        {onClose && (
          <button
            onClick={onClose}
            aria-label="Close menu"
            className="ml-auto rounded-lg p-1.5 text-slate-500 hover:bg-slate-100"
          >
            <X size={18} />
          </button>
        )}
      </div>

      {/* Nav */}
      <nav className="flex-1 overflow-y-auto p-3">
        {nav.map(({ heading, items }, i) => (
          <div key={heading ?? i} className={i > 0 ? 'mt-5' : undefined}>
            {heading && (
              <div className="px-3 pb-1 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                {heading}
              </div>
            )}
            <div className="space-y-1">
              {items.map(({ to, href, label, icon: Icon, end }) =>
                href ? (
                  // External (the public booking page): a real anchor,
                  // new tab, and it closes the mobile drawer by hand —
                  // opening a tab fires no route change, so the
                  // pathname effect above wouldn't.
                  <a
                    key={href}
                    href={href}
                    target="_blank"
                    rel="noreferrer"
                    onClick={onClose}
                    className={`${navItemClass} text-slate-600 hover:bg-slate-100 hover:text-slate-900`}
                  >
                    <Icon size={18} className="shrink-0" />
                    {label}
                    <ExternalLink size={12} className="ml-auto shrink-0 text-slate-400" />
                  </a>
                ) : (
                  <NavLink
                    key={to}
                    to={to}
                    end={end}
                    className={({ isActive }) =>
                      `${navItemClass} ${
                        isActive
                          ? 'bg-brand-50 text-brand-700'
                          : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                      }`
                    }
                  >
                    <Icon size={18} className="shrink-0" />
                    {label}
                  </NavLink>
                ),
              )}
            </div>
          </div>
        ))}
      </nav>

      {/* User section */}
      <div className="border-t border-slate-200 p-3">
        <div className="flex items-center gap-1">
          {/* The name card is the way to your own account (profile,
              password) — for staff too, who have no Account nav item. */}
          <NavLink
            to="/account"
            title="Your account"
            className={({ isActive }) =>
              `flex min-w-0 flex-1 items-center gap-3 rounded-lg px-2 py-1.5 ${
                isActive ? 'bg-brand-50' : 'hover:bg-slate-100'
              }`
            }
          >
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-slate-200 text-sm font-semibold text-slate-600">
              {first.charAt(0).toUpperCase()}
            </div>
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-medium text-slate-900">{first}</div>
              <div className="truncate text-xs capitalize text-slate-500">{roleLabel}</div>
            </div>
          </NavLink>
          <button
            onClick={logout}
            title="Sign out"
            aria-label="Sign out"
            className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900"
          >
            <LogOut size={16} />
          </button>
        </div>
      </div>
    </>
  );
}
