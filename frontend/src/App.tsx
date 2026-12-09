import type { ReactNode } from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { AuthProvider, useAuth } from './context/AuthContext';
import { ToastProvider } from './context/ToastContext';
import type { Role } from './config/institutions';
import DashboardLayout from './layouts/DashboardLayout';
import Landing from './pages/Landing';
import PublicVerify from './pages/PublicVerify';
import Login from './pages/Login';
import Dashboard from './pages/Dashboard';
import UploadAsset from './pages/UploadAsset';
import AssetDetails from './pages/AssetDetails';
import RoleAccess from './pages/RoleAccess';
import AuditTrail from './pages/AuditTrail';
import NotFound from './pages/NotFound';

function RequireRole({ roles, children }: { roles: Role[]; children: ReactNode }) {
  const { role } = useAuth();
  if (!role || !roles.includes(role)) {
    return <Navigate to="/dashboard" replace />;
  }
  return <>{children}</>;
}

function App() {
  return (
    <ToastProvider>
      <AuthProvider>
        <BrowserRouter>
          <Routes>
            <Route path="/" element={<Landing />} />
            <Route path="/verify" element={<PublicVerify />} />
            <Route path="/login" element={<Login />} />

            {/* Protected Dashboard Routes */}
            <Route element={<DashboardLayout />}>
              <Route path="/dashboard" element={<Dashboard />} />
              <Route
                path="/upload"
                element={
                  <RequireRole roles={['ADMIN', 'OWNER']}>
                    <UploadAsset />
                  </RequireRole>
                }
              />
              <Route path="/asset/:id" element={<AssetDetails />} />
              <Route path="/roles" element={<RoleAccess />} />
              <Route path="/audit" element={<AuditTrail />} />
            </Route>

            <Route path="*" element={<NotFound />} />
          </Routes>
        </BrowserRouter>
      </AuthProvider>
    </ToastProvider>
  );
}

export default App;
