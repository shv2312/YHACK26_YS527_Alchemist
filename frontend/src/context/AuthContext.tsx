import { createContext, useContext, useState, useEffect, type ReactNode } from 'react';
import type { Role } from '../config/institutions';
import { authService } from '../services/api';

interface AuthState {
  institutionName: string | null;
  role: Role | null;
  walletAddress: string | null;
  isAuthenticated: boolean;
  isDemoMode: boolean;
  isLoading: boolean;
}

interface AuthContextType extends AuthState {
  login: (institutionName: string, role: Role, walletAddress: string, isDemoMode?: boolean) => void;
  logout: () => void;
  updateWalletAddress: (walletAddress: string) => void;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const AuthProvider = ({ children }: { children: ReactNode }) => {
  const [authState, setAuthState] = useState<AuthState>({
    institutionName: null,
    role: null,
    walletAddress: null,
    isAuthenticated: false,
    isDemoMode: false,
    isLoading: true,
  });

  useEffect(() => {
    let isMounted = true;
    
    const checkAuth = async () => {
      try {
        const token = localStorage.getItem('truevault_token');
        if (token) {
          localStorage.removeItem('truevault_demo_mode');
          const data = await authService.getCurrentUser();
          if (isMounted && data?.user) {
            const authoritativeRole = (data.user.role as Role) || 'VERIFIER';
            const authoritativeWallet = data.user.walletAddress ?? null;
            const storedInstitution = localStorage.getItem('truevault_institution_name');
            setAuthState({
              institutionName: storedInstitution || 'TrueVault Integrated',
              role: authoritativeRole,
              walletAddress: authoritativeWallet,
              isAuthenticated: true,
              isDemoMode: false,
              isLoading: false,
            });
          }
          return;
        }

        const isDemo = Boolean(import.meta.env.DEV && localStorage.getItem('truevault_demo_mode') === 'true');
        if (isDemo) {
          localStorage.removeItem('truevault_demo_mode');
        }
      } catch (error) {
        console.warn('Auth check failed:', error);
      } finally {
        if (isMounted) {
          setAuthState(prev => ({ ...prev, isLoading: false }));
        }
      }
    };
    
    checkAuth();
    
    return () => {
      isMounted = false;
    };
  }, []);

  const login = (institutionName: string, role: Role, walletAddress: string, isDemoMode: boolean = false) => {
    if (institutionName && institutionName !== 'Unknown') {
      localStorage.setItem('truevault_institution_name', institutionName);
    } else {
      localStorage.removeItem('truevault_institution_name');
    }
    setAuthState({
      institutionName,
      role,
      walletAddress,
      isAuthenticated: true,
      isDemoMode,
      isLoading: false,
    });
  };

  const logout = async () => {
    localStorage.removeItem('truevault_demo_mode');
    localStorage.removeItem('truevault_institution_name');
    await authService.logout();
    setAuthState({
      institutionName: null,
      role: null,
      walletAddress: null,
      isAuthenticated: false,
      isDemoMode: false,
      isLoading: false,
    });
  };

  const updateWalletAddress = (nextWallet: string) => {
    setAuthState(prev => ({ ...prev, walletAddress: nextWallet }));
  };

  if (authState.isLoading) {
    return <div className="min-h-screen flex items-center justify-center bg-[#F7F8FA]"><div className="w-8 h-8 border-4 border-primary border-t-transparent rounded-full animate-spin"></div></div>;
  }

  return (
    <AuthContext.Provider value={{ ...authState, login, logout, updateWalletAddress }}>
      {children}
    </AuthContext.Provider>
  );
};

// oxlint-disable-next-line react/only-export-components
// eslint-disable-next-line react-refresh/only-export-components
export const useAuth = () => {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
