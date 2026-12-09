import axios from 'axios';

export const AUTH_REQUEST_TIMEOUT_MS = 60000;

export const api = axios.create({
  baseURL: import.meta.env.VITE_API_BASE_URL || '/api',
});

// Add a request interceptor to attach the JWT token and block unauthenticated demo sessions
api.interceptors.request.use((config) => {
  const token = localStorage.getItem('truevault_token');
  const isDemo = Boolean(import.meta.env.DEV && localStorage.getItem('truevault_demo_mode') === 'true');
  const isDemoOnly = isDemo && !token;
  const isPublicAuth = config.url === '/auth/login' || config.url === '/auth/logout';
  const isPublicVerify = typeof config.url === 'string' && config.url.startsWith('/assets/verify');

  if (isDemoOnly && !isPublicAuth && !isPublicVerify) {
    return Promise.reject(new Error('Real login required for this operation.'));
  }
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

export const authService = {
  login: async (username: string, password?: string) => {
    try {
      // Allow enough time for free-tier backend cold starts (e.g. Render Free wake-up)
      const res = await api.post('/auth/login', { username, password }, { timeout: AUTH_REQUEST_TIMEOUT_MS });
      
      // Store JWT token on success and clear any leftover demo-mode flag
      if (res.data && res.data.token) {
        localStorage.removeItem('truevault_demo_mode');
        localStorage.setItem('truevault_token', res.data.token);
      }
      return res.data;
    } catch (e: any) {
      if (e.message === 'Real login required for this operation.') throw e;
      if (e.response && e.response.data) {
        const err: any = new Error(e.response.data.error || 'Login failed');
        err.response = e.response;
        throw err;
      }
      if (e.code === 'ECONNABORTED' || String(e.message || '').toLowerCase().includes('timeout')) {
        const timeoutErr: any = new Error('Backend server is waking up or timed out. Please try again in a few seconds.');
        timeoutErr.code = e.code;
        timeoutErr.request = e.request;
        throw timeoutErr;
      }
      if (e.request) {
        const netErr: any = new Error('Network error during login');
        netErr.request = e.request;
        throw netErr;
      }
      throw new Error('Network error during login');
    }
  },
  
  logout: async () => {
    try {
      await api.post('/auth/logout', undefined, { timeout: AUTH_REQUEST_TIMEOUT_MS });
    } catch {
      console.warn('Logout API failed, proceeding with local logout');
    } finally {
      localStorage.removeItem('truevault_token');
    }
    return { message: 'Logged out successfully' };
  },

  getCurrentUser: async () => {
    try {
      const res = await api.get('/auth/me', { timeout: AUTH_REQUEST_TIMEOUT_MS });
      return res.data;
    } catch (e: any) {
      const status = e?.response?.status;
      // Only clear stored session token when the server explicitly rejects auth (401/403).
      // Temporary network failures or cold-start timeouts preserve the existing token.
      if (status === 401 || status === 403) {
        localStorage.removeItem('truevault_token');
      }
      throw e;
    }
  },

  requestWalletChallenge: async (walletAddress: string): Promise<WalletChallengeResponse> => {
    const res = await api.post('/auth/wallet/challenge', {
      walletAddress,
      action: 'BIND_WALLET'
    });
    return res.data;
  },

  bindWallet: async (payload: {
    challengeId: string;
    walletAddress: string;
    signature: string;
  }): Promise<WalletBindResponse> => {
    const res = await api.post('/auth/wallet/bind', payload);
    return res.data;
  }
};

export interface WalletChallengeResponse {
  challengeId: string;
  walletAddress: string;
  action: string;
  chainId: number;
  domain: string;
  message: string;
  expiresAt: string;
}

export interface WalletBindResponse {
  message: string;
  walletAddress: string;
  previousWallet: string | null;
  onChainVerified: boolean | null;
}

export interface PermissionPermitPayload {
  tokenId: string;
  owner: string;
  grantee: string;
  nonce: string;
  deadline: string;
  signature: string;
}

export interface PermitNonceResponse {
  assetId: string;
  tokenId: string;
  ownerWallet: string | null;
  nonce: string;
  domainSeparator: string;
  contractAddress?: string | null;
}

export interface HealthResponse {
  status: string;
  timestamp: string;
  database: string;
  blockchain: string;
}

export interface IdentityRegistrationResponse {
  message: string;
  walletAddress: string;
  status: string;
  alreadyVerified: boolean;
  txHash: string | null;
}

export interface IdentityStatusResponse {
  walletAddress: string;
  verified: boolean;
}

export const assetService = {
  getAssets: async () => {
    try {
      const res = await api.get('/assets');
      return res.data;
    } catch (e: any) {
      if (e.message === 'Real login required for this operation.') throw e;
      const errMsg = e.response?.data?.error || e.message || 'Failed to fetch assets';
      const err: any = new Error(errMsg);
      err.response = e.response;
      throw err;
    }
  },
  
  getAssetDetails: async (id: string) => {
    try {
      const res = await api.get(`/assets/${id}`);
      return res.data;
    } catch (e: any) {
      if (e.message === 'Real login required for this operation.') throw e;
      throw e;
    }
  },

  uploadAsset: async (formData: FormData, onUploadProgress?: (percent: number) => void) => {
    try {
      const res = await api.post('/assets/upload', formData, {
        onUploadProgress: (progressEvent) => {
          if (!onUploadProgress || !progressEvent.total) return;
          const percent = Math.min(100, Math.max(0, Math.round((progressEvent.loaded * 100) / progressEvent.total)));
          onUploadProgress(percent);
        }
      }); // Axios automatically sets correct headers for FormData without manual boundary
      return res.data;
    } catch (e: any) {
      if (e.message === 'Real login required for this operation.') throw e;
      throw e;
    }
  },

  getPermissions: async (assetId: string) => {
    try {
      const res = await api.get(`/assets/${assetId}/permissions`);
      return res.data;
    } catch (e: any) {
      if (e.message === 'Real login required for this operation.') throw e;
      throw e;
    }
  },

  grantPermission: async (assetId: string, walletAddress: string, role?: string) => {
    try {
      const res = await api.post(`/assets/${assetId}/permissions`, { walletAddress, role });
      return res.data;
    } catch (e: any) {
      if (e.message === 'Real login required for this operation.') throw e;
      throw e;
    }
  },

  revokePermission: async (assetId: string, walletAddress: string) => {
    try {
      const res = await api.delete(`/assets/${assetId}/permissions/${walletAddress}`);
      return res.data;
    } catch (e: any) {
      if (e.message === 'Real login required for this operation.') throw e;
      throw e;
    }
  },

  getPermissionNonce: async (assetId: string): Promise<PermitNonceResponse> => {
    try {
      const res = await api.get(`/assets/${assetId}/permissions/nonce`);
      return res.data;
    } catch (e: any) {
      if (e.message === 'Real login required for this operation.') throw e;
      throw e;
    }
  },

  grantPermissionWithPermit: async (assetId: string, permit: PermissionPermitPayload) => {
    try {
      const res = await api.post(`/assets/${assetId}/permissions/grant-permit`, permit);
      return res.data;
    } catch (e: any) {
      if (e.message === 'Real login required for this operation.') throw e;
      throw e;
    }
  },

  revokePermissionWithPermit: async (assetId: string, permit: PermissionPermitPayload) => {
    try {
      const res = await api.post(`/assets/${assetId}/permissions/revoke-permit`, permit);
      return res.data;
    } catch (e: any) {
      if (e.message === 'Real login required for this operation.') throw e;
      throw e;
    }
  },

  retryMint: async (id: string) => {
    try {
      const res = await api.post(`/assets/${id}/retry-mint`);
      return res.data;
    } catch (e: any) {
      if (e.message === 'Real login required for this operation.') throw e;
      throw e;
    }
  },

  verifyAsset: async (hash: string) => {
    try {
      const res = await api.get(`/assets/verify/${hash}`);
      return res.data;
    } catch (e: any) {
      if (e.message === 'Real login required for this operation.') throw e;
      throw e;
    }
  },

  downloadAsset: async (id: string) => {
    try {
      const res = await api.get(`/assets/${id}/download`, { responseType: 'blob' });
      return res.data;
    } catch (e: any) {
      if (e.message === 'Real login required for this operation.') throw e;
      throw e;
    }
  },

  getHealth: async (): Promise<HealthResponse> => {
    const res = await api.get('/health');
    return res.data;
  },

  registerIdentity: async (walletAddress: string): Promise<IdentityRegistrationResponse> => {
    try {
      const res = await api.post('/identities/register', { walletAddress });
      return res.data;
    } catch (e: any) {
      if (e.message === 'Real login required for this operation.') throw e;
      throw e;
    }
  },

  getIdentityStatus: async (walletAddress: string): Promise<IdentityStatusResponse> => {
    try {
      const res = await api.get(`/identities/${encodeURIComponent(walletAddress)}`);
      return res.data;
    } catch (e: any) {
      if (e.message === 'Real login required for this operation.') throw e;
      throw e;
    }
  },

  getAuditLogs: async (params?: { limit?: number; offset?: number }) => {
    try {
      const res = await api.get('/audit', { params });
      return res.data;
    } catch (e: any) {
      if (e.message === 'Real login required for this operation.') throw e;
      const errMsg = e.response?.data?.error || e.message || 'Failed to fetch audit logs';
      const err: any = new Error(errMsg);
      err.response = e.response;
      throw err;
    }
  }
};
