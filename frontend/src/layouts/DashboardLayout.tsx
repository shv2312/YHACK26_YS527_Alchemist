import { Outlet, Link, useNavigate, useLocation } from 'react-router-dom';
import { Shield, LayoutDashboard, FileUp, Users, History, LogOut, Menu, X } from 'lucide-react';
import type { Role } from '../config/institutions';
import { useAuth } from '../context/AuthContext';
import { useEffect, useState } from 'react';
import { StatusBadge } from '../components/ui/StatusBadge';

export default function DashboardLayout() {
  const navigate = useNavigate();
  const location = useLocation();
  const { institutionName, role, walletAddress, isAuthenticated, isDemoMode, logout } = useAuth();
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);

  const shortWallet = walletAddress
    ? walletAddress.length > 14
      ? `${walletAddress.slice(0, 6)}...${walletAddress.slice(-4)}`
      : walletAddress
    : '';

  useEffect(() => {
    if (!isAuthenticated) { navigate('/login'); }
  }, [isAuthenticated, navigate]);

  // Support accessible keyboard dismissal via Escape key
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isMobileMenuOpen) {
        setIsMobileMenuOpen(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isMobileMenuOpen]);

  const handleLogout = async () => {
    if (loggingOut) return;
    setLoggingOut(true);
    setIsMobileMenuOpen(false);
    try {
      await logout();
      navigate('/login');
    } finally {
      setLoggingOut(false);
    }
  };

  const allNavItems: Array<{ name: string; path: string; icon: any; roles: Role[] }> = [
    { name: 'Dashboard', path: '/dashboard', icon: LayoutDashboard, roles: ['ADMIN', 'OWNER', 'OFFICIAL', 'VERIFIER'] },
    { name: 'Upload Asset', path: '/upload', icon: FileUp, roles: ['ADMIN', 'OWNER'] },
    { name: 'Role Access', path: '/roles', icon: Users, roles: ['ADMIN', 'OWNER', 'OFFICIAL', 'VERIFIER'] },
    { name: 'Audit Trail', path: '/audit', icon: History, roles: ['ADMIN', 'OWNER', 'OFFICIAL', 'VERIFIER'] },
  ];
  const navItems = allNavItems.filter(item => !role || item.roles.includes(role));

  if (!isAuthenticated) return null;

  return (
    <div className="flex h-screen overflow-hidden bg-[#F7F8FA]">

      {/* ===== MOBILE DRAWER BACKDROP OVERLAY ===== */}
      <div
        className={`fixed inset-0 bg-black/60 backdrop-blur-xs z-40 transition-opacity duration-300 md:hidden ${
          isMobileMenuOpen ? 'opacity-100 pointer-events-auto' : 'opacity-0 pointer-events-none'
        }`}
        onClick={() => setIsMobileMenuOpen(false)}
        aria-hidden="true"
      />

      {/* ===== MOBILE NAVIGATION DRAWER ===== */}
      <aside
        id="mobile-navigation-drawer"
        aria-label="Mobile Navigation"
        aria-hidden={!isMobileMenuOpen}
        className={`fixed inset-y-0 left-0 w-[260px] max-w-[80vw] bg-[#0B0F17] z-50 flex flex-col transition-transform duration-300 ease-in-out md:hidden shadow-2xl border-r border-white/10 ${
          isMobileMenuOpen ? 'translate-x-0 pointer-events-auto' : '-translate-x-full pointer-events-none invisible'
        }`}
      >
        <div className="p-5 flex items-center justify-between border-b border-white/8">
          <div className="flex items-center space-x-2.5">
            <div className="w-8 h-8 rounded-lg bg-primary flex items-center justify-center">
              <Shield className="w-5 h-5 text-white" />
            </div>
            <span className="text-[17px] font-bold tracking-tight text-white">TrueVault</span>
          </div>
          <button
            type="button"
            onClick={() => setIsMobileMenuOpen(false)}
            className="p-1.5 rounded-lg text-gray-400 hover:text-white hover:bg-white/10 transition-colors"
            aria-label="Close navigation menu"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <nav className="flex-1 px-3 py-3 space-y-1 overflow-y-auto">
          {navItems.map((item) => {
            const Icon = item.icon;
            const isActive = location.pathname === item.path;
            return (
              <Link
                key={item.name}
                to={item.path}
                onClick={() => setIsMobileMenuOpen(false)}
                className={`flex items-center space-x-3 px-3 py-2.5 rounded-xl text-sm font-medium transition-all duration-150 ${
                  isActive
                    ? 'bg-primary/10 text-white'
                    : 'text-gray-400 hover:text-gray-200 hover:bg-white/5'
                }`}
              >
                <Icon className={`w-4.5 h-4.5 ${isActive ? 'text-primary' : 'text-gray-500'}`} />
                <span>{item.name}</span>
              </Link>
            );
          })}
        </nav>

        <div className="p-3 border-t border-white/8">
          <button
            type="button"
            disabled={loggingOut}
            onClick={handleLogout}
            className="flex items-center space-x-3 px-3 py-2.5 w-full rounded-xl text-sm font-medium text-gray-400 hover:text-red-400 hover:bg-red-500/10 transition-all disabled:opacity-50"
          >
            <LogOut className="w-4.5 h-4.5" />
            <span>{loggingOut ? 'Signing Out...' : 'Logout Session'}</span>
          </button>
        </div>
      </aside>

      {/* ===== DESKTOP SIDEBAR ===== */}
      <aside className="hidden md:flex w-60 bg-[#0B0F17] border-r border-white/8 flex-col shrink-0">
        <div className="p-5 flex items-center space-x-2.5">
          <div className="w-8 h-8 rounded-lg bg-primary flex items-center justify-center">
            <Shield className="w-5 h-5 text-white" />
          </div>
          <span className="text-[17px] font-bold tracking-tight text-white">TrueVault</span>
        </div>

        <nav className="flex-1 px-3 py-2 space-y-1">
          {navItems.map((item) => {
            const Icon = item.icon;
            const isActive = location.pathname === item.path;
            return (
              <Link key={item.name} to={item.path}
                className={`flex items-center space-x-3 px-3 py-2.5 rounded-xl text-sm font-medium transition-all duration-150 ${
                  isActive
                    ? 'bg-primary/10 text-white'
                    : 'text-gray-500 hover:text-gray-300 hover:bg-white/5'
                }`}>
                <Icon className={`w-4.5 h-4.5 ${isActive ? 'text-primary' : 'text-gray-600'}`} />
                <span>{item.name}</span>
              </Link>
            );
          })}
        </nav>

        <div className="p-3 border-t border-white/8">
          <button
            type="button"
            disabled={loggingOut}
            onClick={handleLogout}
            className="flex items-center space-x-3 px-3 py-2.5 w-full rounded-xl text-sm font-medium text-gray-500 hover:text-red-400 hover:bg-red-500/10 transition-all disabled:opacity-50"
          >
            <LogOut className="w-4.5 h-4.5" />
            <span>{loggingOut ? 'Signing Out...' : 'Logout Session'}</span>
          </button>
        </div>
      </aside>

      {/* ===== LIGHT MAIN WORKSPACE ===== */}
      <div className="flex-1 flex flex-col h-screen overflow-hidden min-w-0">

        {/* Demo Banner */}
        {isDemoMode && (
          <div className="bg-amber-50 border-b border-amber-200 px-4 sm:px-8 py-2.5 flex items-center justify-center shrink-0">
            <span className="text-amber-800 text-xs sm:text-sm font-semibold tracking-wide text-center">
              DEMO MODE – Authentication is simulated
            </span>
          </div>
        )}

        {/* Header */}
        <header className="bg-white border-b border-border-light px-4 sm:px-8 py-3.5 sm:py-4 flex justify-between items-center shrink-0">
          <div className="flex items-center min-w-0 mr-3">
            <button
              type="button"
              onClick={() => setIsMobileMenuOpen(true)}
              className="md:hidden p-2 -ml-1 mr-2.5 rounded-xl text-text-secondary hover:text-text-primary hover:bg-[#F4F6F8] transition-colors focus:outline-hidden focus:ring-2 focus:ring-primary/20"
              aria-label="Open navigation menu"
              aria-expanded={isMobileMenuOpen}
              aria-controls="mobile-navigation-drawer"
            >
              <Menu className="w-5 h-5" />
            </button>
            <h1 className="text-lg sm:text-xl font-bold text-text-primary tracking-tight truncate">
              {navItems.find(i => i.path === location.pathname)?.name ||
                (location.pathname.startsWith('/asset/') ? 'Asset Details' : 'TrueVault')}
            </h1>
          </div>
          <div className="flex items-center space-x-2 sm:space-x-4 shrink-0">
            <span className="hidden md:inline text-xs text-text-secondary">{institutionName}</span>
            {shortWallet && (
              <span
                title={walletAddress || undefined}
                className="hidden sm:inline text-xs text-text-muted font-mono bg-[#F4F6F8] px-2 py-1 rounded border border-border-light"
              >
                {shortWallet}
              </span>
            )}
            <StatusBadge status="info" text={role || 'N/A'} />
          </div>
        </header>

        {/* Scrollable content */}
        <main className="flex-1 overflow-y-auto p-4 sm:p-8">
          <Outlet />
        </main>
      </div>
    </div>
  );
}
