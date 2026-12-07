import React, { useState, useRef } from 'react';
import { Link } from 'react-router-dom';
import { Search, Shield, CheckCircle, AlertTriangle, ArrowLeft, UploadCloud, X, Copy, Check, FileCheck } from 'lucide-react';
import { Button } from '../components/ui/Button';
import { StatusBadge } from '../components/ui/StatusBadge';
import { assetService } from '../services/api';

const MAX_FILE_SIZE = 50 * 1024 * 1024; // 50MB limit

function formatFileSize(bytes: number): string {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`;
}

async function calculateFileSHA256(file: File): Promise<string> {
  if (!window.crypto || !window.crypto.subtle) {
    throw new Error('Web Crypto API is not available in your browser environment.');
  }
  const arrayBuffer = await file.arrayBuffer();
  const hashBuffer = await crypto.subtle.digest('SHA-256', arrayBuffer);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}

export default function PublicVerify() {
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<any>(null);
  const [error, setError] = useState('');
  const [validationError, setValidationError] = useState('');

  // File hashing state
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [isHashing, setIsHashing] = useState(false);
  const [hashingError, setHashingError] = useState('');
  const [isDragOver, setIsDragOver] = useState(false);
  const [copied, setCopied] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const hashingIdRef = useRef<number>(0);

  const processFile = async (file: File) => {
    setError('');
    setValidationError('');
    setResult(null);
    setHashingError('');

    if (file.size > MAX_FILE_SIZE) {
      setSelectedFile(null);
      setQuery('');
      setHashingError(`File size (${formatFileSize(file.size)}) exceeds the maximum allowed limit of 50MB.`);
      if (fileInputRef.current) fileInputRef.current.value = '';
      return;
    }

    setSelectedFile(file);
    setIsHashing(true);
    const currentId = ++hashingIdRef.current;

    try {
      const computedHash = await calculateFileSHA256(file);
      if (hashingIdRef.current === currentId) {
        setQuery(computedHash);
        setIsHashing(false);
      }
    } catch (err: any) {
      if (hashingIdRef.current === currentId) {
        setHashingError(err?.message || 'Failed to read document or compute SHA-256 fingerprint.');
        setIsHashing(false);
      }
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files[0]) {
      processFile(e.target.files[0]);
    }
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(true);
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
    if (e.dataTransfer.files && e.dataTransfer.files[0]) {
      processFile(e.dataTransfer.files[0]);
    }
  };

  const handleClearFile = (e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    setSelectedFile(null);
    setQuery('');
    setHashingError('');
    setValidationError('');
    setResult(null);
    setError('');
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleCopyHash = () => {
    if (!query) return;
    navigator.clipboard.writeText(query);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handleVerify = async (e: React.FormEvent) => {
    e.preventDefault();
    if (loading || isHashing) return;

    setError('');
    setValidationError('');
    setResult(null);

    const normalized = query.trim().toLowerCase();
    if (!normalized) {
      setValidationError('Please select a document or enter an asset SHA-256 hash.');
      return;
    }

    const sha256Regex = /^[a-fA-F0-9]{64}$/;
    if (!sha256Regex.test(normalized)) {
      setValidationError('Invalid SHA-256 format. Expected exactly 64 hexadecimal characters.');
      return;
    }

    setLoading(true);
    try {
      const verifyRes = await assetService.verifyAsset(normalized);
      setResult({
        verified: verifyRes.verified,
        blockchainStatus: verifyRes.status,
        fileHash: normalized,
        fileName: selectedFile?.name || null
      });
    } catch (err: any) {
      if (err.response?.status === 404) {
        setError('No registered asset found matching this SHA-256 fingerprint on the TrueVault ledger.');
      } else if (err.response?.status === 400) {
        setError(err.response?.data?.error || 'Invalid SHA-256 format. Expected exactly 64 hexadecimal characters.');
      } else {
        setError(err.response?.data?.error || 'Verification service unavailable. Please check your connection and try again.');
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#F7F8FA]">
      {/* Top bar */}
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

      <div className="flex items-center justify-center px-4 py-12">
        <div className="w-full max-w-[660px]">
          <div className="bg-white rounded-[20px] border border-border-light shadow-sm p-8 sm:p-10 mb-6">
            <h2 className="text-2xl font-bold text-text-primary mb-2">Verify Asset Integrity</h2>
            <p className="text-text-secondary text-[15px] mb-6">
              Verify cryptographic ownership and tamper-evident records on the TrueVault ledger.
            </p>

            {/* Client-Side Document Dropzone */}
            <div className="mb-6">
              <label className="block text-sm font-semibold text-text-primary mb-2">
                Document Fingerprinting (Client-Side)
              </label>

              <input
                ref={fileInputRef}
                type="file"
                className="hidden"
                id="verify-file-input"
                onChange={handleFileChange}
                disabled={isHashing || loading}
              />

              <div
                role="button"
                tabIndex={0}
                aria-label="Upload document to calculate SHA-256 fingerprint"
                onClick={() => { if (!isHashing && !loading) fileInputRef.current?.click(); }}
                onKeyDown={(e) => {
                  if ((e.key === 'Enter' || e.key === ' ') && !isHashing && !loading) {
                    e.preventDefault();
                    fileInputRef.current?.click();
                  }
                }}
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
                onDrop={handleDrop}
                className={`border-2 border-dashed rounded-2xl p-6 sm:p-8 text-center transition-all cursor-pointer relative group ${
                  isDragOver
                    ? 'border-primary bg-primary/8 shadow-inner'
                    : selectedFile
                    ? 'border-emerald-300 bg-emerald-50/40'
                    : 'border-border-light bg-[#F7F8FA] hover:border-primary/40 hover:bg-[#F4F6F8]'
                }`}
              >
                {selectedFile ? (
                  <div className="flex flex-col items-center">
                    <div className="w-12 h-12 rounded-2xl bg-emerald-100 flex items-center justify-center mb-3">
                      <FileCheck className="w-6 h-6 text-emerald-600" />
                    </div>
                    <span className="text-text-primary font-bold text-base max-w-full truncate px-4">
                      {selectedFile.name}
                    </span>
                    <span className="text-text-secondary text-xs mt-1">
                      {formatFileSize(selectedFile.size)}
                    </span>
                    {isHashing ? (
                      <div className="mt-3 inline-flex items-center space-x-2 text-xs font-semibold text-primary bg-primary/10 px-3 py-1.5 rounded-full animate-pulse">
                        <div className="w-3.5 h-3.5 border-2 border-primary border-t-transparent rounded-full animate-spin"></div>
                        <span>Calculating SHA-256 fingerprint in browser...</span>
                      </div>
                    ) : (
                      <span className="mt-2 text-xs text-emerald-700 font-medium">
                        SHA-256 computed locally in browser
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={handleClearFile}
                      aria-label="Remove document"
                      className="absolute top-3 right-3 p-1.5 rounded-full bg-white border border-border-light text-text-muted hover:text-red-500 hover:bg-red-50 transition-colors shadow-xs"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                ) : (
                  <div className="flex flex-col items-center">
                    <UploadCloud className="w-12 h-12 text-gray-300 mb-2.5 group-hover:text-primary transition-colors" />
                    <span className="text-text-primary font-semibold text-sm mb-1">
                      Click to select or drag & drop document
                    </span>
                    <span className="text-text-muted text-xs">
                      Any document format supported • Max 50MB
                    </span>
                  </div>
                )}
              </div>

              {/* Privacy Notice */}
              <div className="mt-3 p-3.5 rounded-xl bg-blue-50/80 border border-blue-200/70 text-xs text-blue-900 flex items-start space-x-2.5">
                <Shield className="w-4 h-4 text-primary shrink-0 mt-0.5" />
                <span className="leading-relaxed">
                  <strong>Privacy Guarantee:</strong> Your document is hashed locally in your browser. The document itself is never uploaded for hash calculation. Only the SHA-256 fingerprint is sent when you choose to verify.
                </span>
              </div>

              {hashingError && (
                <div className="mt-3 p-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-700 flex items-center">
                  <AlertTriangle className="w-4 h-4 mr-2 shrink-0 text-red-500" />
                  <span>{hashingError}</span>
                </div>
              )}
            </div>

            {/* Separator */}
            <div className="relative my-6">
              <div className="absolute inset-0 flex items-center">
                <div className="w-full border-t border-border-light"></div>
              </div>
              <div className="relative flex justify-center text-xs uppercase">
                <span className="bg-white px-3 font-bold text-text-muted tracking-wider">
                  Or verify by hash directly
                </span>
              </div>
            </div>

            {/* Verification Form */}
            <form onSubmit={handleVerify} className="space-y-5">
              <div>
                <div className="flex justify-between items-center mb-1.5">
                  <label className="block text-sm font-semibold text-text-primary">
                    Asset SHA-256 Fingerprint
                  </label>
                  {query && (
                    <button
                      type="button"
                      onClick={handleCopyHash}
                      className="text-xs text-primary hover:underline flex items-center font-medium"
                    >
                      {copied ? (
                        <>
                          <Check className="w-3.5 h-3.5 mr-1 text-emerald-600" /> Copied
                        </>
                      ) : (
                        <>
                          <Copy className="w-3.5 h-3.5 mr-1" /> Copy Hash
                        </>
                      )}
                    </button>
                  )}
                </div>
                <div className="relative">
                  <input
                    type="text"
                    value={query}
                    onChange={(e) => {
                      const nextVal = e.target.value;
                      setQuery(nextVal);
                      setError('');
                      setValidationError('');
                      setResult(null);
                      if (!nextVal.trim() && selectedFile) {
                        setSelectedFile(null);
                        setHashingError('');
                        if (fileInputRef.current) fileInputRef.current.value = '';
                      }
                    }}
                    placeholder="e.g. e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
                    className="input-light font-mono text-sm pr-10"
                    disabled={loading || isHashing}
                  />
                  {query && (
                    <button
                      type="button"
                      onClick={() => handleClearFile()}
                      className="absolute right-3 top-1/2 -translate-y-1/2 text-text-muted hover:text-text-primary"
                      aria-label="Clear hash input"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  )}
                </div>
                {validationError && (
                  <p className="text-xs text-red-600 mt-1.5 flex items-center">
                    <AlertTriangle className="w-3.5 h-3.5 mr-1 shrink-0" />
                    {validationError}
                  </p>
                )}
              </div>

              <Button
                type="submit"
                disabled={loading || isHashing || !query}
                isLoading={loading}
                className="w-full"
                size="lg"
              >
                <Search className="w-4 h-4 mr-2" /> Verify Asset Integrity
              </Button>
            </form>
          </div>

          {/* Verification Error Result */}
          {error && (
            <div className="bg-white rounded-[18px] border border-red-200 p-6 flex items-start shadow-xs">
              <AlertTriangle className="w-6 h-6 text-red-500 mr-4 shrink-0 mt-0.5" />
              <div>
                <h4 className="text-red-700 font-bold text-base">Verification Not Found</h4>
                <p className="text-sm text-red-600 mt-1 leading-relaxed">{error}</p>
              </div>
            </div>
          )}

          {/* Verification Result */}
          {result && (
            <div className={`bg-white rounded-[18px] border shadow-sm p-8 ${result.verified ? 'border-border-light' : 'border-red-200'}`}>
              <div className="flex items-center justify-between border-b border-border-light pb-5 mb-5">
                <div className="flex items-center">
                  {result.verified ? (
                    <CheckCircle className="w-7 h-7 text-emerald-500 mr-3" />
                  ) : (
                    <AlertTriangle className="w-7 h-7 text-red-500 mr-3" />
                  )}
                  <div>
                    <h3 className="text-lg font-bold text-text-primary">
                      {result.verified ? 'Asset Record Verified' : 'Integrity Verification Failed'}
                    </h3>
                    <p className="text-sm text-text-secondary mt-0.5">
                      {result.verified
                        ? (result.fileName ? `Matched from file: ${result.fileName}` : 'Cryptographic proof verified on TrueVault')
                        : result.blockchainStatus === 'BLOCKCHAIN_UNAVAILABLE'
                        ? 'Blockchain verification service is currently unavailable.'
                        : result.blockchainStatus === 'TAMPER_DETECTED'
                        ? 'Stored file integrity check failed or ciphertext was altered.'
                        : 'Asset record is not confirmed or integrity check failed.'}
                    </p>
                  </div>
                </div>
                <StatusBadge
                  status={
                    result.verified
                      ? result.blockchainStatus === 'DEMO'
                        ? 'info'
                        : 'success'
                      : 'danger'
                  }
                  text={
                    result.verified
                      ? result.blockchainStatus === 'DEMO'
                        ? 'Demo Ledger'
                        : 'Verified Ledger'
                      : result.blockchainStatus === 'BLOCKCHAIN_UNAVAILABLE'
                      ? 'Blockchain Unavailable'
                      : result.blockchainStatus === 'TAMPER_DETECTED'
                      ? 'Tamper Detected'
                      : 'Verification Failed'
                  }
                />
              </div>
              <div className="space-y-5">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
                  <div>
                    <p className="text-xs font-bold text-text-muted uppercase tracking-wider mb-1">
                      Blockchain Record Status
                    </p>
                    <StatusBadge
                      status={
                        result.blockchainStatus === 'CONFIRMED'
                          ? 'success'
                          : result.blockchainStatus === 'DEMO'
                          ? 'info'
                          : result.blockchainStatus === 'PENDING'
                          ? 'warning'
                          : 'danger'
                      }
                      text={result.blockchainStatus}
                    />
                  </div>
                  <div>
                    <p className="text-xs font-bold text-text-muted uppercase tracking-wider mb-1">
                      Integrity Verification
                    </p>
                    <span
                      className={`inline-flex items-center px-2.5 py-1 rounded-md text-xs font-mono font-bold border ${
                        result.verified
                          ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                          : 'bg-red-50 text-red-700 border-red-200'
                      }`}
                    >
                      {result.verified
                        ? 'PASSED (UNMODIFIED)'
                        : result.blockchainStatus === 'BLOCKCHAIN_UNAVAILABLE'
                        ? 'FAILED (BLOCKCHAIN UNAVAILABLE)'
                        : result.blockchainStatus === 'PENDING' || result.blockchainStatus === 'FAILED'
                        ? 'FAILED (UNCONFIRMED RECORD)'
                        : 'FAILED (TAMPERED)'}
                    </span>
                  </div>
                </div>
                <div>
                  <p className="text-xs font-bold text-text-muted uppercase tracking-wider mb-1">
                    Verified SHA-256 Fingerprint
                  </p>
                  <p className="text-xs font-mono text-primary bg-[#F4F6F8] p-3 rounded-xl border border-border-light break-all select-all">
                    {result.fileHash}
                  </p>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
