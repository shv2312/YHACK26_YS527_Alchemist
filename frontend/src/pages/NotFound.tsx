import { Link } from 'react-router-dom';
import { Shield, ArrowLeft, AlertTriangle } from 'lucide-react';
import { Button } from '../components/ui/Button';

export default function NotFound() {
  return (
    <div className="min-h-screen bg-[#F7F8FA] flex flex-col">
      <div className="px-6 py-4 flex items-center justify-between bg-white border-b border-border-light">
        <Link to="/" className="flex items-center space-x-2.5">
          <div className="w-7 h-7 rounded-lg bg-primary flex items-center justify-center">
            <Shield className="w-4 h-4 text-white" />
          </div>
          <span className="text-base font-bold tracking-tight text-text-primary">TrueVault</span>
        </Link>
        <Link to="/" className="text-sm text-text-secondary hover:text-text-primary flex items-center transition-colors">
          <ArrowLeft className="w-4 h-4 mr-1.5" /> Back to home
        </Link>
      </div>

      <div className="flex-1 flex items-center justify-center px-4 py-12">
        <div className="bg-white rounded-[20px] border border-border-light shadow-sm p-10 max-w-md w-full text-center">
          <div className="w-12 h-12 rounded-2xl bg-amber-50 border border-amber-200 flex items-center justify-center mx-auto mb-4">
            <AlertTriangle className="w-6 h-6 text-amber-600" />
          </div>
          <p className="text-xs font-bold uppercase tracking-widest text-text-muted mb-1">404 — Page Not Found</p>
          <h1 className="text-2xl font-bold text-text-primary mb-2">Route Does Not Exist</h1>
          <p className="text-sm text-text-secondary mb-7">
            The requested TrueVault page could not be found or is unavailable.
          </p>
          <div className="flex flex-col sm:flex-row gap-3 justify-center">
            <Link to="/dashboard">
              <Button size="md" className="w-full sm:w-auto">Go to Vault Dashboard</Button>
            </Link>
            <Link to="/verify">
              <Button size="md" variant="secondary" className="w-full sm:w-auto">Public Verify</Button>
            </Link>
          </div>
        </div>
      </div>
    </div>
  );
}
