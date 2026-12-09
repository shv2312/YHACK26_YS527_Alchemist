import { useState, useEffect, useCallback } from 'react';
import { assetService } from '../services/api';
import {
  Clock,
  Search,
  Filter,
  ShieldCheck,
  Fingerprint,
  UploadCloud,
  UserCheck,
  Ban,
  AlertTriangle,
  RefreshCw,
  ChevronDown,
  ChevronLeft,
  ChevronRight
} from 'lucide-react';
import { StatusBadge } from '../components/ui/StatusBadge';

const AUDIT_PAGE_SIZE = 25;

function deriveClientActorCategory(action: string): string {
  const act = String(action || '').toUpperCase();
  if (act.startsWith('IDENTITY_')) return 'Verifier / Admin';
  if (act.startsWith('WALLET_')) return 'Account Owner';
  if (act === 'PERMISSION_GRANTED' || act === 'PERMISSION_REVOKED') return 'Owner / Admin';
  if (act === 'ASSET_UPLOADED' || act === 'HASH_GENERATED' || act === 'ENCRYPTION_COMPLETED') return 'Asset Owner';
  if (act === 'AUTHORIZED_ACCESS') return 'Authorized User';
  if (act === 'UNAUTHORIZED_ACCESS_DENIED') return 'Unauthorized Caller';
  if (act === 'TAMPER_DETECTED') return 'Integrity Check';
  if (act === 'LOGIN_SUCCESS' || act === 'LOGIN_FAILED' || act === 'LOGOUT') return 'User Session';
  if (act === 'BLOCKCHAIN_TRANSACTION_DEMO') return 'Mock Adapter';
  if (act.startsWith('BLOCKCHAIN_')) return 'Blockchain Relayer';
  return 'System Event';
}

function classifyAuditStatus(action: string): 'SUCCESS' | 'FAILED' | 'DENIED' {
  const lower = String(action || '').toLowerCase();
  if (lower.includes('denied')) {
    return 'DENIED';
  }
  if (
    lower.includes('failed') ||
    lower.includes('tamper') ||
    lower.includes('unavailable') ||
    lower.includes('rejected') ||
    lower.includes('error')
  ) {
    return 'FAILED';
  }
  return 'SUCCESS';
}

export default function AuditTrail() {
  const [logs, setLogs] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [backendNetwork, setBackendNetwork] = useState<'MOCK' | 'AVAILABLE' | 'UNKNOWN'>('UNKNOWN');
  const [searchQuery, setSearchQuery] = useState('');
  const [filterType, setFilterType] = useState('ALL');
  const [page, setPage] = useState(0);
  const [hasMore, setHasMore] = useState(false);

  const loadAuditData = useCallback(async (targetPage: number = page) => {
    setLoading(true);
    setFetchError(null);
    try {
      const [data, health] = await Promise.all([
        assetService.getAuditLogs({ limit: AUDIT_PAGE_SIZE, offset: targetPage * AUDIT_PAGE_SIZE }),
        assetService.getHealth().catch(() => null)
      ]);
      const bcStatus = String(health?.blockchain || '').toUpperCase();
      const network: 'MOCK' | 'AVAILABLE' | 'UNKNOWN' =
        bcStatus === 'MOCK' ? 'MOCK' : bcStatus === 'AVAILABLE' ? 'AVAILABLE' : 'UNKNOWN';

      const list = Array.isArray(data) ? data : [];
      const mapped = list.map((l: any) => ({
        ...l,
        actor:
          l.actorCategory ||
          l.actor ||
          l.username ||
          l.walletAddress ||
          (l.userId ? `User #${l.userId.substring(0, 8)}` : deriveClientActorCategory(l.action)),
        status: classifyAuditStatus(l.action)
      }));
      setBackendNetwork(network);
      setLogs(mapped);
      setHasMore(list.length === AUDIT_PAGE_SIZE);
    } catch (err: any) {
      const msg = err?.response?.data?.error || err?.message || 'Unable to load audit events from server.';
      setFetchError(msg);
      setLogs([]);
      setHasMore(false);
    } finally {
      setLoading(false);
    }
  }, [page]);

  useEffect(() => {
    let active = true;
    const initAudit = async () => {
      await Promise.resolve();
      if (active) {
        await loadAuditData(page);
      }
    };
    void initAudit();
    return () => {
      active = false;
    };
  }, [loadAuditData, page]);

  const getIcon = (action: string) => {
    const l = action.toLowerCase();
    if (l.includes('identit') || l.includes('login') || l.includes('wallet')) return <Fingerprint className="w-4 h-4" />;
    if (l.includes('upload') || l.includes('encrypt') || l.includes('hash') || l.includes('mint')) return <UploadCloud className="w-4 h-4" />;
    if (l.includes('grant') || l.includes('revok') || l.includes('access')) return <UserCheck className="w-4 h-4" />;
    if (l.includes('denied') || l.includes('fail') || l.includes('tamper') || l.includes('unavailable') || l.includes('rejected')) return <Ban className="w-4 h-4" />;
    return <ShieldCheck className="w-4 h-4" />;
  };

  const resolveRowNetwork = (action: string): { label: string; style: string } => {
    if (String(action || '').toUpperCase() === 'BLOCKCHAIN_TRANSACTION_DEMO' || backendNetwork === 'MOCK') {
      return {
        label: 'MOCK-NET',
        style: 'bg-amber-50 border-amber-200 text-amber-700'
      };
    }
    if (backendNetwork === 'AVAILABLE') {
      return {
        label: 'LIVE-NET',
        style: 'bg-emerald-50 border-emerald-200 text-emerald-600'
      };
    }
    return {
      label: 'DB-LOG',
      style: 'bg-gray-100 border-gray-200 text-gray-600'
    };
  };

  const filtered = logs.filter(l => {
    const matchesSearch =
      l.action.toLowerCase().includes(searchQuery.toLowerCase()) ||
      (l.actor && l.actor.toLowerCase().includes(searchQuery.toLowerCase())) ||
      (l.assetId && l.assetId.toLowerCase().includes(searchQuery.toLowerCase()));
    const matchesFilter =
      filterType === 'ALL' ||
      (filterType === 'SUCCESS' ? l.status === 'SUCCESS' : l.status === 'FAILED' || l.status === 'DENIED');
    return matchesSearch && matchesFilter;
  });

  return (
    <div className="max-w-6xl space-y-6">
      <div className="bg-white rounded-[18px] border border-border-light p-6 flex flex-col md:flex-row justify-between items-start md:items-center gap-4">
        <div>
          <h2 className="text-xl font-bold text-text-primary">Immutable Audit Trail</h2>
          <p className="text-sm text-text-secondary mt-1">Tamper-evident log of all verifications, access controls, and modifications.</p>
        </div>
        <div className="flex flex-col sm:flex-row gap-3 w-full md:w-auto">
          <div className="relative">
            <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-text-muted pointer-events-none" />
            <input
              type="text"
              aria-label="Search audit events"
              placeholder="Search events..."
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              className="input-light pl-9 pr-4 py-2 text-sm w-full sm:w-56"
            />
          </div>
          <div className="relative">
            <Filter className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-text-muted pointer-events-none" />
            <select
              aria-label="Filter audit events by outcome"
              value={filterType}
              onChange={e => setFilterType(e.target.value)}
              className="input-light pl-9 pr-8 py-2 text-sm appearance-none w-full sm:w-40"
            >
              <option value="ALL">All Events</option>
              <option value="SUCCESS">Success</option>
              <option value="FAILED">Failed / Denied</option>
            </select>
            <ChevronDown className="w-4 h-4 absolute right-3 top-1/2 -translate-y-1/2 text-text-muted pointer-events-none" />
          </div>
          <button
            type="button"
            aria-label="Refresh audit events"
            onClick={() => void loadAuditData(page)}
            disabled={loading}
            className="inline-flex items-center justify-center px-3 py-2 rounded-xl border border-border-light bg-[#F7F8FA] hover:bg-gray-100 text-xs font-medium text-text-primary disabled:opacity-50"
            title="Refresh audit events"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      <div className="bg-white rounded-[18px] border border-border-light overflow-hidden">
        {loading ? (
          <div className="flex flex-col items-center justify-center h-64 text-text-muted">
            <div className="w-7 h-7 border-2 border-primary border-t-transparent rounded-full animate-spin mb-3"></div>Loading records...
          </div>
        ) : fetchError ? (
          <div className="flex flex-col items-center justify-center h-64 px-6 text-center">
            <AlertTriangle className="w-10 h-10 mb-3 text-red-500" />
            <p className="text-sm font-semibold text-red-700">Failed to retrieve audit events</p>
            <p className="text-xs text-red-600 mt-1 max-w-md">{fetchError}</p>
            <button
              type="button"
              onClick={() => void loadAuditData(page)}
              className="mt-4 px-4 py-2 rounded-xl bg-red-50 border border-red-200 text-xs font-semibold text-red-700 hover:bg-red-100"
            >
              Retry
            </button>
          </div>
        ) : filtered.length === 0 ? (
          <div className="flex flex-col items-center justify-center h-64 text-text-muted text-sm">
            <Search className="w-10 h-10 mb-3 opacity-30" />
            <p>{logs.length > 0 ? 'No audit events match your current search or filter.' : 'No audit events recorded on this page.'}</p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full">
              <thead className="bg-[#F7F8FA] border-b border-border-light">
                <tr>
                  <th className="px-6 py-3.5 text-left text-xs font-bold text-text-muted uppercase tracking-wider">Event</th>
                  <th className="px-6 py-3.5 text-left text-xs font-bold text-text-muted uppercase tracking-wider">Actor</th>
                  <th className="px-6 py-3.5 text-left text-xs font-bold text-text-muted uppercase tracking-wider">Timestamp</th>
                  <th className="px-6 py-3.5 text-left text-xs font-bold text-text-muted uppercase tracking-wider">Status</th>
                  <th className="px-6 py-3.5 text-right text-xs font-bold text-text-muted uppercase tracking-wider">Network</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-light">
                {filtered.map((log) => {
                  const net = resolveRowNetwork(log.action);
                  return (
                    <tr key={log.id} className="hover:bg-[#F7F8FA] transition-colors">
                      <td className="px-6 py-4 whitespace-nowrap">
                        <div className="flex items-center">
                          <div className={`p-2 rounded-xl bg-[#F4F6F8] border border-border-light mr-3 ${log.status === 'FAILED' || log.status === 'DENIED' ? 'text-red-500' : 'text-primary'}`}>
                            {getIcon(log.action)}
                          </div>
                          <div>
                            <p className="text-sm font-semibold text-text-primary">{log.action}</p>
                            {log.assetId && <p className="text-xs text-text-muted font-mono mt-0.5">Asset: {log.assetId}</p>}
                          </div>
                        </div>
                      </td>
                      <td className="px-6 py-4 whitespace-nowrap"><span className="text-sm font-mono text-text-secondary bg-[#F4F6F8] px-2 py-1 rounded border border-border-light">{log.actor}</span></td>
                      <td className="px-6 py-4 whitespace-nowrap"><div className="flex items-center text-sm text-text-secondary"><Clock className="w-3.5 h-3.5 mr-1.5 text-text-muted" />{new Date(log.timestamp).toLocaleString()}</div></td>
                      <td className="px-6 py-4 whitespace-nowrap"><StatusBadge status={log.status === 'SUCCESS' ? 'success' : 'danger'} text={log.status} /></td>
                      <td className="px-6 py-4 whitespace-nowrap text-right"><span className={`text-xs font-mono border px-2 py-1 rounded-md ${net.style}`}>{net.label}</span></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {/* Pagination Controls */}
        <div className="px-6 py-4 border-t border-border-light bg-[#F7F8FA] flex flex-col sm:flex-row items-center justify-between gap-3 text-xs text-text-secondary">
          <span>
            Page <strong>{page + 1}</strong> • Showing {logs.length} event{logs.length === 1 ? '' : 's'}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setPage(p => Math.max(0, p - 1))}
              disabled={loading || page === 0}
              className="inline-flex items-center px-3 py-1.5 rounded-lg border border-border-light bg-white hover:bg-gray-50 font-medium disabled:opacity-50"
            >
              <ChevronLeft className="w-3.5 h-3.5 mr-1" /> Previous
            </button>
            <button
              type="button"
              onClick={() => setPage(p => p + 1)}
              disabled={loading || !hasMore}
              className="inline-flex items-center px-3 py-1.5 rounded-lg border border-border-light bg-white hover:bg-gray-50 font-medium disabled:opacity-50"
            >
              Next <ChevronRight className="w-3.5 h-3.5 ml-1" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
