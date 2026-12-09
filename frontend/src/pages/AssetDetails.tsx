import { useParams, Link, useNavigate } from 'react-router-dom';
import { useState, useEffect, useCallback } from 'react';
import { assetService } from '../services/api';
import { classifyPublicVerificationResult, type PublicVerificationPresentation } from '../services/verificationStatus';
import { Download, Shield, Key, Eye, Ban, CheckCircle2, FileText, ArrowLeft, Clock, Search, RotateCcw, Loader2, ExternalLink } from 'lucide-react';
import { Button } from '../components/ui/Button';
import { StatusBadge } from '../components/ui/StatusBadge';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';

export default function AssetDetails() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { role } = useAuth();
  const toast = useToast();
  const [assetState, setAssetState] = useState<{ id: string | undefined; data: any; error: string }>({
    id: undefined,
    data: null,
    error: ''
  });
  const [auditLogs, setAuditLogs] = useState<any[]>([]);
  const [auditLoading, setAuditLoading] = useState<boolean>(true);
  const [auditError, setAuditError] = useState<string>('');
  const [retrying, setRetrying] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState('');
  const [verifying, setVerifying] = useState(false);
  const [verifyPresentation, setVerifyPresentation] = useState<PublicVerificationPresentation | null>(null);
  const [verifyError, setVerifyError] = useState('');
  const [showRawMetadata, setShowRawMetadata] = useState(false);

  useEffect(() => {
    if (!id) return;
    let mounted = true;
    assetService.getAssetDetails(id)
      .then(data => {
        if (mounted) {
          setAssetState({ id, data, error: '' });
        }
      })
      .catch((err: any) => {
        if (!mounted) return;
        const status = err?.response?.status;
        const message =
          status === 403
            ? 'Access Denied: You do not have permission to view this asset.'
            : status === 404
            ? 'Asset not found.'
            : err?.response?.data?.error || err?.message || 'Failed to load asset details.';
        setAssetState({ id, data: null, error: message });
      });
    return () => { mounted = false; };
  }, [id]);

  const assetLoading = Boolean(id && assetState.id !== id);
  const asset = assetState.id === id ? assetState.data : null;
  const assetError = !id ? 'Asset ID is required.' : assetState.id === id ? assetState.error : '';

  const loadAuditTrail = useCallback(() => {
    if (!id) return;
    assetService.getAuditLogs()
      .then(allLogs => {
        const matching = (allLogs || []).filter((l: any) => l.assetId === id);
        matching.sort((a: any, b: any) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
        setAuditLogs(matching);
        setAuditError('');
      })
      .catch(() => {
        setAuditError('Failed to load audit history.');
      })
      .finally(() => {
        setAuditLoading(false);
      });
  }, [id]);

  const handleRetryAudit = () => {
    setAuditError('');
    setAuditLoading(true);
    loadAuditTrail();
  };

  useEffect(() => {
    loadAuditTrail();
  }, [loadAuditTrail]);

  if (assetLoading) return (
    <div className="flex flex-col items-center justify-center h-64 text-text-muted">
      <div className="w-7 h-7 border-2 border-primary border-t-transparent rounded-full animate-spin mb-3"></div>
      Loading details...
    </div>
  );

  if (assetError || !asset) return (
    <div className="max-w-3xl space-y-4">
      <Link to="/dashboard" className="flex items-center text-sm text-text-secondary hover:text-text-primary transition-colors w-fit">
        <ArrowLeft className="w-4 h-4 mr-1.5" /> Back to Vault
      </Link>
      <div className="bg-white rounded-[18px] border border-red-200 p-8 text-center">
        <Ban className="w-10 h-10 text-red-500 mx-auto mb-3" />
        <h2 className="text-lg font-bold text-text-primary mb-1">Unable to Open Asset</h2>
        <p className="text-sm text-red-600">{assetError || 'Asset not found.'}</p>
      </div>
    </div>
  );

  const isOwner = asset.accessStatus === 'OWNER';
  const hasAccess = asset.accessStatus === 'OWNER' || asset.accessStatus === 'SHARED';

  const handleDownload = async () => {
    if (downloading) return;
    setDownloading(true);
    setDownloadError('');
    try {
      const blob = await assetService.downloadAsset(asset.id);
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = asset.name || 'document';
      document.body.appendChild(a);
      a.click();
      setTimeout(() => {
        if (document.body.contains(a)) {
          document.body.removeChild(a);
        }
        window.URL.revokeObjectURL(url);
      }, 1000);
      toast.success(`Download started for ${asset.name}`, 'Asset Decrypted');
    } catch (err: any) {
      const msg =
        err?.response?.data?.error ||
        err?.message ||
        'Failed to download or decrypt asset. Ensure you have valid access permissions.';
      setDownloadError(msg);
      toast.error(msg, 'Download Failed');
    } finally {
      setDownloading(false);
    }
  };

  const handleRetryMint = async () => {
    setRetrying(true);
    try {
      const res = await assetService.retryMint(asset.id);
      toast.success(res.message || 'Blockchain minting retry succeeded!', 'Minting Confirmed');
      setAssetState((prev) =>
        prev.data
          ? {
              ...prev,
              data: {
                ...prev.data,
                blockchainStatus: res.asset?.status || 'CONFIRMED',
                nftTokenId: res.asset?.nftTokenId || prev.data.nftTokenId
              }
            }
          : prev
      );
    } catch (err: any) {
      const apiErr = err?.response?.data?.error;
      const apiDetails = err?.response?.data?.details;
      const msg = apiErr
        ? (apiDetails ? `${apiErr}: ${apiDetails}` : apiErr)
        : err?.message || 'Minting retry failed';
      toast.error(msg, 'Retry Failed');
    } finally {
      setRetrying(false);
    }
  };

  const handleVerify = async () => {
    if (verifying) return;
    setVerifying(true);
    setVerifyError('');
    setVerifyPresentation(null);
    try {
      const result = await assetService.verifyAsset(asset.fileHash);
      const presentation = classifyPublicVerificationResult(Boolean(result.verified), String(result.status || ''));
      setVerifyPresentation(presentation);
      if (presentation.verified) {
        toast.success('Asset cryptographic fingerprint matches blockchain registry.', 'Integrity Verified');
      } else if (presentation.isTemporaryUnavailable) {
        toast.warning(presentation.description, presentation.badgeText);
      } else {
        toast.error(presentation.description, presentation.badgeText);
      }
    } catch (err: any) {
      const msg = err?.response?.data?.error || err?.message || 'An error occurred during blockchain verification.';
      setVerifyError(msg);
      toast.error(msg, 'Verification Error');
    } finally {
      setVerifying(false);
    }
  };

  const formatActionName = (action: string) => {
    return action
      .replace(/_/g, ' ')
      .toLowerCase()
      .replace(/\b\w/g, l => l.toUpperCase());
  };

  return (
    <div className="max-w-5xl space-y-6">
      <Link to="/dashboard" className="flex items-center text-sm text-text-secondary hover:text-text-primary transition-colors w-fit">
        <ArrowLeft className="w-4 h-4 mr-1.5" /> Back to Vault
      </Link>

      <div className="bg-white rounded-[18px] border border-border-light overflow-hidden">
        <div className="px-8 py-6 border-b border-border-light flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
          <div className="flex items-center space-x-4">
            <div className="w-12 h-12 rounded-2xl bg-primary/8 flex items-center justify-center">
              <FileText className="w-6 h-6 text-primary" />
            </div>
            <div>
              <h2 className="text-xl font-bold text-text-primary">{asset.name}</h2>
              <div className="flex items-center space-x-3 mt-1">
                <span className="text-sm text-text-secondary capitalize">{asset.type}</span>
                <span className="text-xs text-text-muted font-mono">ID: {asset.id}</span>
              </div>
            </div>
          </div>
          <div className="flex items-center space-x-3">
            {(isOwner || role === 'ADMIN') && asset.blockchainStatus === 'FAILED' && (
              <Button size="md" variant="secondary" onClick={handleRetryMint} disabled={retrying}>
                <RotateCcw className={`w-4 h-4 mr-2 ${retrying ? 'animate-spin' : ''}`} />
                {retrying ? 'Retrying...' : 'Retry Mint'}
              </Button>
            )}
            {hasAccess ? (
              <Button size="md" onClick={handleDownload} disabled={downloading}>
                {downloading ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <Download className="w-4 h-4 mr-2" />}
                {downloading ? 'Decrypting...' : 'Download'}
              </Button>
            ) : (
              <Button disabled variant="secondary"><Ban className="w-4 h-4 mr-2" /> Access Denied</Button>
            )}
          </div>
        </div>

        {(downloadError || verifyError || verifyPresentation) && (
          <div className="px-8 pt-6 space-y-3">
            {downloadError && (
              <div role="alert" className="p-3.5 rounded-xl bg-red-50 border border-red-200 text-xs text-red-700 flex items-center justify-between gap-3">
                <span><strong>Download failed:</strong> {downloadError}</span>
                <button type="button" onClick={handleDownload} disabled={downloading} className="font-semibold underline shrink-0">
                  Retry Download
                </button>
              </div>
            )}
            {verifyError && (
              <div role="alert" className="p-3.5 rounded-xl bg-red-50 border border-red-200 text-xs text-red-700 flex items-center justify-between gap-3">
                <span><strong>Verification error:</strong> {verifyError}</span>
                <button type="button" onClick={handleVerify} disabled={verifying} className="font-semibold underline shrink-0">
                  Retry Verification
                </button>
              </div>
            )}
            {verifyPresentation && (
              <div className={`p-3.5 rounded-xl border text-xs flex items-center justify-between gap-3 ${verifyPresentation.integrityClass}`}>
                <span><strong>{verifyPresentation.heading}:</strong> {verifyPresentation.description}</span>
                <StatusBadge status={verifyPresentation.badgeStatus} text={verifyPresentation.badgeText} />
              </div>
            )}
          </div>
        )}

        <div className="p-8 grid grid-cols-1 lg:grid-cols-2 gap-10">
          <div className="space-y-6">
            <h3 className="text-sm font-bold text-text-muted uppercase tracking-wider border-b border-border-light pb-3">Cryptographic Metadata</h3>
            <div className="space-y-5">
              <div><p className="text-xs font-bold text-text-muted uppercase tracking-wider mb-1 flex items-center"><Shield className="w-3.5 h-3.5 mr-1.5 text-primary" /> Owner Wallet</p><p className="text-sm font-mono text-text-primary break-all">{asset.ownerWallet}</p></div>
              <div>
                <p className="text-xs font-bold text-text-muted uppercase tracking-wider mb-1 flex items-center"><Key className="w-3.5 h-3.5 mr-1.5 text-accent" /> NFT Token ID</p>
                {(asset.blockchainStatus === 'CONFIRMED' || asset.blockchainStatus === 'DEMO') && asset.nftTokenId ? (
                  <p className="text-sm font-mono text-accent bg-accent/8 inline-block px-2.5 py-1 rounded-lg border border-accent/20">#{asset.nftTokenId}</p>
                ) : (
                  <p className="text-sm font-mono text-text-muted bg-[#F4F6F8] inline-block px-2.5 py-1 rounded-lg border border-border-light">Not minted</p>
                )}
              </div>
              <div><p className="text-xs font-bold text-text-muted uppercase tracking-wider mb-1 flex items-center"><CheckCircle2 className="w-3.5 h-3.5 mr-1.5 text-emerald-600" /> SHA-256 Hash</p><p className="text-xs font-mono text-text-secondary break-all bg-[#F4F6F8] p-3 rounded-xl border border-border-light">{asset.fileHash}</p></div>
              {asset.mintTxHash && /^0x[a-fA-F0-9]{64}$/.test(asset.mintTxHash) && (
                <div>
                  <p className="text-xs font-bold text-text-muted uppercase tracking-wider mb-1">Sepolia Mint Transaction</p>
                  <a
                    href={`https://sepolia.etherscan.io/tx/${asset.mintTxHash}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center text-xs font-mono text-primary hover:underline break-all"
                  >
                    {asset.mintTxHash} <ExternalLink className="w-3.5 h-3.5 ml-1.5 shrink-0" />
                  </a>
                </div>
              )}
            </div>
            <h3 className="text-sm font-bold text-text-muted uppercase tracking-wider border-b border-border-light pb-3 pt-4">Network Status</h3>
            <div className="space-y-3">
              <div className="flex items-center justify-between p-4 rounded-xl bg-[#F7F8FA] border border-border-light">
                <span className="text-sm text-text-secondary">Access Rights</span>
                <StatusBadge status={asset.accessStatus === 'OWNER' ? 'success' : 'info'} text={asset.accessStatus} />
              </div>
              <div className="flex items-center justify-between p-4 rounded-xl bg-[#F7F8FA] border border-border-light">
                <span className="text-sm text-text-secondary">Blockchain</span>
                <StatusBadge
                  status={
                    asset.blockchainStatus === 'CONFIRMED'
                      ? 'success'
                      : asset.blockchainStatus === 'FAILED'
                      ? 'danger'
                      : asset.blockchainStatus === 'DEMO'
                      ? 'info'
                      : 'warning'
                  }
                  text={asset.blockchainStatus}
                />
              </div>
            </div>
          </div>

          <div className="space-y-6">
            <h3 className="text-sm font-bold text-text-muted uppercase tracking-wider border-b border-border-light pb-3">Actions</h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Button
                variant="secondary"
                className="justify-start"
                onClick={() => setShowRawMetadata(v => !v)}
              >
                <Eye className="w-4 h-4 mr-2 text-text-muted" /> {showRawMetadata ? 'Hide Raw Metadata' : 'View Raw Metadata'}
              </Button>
              <Button variant="secondary" className="justify-start" onClick={handleVerify} disabled={verifying}>
                {verifying ? <Loader2 className="w-4 h-4 mr-2 animate-spin text-primary" /> : <Search className="w-4 h-4 mr-2 text-primary" />}
                {verifying ? 'Verifying...' : 'Verify Integrity'}
              </Button>
              {(isOwner || role === 'ADMIN') && (
                <>
                  <Button
                    variant="secondary"
                    className="justify-start"
                    onClick={() => navigate(`/roles?assetId=${asset.id}&mode=grant`)}
                  >
                    <Shield className="w-4 h-4 mr-2 text-blue-500" /> Grant Access
                  </Button>
                  <Button
                    variant="secondary"
                    className="justify-start border-red-200 hover:bg-red-50"
                    onClick={() => navigate(`/roles?assetId=${asset.id}&mode=revoke`)}
                  >
                    <Ban className="w-4 h-4 mr-2 text-red-500" /> Revoke Access
                  </Button>
                </>
              )}
            </div>

            {showRawMetadata && (
              <pre className="p-4 rounded-xl bg-[#0B0F17] text-gray-200 text-xs font-mono overflow-x-auto border border-white/10">
                {JSON.stringify(
                  {
                    id: asset.id,
                    name: asset.name,
                    type: asset.type,
                    ownerWallet: asset.ownerWallet,
                    nftTokenId: asset.nftTokenId,
                    mintTxHash: asset.mintTxHash || null,
                    fileHash: asset.fileHash,
                    accessStatus: asset.accessStatus,
                    blockchainStatus: asset.blockchainStatus,
                    createdAt: asset.createdAt
                  },
                  null,
                  2
                )}
              </pre>
            )}

            <div className="flex items-center justify-between border-b border-border-light pb-3 pt-4">
              <h3 className="text-sm font-bold text-text-muted uppercase tracking-wider">Asset Audit History</h3>
              {auditError && (
                <button
                  onClick={handleRetryAudit}
                  className="inline-flex items-center text-xs font-semibold text-primary hover:underline"
                >
                  <RotateCcw className="w-3 h-3 mr-1" /> Retry
                </button>
              )}
            </div>

            {auditLoading ? (
              <div className="flex items-center space-x-2 py-4 text-xs text-text-muted">
                <div className="w-4 h-4 border-2 border-primary border-t-transparent rounded-full animate-spin"></div>
                <span>Loading asset audit history...</span>
              </div>
            ) : auditError ? (
              <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-600 flex items-center justify-between">
                <span>{auditError}</span>
                <button onClick={handleRetryAudit} className="font-semibold underline ml-2">Retry</button>
              </div>
            ) : auditLogs.length === 0 ? (
              <div className="p-4 rounded-xl bg-[#F7F8FA] border border-border-light text-center">
                <Clock className="w-6 h-6 text-text-muted mx-auto mb-1.5 opacity-40" />
                <p className="text-xs text-text-secondary">No audit events recorded for this asset yet.</p>
                <p className="text-[11px] text-text-muted mt-0.5">Subsequent operations will appear here.</p>
              </div>
            ) : (
              <div className="relative border-l-2 border-border-light ml-3 space-y-5">
                {auditLogs.map((log) => {
                  const isNegative = log.action.toLowerCase().includes('tamper') ||
                                     log.action.toLowerCase().includes('fail') ||
                                     log.action.toLowerCase().includes('denied');
                  return (
                    <div key={log.id} className="relative pl-5">
                      <div
                        className={`absolute -left-[7px] top-1.5 w-3 h-3 rounded-full border-2 border-white ${
                          isNegative ? 'bg-red-500' : 'bg-emerald-500'
                        }`}
                      ></div>
                      <p className="text-sm font-semibold text-text-primary">{formatActionName(log.action)}</p>
                      <p className="text-xs text-text-muted mt-0.5 flex items-center">
                        <Clock className="w-3 h-3 mr-1 text-text-muted" />
                        {new Date(log.timestamp).toLocaleString()}
                      </p>
                    </div>
                  );
                })}
              </div>
            )}
            <div className="text-center pt-2">
              <Link to="/audit" className="text-xs text-primary hover:underline uppercase tracking-wider font-bold">
                View Full Audit Trail →
              </Link>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
