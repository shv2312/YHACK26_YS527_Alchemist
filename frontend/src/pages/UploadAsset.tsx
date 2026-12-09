import React, { useState, useRef, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { assetService } from '../services/api';
import { UploadCloud, File, CheckCircle, Database, Lock, ShieldCheck, Cpu, X, AlertTriangle, ChevronDown } from 'lucide-react';
import { Button } from '../components/ui/Button';

const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

export default function UploadAsset() {
  const navigate = useNavigate();
  const [file, setFile] = useState<File | null>(null);
  const [name, setName] = useState('');
  const [type, setType] = useState('document');
  const [phase, setPhase] = useState<'idle' | 'uploading' | 'processing' | 'completed'>('idle');
  const [uploadPercent, setUploadPercent] = useState(0);
  const [uploadedAssetId, setUploadedAssetId] = useState('');
  const [fileHash, setFileHash] = useState('');
  const [tokenId, setTokenId] = useState('');
  const [error, setError] = useState('');
  const [isDragOver, setIsDragOver] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const redirectTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (redirectTimerRef.current !== null) {
        window.clearTimeout(redirectTimerRef.current);
      }
    };
  }, []);

  const isBusy = phase === 'uploading' || phase === 'processing';

  const selectFile = (selected: File) => {
    setError('');
    if (selected.size > MAX_UPLOAD_BYTES) {
      setError('File size exceeds the 50MB limit.');
      return;
    }
    setFile(selected);
    const baseName = selected.name.includes('.')
      ? selected.name.slice(0, selected.name.lastIndexOf('.'))
      : selected.name;
    setName(baseName || selected.name);
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files[0]) {
      selectFile(e.target.files[0]);
    }
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!isBusy) setIsDragOver(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(false);
    if (isBusy) return;
    if (e.dataTransfer.files && e.dataTransfer.files[0]) {
      selectFile(e.dataTransfer.files[0]);
    }
  };

  const removeFile = () => {
    if (isBusy) return;
    setFile(null);
    setName('');
    setError('');
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleUpload = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    if (!file) { setError('Please select a file.'); return; }
    if (!name.trim()) { setError('Asset name is required.'); return; }

    setPhase('uploading');
    setUploadPercent(0);
    try {
      const formData = new FormData();
      formData.append('file', file);
      formData.append('name', name.trim());
      formData.append('type', type);

      const response = await assetService.uploadAsset(formData, (pct) => {
        setUploadPercent(pct);
        if (pct >= 100) {
          setPhase('processing');
        }
      });

      if (response && response.asset) {
        setUploadedAssetId(response.asset.id || '');
        setFileHash(response.asset.fileHash || '');
        setTokenId(response.asset.nftTokenId || '');
        setPhase('completed');
        redirectTimerRef.current = window.setTimeout(() => navigate('/dashboard'), 3500);
      } else {
        throw new Error('Invalid response received from upload service.');
      }
    } catch (err: any) {
      const backendErr = err?.response?.data?.error;
      const backendDetails = err?.response?.data?.details;
      const message = backendErr
        ? (backendDetails ? `${backendErr}: ${backendDetails}` : backendErr)
        : err?.message || 'Upload failed';
      setError(message);
      setPhase('idle');
      setUploadPercent(0);
    }
  };

  const getStepStatus = (step: 'transfer' | 'server_crypto' | 'mint') => {
    if (phase === 'completed') {
      return { color: 'text-emerald-600 border-emerald-200 bg-emerald-50', label: 'Completed' };
    }
    if (phase === 'uploading') {
      if (step === 'transfer') {
        return { color: 'text-primary border-primary bg-primary/8', label: `Uploading (${uploadPercent}%)` };
      }
      return { color: 'text-gray-300 border-border-light bg-white', label: 'Waiting' };
    }
    if (phase === 'processing') {
      if (step === 'transfer') {
        return { color: 'text-emerald-600 border-emerald-200 bg-emerald-50', label: 'Uploaded (100%)' };
      }
      return { color: 'text-primary border-primary bg-primary/8 animate-pulse', label: 'In Progress' };
    }
    return { color: 'text-gray-300 border-border-light bg-white', label: 'Waiting' };
  };

  return (
    <div className="max-w-5xl grid grid-cols-1 lg:grid-cols-3 gap-8">
      <div className="lg:col-span-2">
        <div className="bg-white rounded-[18px] border border-border-light p-6 sm:p-8">
          <div className="border-b border-border-light pb-4 mb-6">
            <h2 className="text-xl font-bold text-text-primary">Secure Asset Upload</h2>
            <p className="text-sm text-text-secondary mt-1">Upload and encrypt sensitive files before recording ownership on-chain.</p>
          </div>

          {phase === 'completed' ? (
            <div className="text-center py-10 space-y-4">
              <CheckCircle className="w-20 h-20 text-emerald-500 mx-auto mb-3" />
              <h3 className="text-2xl font-bold text-text-primary">Asset Secured</h3>
              <p className="text-text-secondary max-w-sm mx-auto">File encrypted, SHA-256 recorded, and ownership proof registered.</p>
              {fileHash && (
                <div className="max-w-lg mx-auto bg-[#F4F6F8] p-3.5 rounded-xl border border-border-light text-left">
                  <p className="text-[11px] text-primary uppercase font-bold mb-1">SHA-256 Hash</p>
                  <code className="text-xs text-text-secondary break-all font-mono">{fileHash}</code>
                </div>
              )}
              {tokenId && (
                <div className="max-w-lg mx-auto bg-[#F4F6F8] p-3.5 rounded-xl border border-border-light text-left">
                  <p className="text-[11px] text-text-muted uppercase font-bold mb-1">NFT Token ID</p>
                  <code className="text-xs text-text-secondary break-all font-mono">#{tokenId}</code>
                </div>
              )}
              <div className="flex flex-wrap justify-center gap-3 pt-3">
                {uploadedAssetId && (
                  <Button type="button" size="md" onClick={() => navigate(`/asset/${uploadedAssetId}`)}>
                    View Asset Details
                  </Button>
                )}
                <Button type="button" variant="secondary" size="md" onClick={() => navigate('/dashboard')}>
                  Go to Vault
                </Button>
              </div>
              <p className="text-xs text-primary pt-1">Redirecting to vault shortly...</p>
            </div>
          ) : (
            <form onSubmit={handleUpload} className="space-y-6">
              {error && (
                <div role="alert" className="p-3.5 rounded-xl bg-red-50 border border-red-200 flex items-start text-red-700 text-sm">
                  <AlertTriangle className="w-4 h-4 mr-2.5 shrink-0 mt-0.5" /><span>{error}</span>
                </div>
              )}

              <input
                ref={fileInputRef}
                type="file"
                id="file-upload"
                className="hidden"
                onChange={handleFileChange}
                disabled={isBusy}
                accept=".pdf,.doc,.docx,.jpg,.jpeg,.png"
              />

              <div
                role="button"
                tabIndex={isBusy ? -1 : 0}
                aria-label="Select or drag and drop a document to upload"
                onClick={() => { if (!isBusy) fileInputRef.current?.click(); }}
                onKeyDown={(e) => {
                  if ((e.key === 'Enter' || e.key === ' ') && !isBusy) {
                    e.preventDefault();
                    fileInputRef.current?.click();
                  }
                }}
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
                onDrop={handleDrop}
                className={`border-2 border-dashed rounded-2xl p-8 sm:p-10 text-center transition-all relative group ${
                  isBusy ? 'opacity-75 cursor-default border-border-light bg-[#F7F8FA]' :
                  isDragOver ? 'border-primary bg-primary/8 cursor-pointer' :
                  file ? 'border-emerald-300 bg-emerald-50/30 cursor-pointer' :
                  'border-border-light bg-[#F7F8FA] hover:border-primary/40 cursor-pointer'
                }`}
              >
                {file ? (
                  <div className="flex flex-col items-center">
                    <File className="w-14 h-14 text-primary mb-3" />
                    <span className="text-text-primary font-bold text-lg break-all">{file.name}</span>
                    <span className="text-text-secondary text-sm mt-1">{(file.size / 1024 / 1024).toFixed(2)} MB • {file.type || 'Unknown type'}</span>
                  </div>
                ) : (
                  <div className="flex flex-col items-center">
                    <UploadCloud className="w-14 h-14 text-gray-300 mb-3 group-hover:text-primary transition-colors" />
                    <span className="text-text-primary font-bold text-lg mb-1">Click to select or drag and drop</span>
                    <span className="text-text-muted text-sm">PDF, DOC, JPG, PNG (Max 50MB)</span>
                  </div>
                )}
                {file && !isBusy && (
                  <button
                    type="button"
                    aria-label="Remove selected file"
                    onClick={(e) => { e.stopPropagation(); removeFile(); }}
                    className="absolute top-3 right-3 p-2 rounded-full bg-red-50 text-red-500 hover:bg-red-100 transition-colors"
                  >
                    <X className="w-4 h-4" />
                  </button>
                )}
              </div>

              {isBusy && (
                <div className="space-y-2">
                  <div className="flex justify-between text-xs font-medium text-text-secondary">
                    <span>
                      {phase === 'uploading'
                        ? `Uploading encrypted payload (${uploadPercent}%)...`
                        : 'Encrypting (AES-256-GCM), hashing (SHA-256), and minting NFT...'}
                    </span>
                    <span className="font-mono">{uploadPercent}%</span>
                  </div>
                  <div className="w-full h-2 bg-gray-100 rounded-full overflow-hidden">
                    <div
                      className={`h-full transition-all duration-200 ${phase === 'processing' ? 'bg-primary animate-pulse' : 'bg-primary'}`}
                      style={{ width: `${Math.max(5, uploadPercent)}%` }}
                    />
                  </div>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
                <div>
                  <label htmlFor="upload-asset-name" className="block text-sm font-medium text-text-primary mb-1.5">Asset Name</label>
                  <input
                    id="upload-asset-name"
                    type="text"
                    required
                    value={name}
                    disabled={isBusy}
                    onChange={(e) => setName(e.target.value)}
                    className="input-light"
                    placeholder="Name..."
                  />
                </div>
                <div>
                  <label htmlFor="upload-asset-type" className="block text-sm font-medium text-text-primary mb-1.5">Classification</label>
                  <div className="relative">
                    <select
                      id="upload-asset-type"
                      value={type}
                      disabled={isBusy}
                      onChange={(e) => setType(e.target.value)}
                      className="input-light appearance-none pr-9"
                    >
                      <option value="document">Legal Document</option>
                      <option value="identity">Identity Proof</option>
                      <option value="financial">Financial Record</option>
                      <option value="medical">Medical Record</option>
                      <option value="intellectual">Intellectual Property</option>
                    </select>
                    <ChevronDown className="w-4 h-4 text-text-muted absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  </div>
                </div>
              </div>
              <Button type="submit" disabled={!file || isBusy} isLoading={isBusy} className="w-full" size="lg">
                {phase === 'uploading'
                  ? `Uploading (${uploadPercent}%)...`
                  : phase === 'processing'
                  ? 'Encrypting & Minting...'
                  : 'Secure Upload & Mint NFT'}
              </Button>
            </form>
          )}
        </div>
      </div>

      {/* Pipeline */}
      <div className="lg:col-span-1">
        <div className="bg-white rounded-[18px] border border-border-light p-6 h-full flex flex-col">
          <h3 className="text-sm font-bold text-text-muted uppercase tracking-wider pb-4 border-b border-border-light mb-6">Processing Pipeline</h3>
          <div className="space-y-7 flex-1">
            {[
              { step: 'transfer' as const, title: 'Encrypted Transport', icon: Database },
              { step: 'server_crypto' as const, title: 'SHA-256 & AES-256-GCM', icon: Lock },
              { step: 'mint' as const, title: 'NFT Mint & Confirm', icon: Cpu },
              { step: 'mint' as const, title: 'Ledger Verification', icon: ShieldCheck }
            ].map((item, idx) => {
              const status = getStepStatus(item.step);
              return (
                <div key={idx} className="flex items-center">
                  <div className={`w-9 h-9 rounded-full border-2 flex items-center justify-center shrink-0 ${status.color}`}>
                    <item.icon className="w-4 h-4" />
                  </div>
                  <div className="ml-4">
                    <div className={`font-semibold text-sm ${phase !== 'idle' ? 'text-text-primary' : 'text-text-muted'}`}>{item.title}</div>
                    <div className="text-xs text-text-muted font-mono uppercase tracking-wider mt-0.5">{status.label}</div>
                  </div>
                </div>
              );
            })}
          </div>
          <div className="mt-6 pt-4 border-t border-border-light text-center">
            <span className="text-[10px] text-primary uppercase font-bold tracking-widest bg-primary/8 border border-primary/20 px-3 py-1 rounded-full">Blockchain Registry</span>
          </div>
        </div>
      </div>
    </div>
  );
}
