import axios from 'axios';

export const api = axios.create({
  baseURL: import.meta.env.VITE_API_BASE_URL || '/api',
});

// Add a request interceptor to include the JWT token and block demo mode
api.interceptors.request.use((config) => {
  if (localStorage.getItem('truevault_demo_mode') === 'true' && config.url !== '/auth/login' && config.url !== '/auth/logout') {
    return Promise.reject(new Error('Real login required for this operation.'));
  }
  const token = localStorage.getItem('truevault_token');
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

export const authService = {
  login: async (username: string, password?: string) => {
    try {
      // Use real backend endpoint with a timeout bound
      const res = await api.post('/auth/login', { username, password }, { timeout: 8000 });
      
      // Store JWT token on success
      if (res.data && res.data.token) {
        localStorage.setItem('truevault_token', res.data.token);
      }
      return res.data;
    } catch (e: any) {
      if (e.message === 'Real login required for this operation.') throw e;
      if (e.response && e.response.data) {
        throw new Error(e.response.data.error || 'Login failed');
      }
      throw new Error('Network error during login');
    }
  },
  
  logout: async () => {
    try {
      await api.post('/auth/logout');
    } catch {
      console.warn('Logout API failed, proceeding with local logout');
    } finally {
      localStorage.removeItem('truevault_token');
    }
    return { message: 'Logged out successfully' };
  },

  getCurrentUser: async () => {
    try {
      const res = await api.get('/auth/me', { timeout: 8000 });
      return res.data;
    } catch (e) {
      localStorage.removeItem('truevault_token');
      throw e;
    }
  }
};

export const assetService = {
  getAssets: async () => {
    try {
      const res = await api.get('/assets');
      return res.data;
    } catch (e: any) {
      if (e.message === 'Real login required for this operation.') throw e;
      throw new Error('Failed to fetch assets');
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

  uploadAsset: async (formData: FormData) => {
    try {
      const res = await api.post('/assets/upload', formData); // Axios automatically sets correct headers for FormData without manual boundary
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

  getAuditLogs: async () => {
    try {
      const res = await api.get('/audit');
      return res.data;
    } catch (e: any) {
      if (e.message === 'Real login required for this operation.') throw e;
      throw new Error('Failed to fetch audit logs');
    }
  }
};
