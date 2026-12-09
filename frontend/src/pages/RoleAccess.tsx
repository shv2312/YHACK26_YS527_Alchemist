import { useState, useEffect, useCallback, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  UserCheck,
  UserX,
  ShieldAlert,
  ShieldCheck,
  AlertTriangle,
  Loader2,
  RefreshCw,
  FileText,
  Wallet,
  CheckCircle2,
  Fingerprint,
  ExternalLink,
  Link2
} from 'lucide-react';
import { Button } from '../components/ui/Button';
import { StatusBadge } from '../components/ui/StatusBadge';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { assetService, authService } from '../services/api';
import {
  SEPOLIA_CHAIN_ID,
  WrongNetworkError,
  isWalletAvailable,
  getConnectedAccount,
  getConnectedChainId,
  connectWallet,
  switchToSepoliaNetwork,
  signGrantPermit,
  signRevokePermit,
  signWalletBindingChallenge
} from '../services/permitSigning';

const ETH_ADDRESS_REGEX = /^0x[a-fA-F0-9]{40}$/;
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

export default function RoleAccess() {
  const { role, walletAddress: accountWallet, updateWalletAddress } = useAuth();
  const toast = useToast();
  const [searchParams, setSearchParams] = useSearchParams();
  const initialAssetId = searchParams.get('assetId') || '';

  const [assets, setAssets] = useState<any[]>([]);
  const [assetsLoading, setAssetsLoading] = useState(true);
  const [assetsError, setAssetsError] = useState<string | null>(null);
  const [selectedAssetId, setSelectedAssetId] = useState<string>(initialAssetId);
  const [blockchainMode, setBlockchainMode] = useState<'mock' | 'real'>('real');

  // Explicit user-confirmed wallet-binding states
  const [bindConfirmOpen, setBindConfirmOpen] = useState(false);
  const [bindLoading, setBindLoading] = useState(false);
  const [bindError, setBindError] = useState<string | null>(null);

  const [permissionsState, setPermissionsState] = useState<{
    assetId: string;
    items: string[];
    error: string | null;
    ownerWallet: string | null;
  }>({ assetId: '', items: [], error: null, ownerWallet: null });
  const [loadedPermsAssetId, setLoadedPermsAssetId] = useState<string>('');

  const [wallet, setWallet] = useState('');
  const [granting, setGranting] = useState(false);
  const [revokingWallet, setRevokingWallet] = useState<string | null>(null);
  const [showRevokeConfirm, setShowRevokeConfirm] = useState<string | null>(null);

  // Identity Registration states (ADMIN / VERIFIER only)
  const [identityWallet, setIdentityWallet] = useState('');
  const [identityRegistering, setIdentityRegistering] = useState(false);
  const [identityChecking, setIdentityChecking] = useState(false);
  const [identityResult, setIdentityResult] = useState<{
    walletAddress: string;
    verified?: boolean;
    status?: string;
    alreadyVerified?: boolean;
    txHash?: string | null;
    message?: string;
  } | null>(null);

  // EIP-712 Client Signing States
  const [connectedWallet, setConnectedWallet] = useState<string | null>(null);
  const [connectedChainId, setConnectedChainId] = useState<number | null>(null);
  const [isWalletConnecting, setIsWalletConnecting] = useState(false);
  const [isSwitchingNetwork, setIsSwitchingNetwork] = useState(false);
  const [signingStep, setSigningStep] = useState<string | null>(null);
  const [lastTxHash, setLastTxHash] = useState<string | null>(null);

  // Workflow session token for race condition & stale signature invalidation
  const workflowSessionRef = useRef<number>(0);

  const hasWalletProvider = isWalletAvailable();
  const isDemoMode = typeof window !== 'undefined' && Boolean(import.meta.env.DEV && localStorage.getItem('truevault_demo_mode') === 'true');
  const isPrivilegedIdentityRegistrar = role === 'ADMIN' || role === 'VERIFIER';

  // Listen for wallet account, chain, and disconnect events with automatic cleanup
  useEffect(() => {
    if (hasWalletProvider) {
      getConnectedAccount().then(acc => {
        if (acc) setConnectedWallet(acc);
      });
      getConnectedChainId()
        .then(id => setConnectedChainId(id))
        .catch(() => setConnectedChainId(null));

      const handleAccountsChanged = (accounts: string[]) => {
        workflowSessionRef.current++;
        setSigningStep(null);
        setGranting(false);
        setRevokingWallet(null);

        if (accounts.length > 0 && accounts[0]) {
          const nextAccount = accounts[0].toLowerCase();
          setConnectedWallet(nextAccount);
          getConnectedChainId()
            .then(id => setConnectedChainId(id))
            .catch(() => setConnectedChainId(null));
          toast.info(`Active wallet account switched to ${nextAccount.slice(0, 6)}...${nextAccount.slice(-4)}`);
        } else {
          setConnectedWallet(null);
          setConnectedChainId(null);
          toast.warning('Wallet account disconnected.');
        }
      };

      const handleChainChanged = (chainIdHex: string) => {
        workflowSessionRef.current++;
        setSigningStep(null);
        setGranting(false);
        setRevokingWallet(null);
        const parsed = parseInt(String(chainIdHex || ''), 16);
        setConnectedChainId(Number.isInteger(parsed) && parsed > 0 ? parsed : null);
        toast.warning('Wallet network changed. In-progress signing operations invalidated.');
      };

      const handleDisconnect = (_error: any) => {
        workflowSessionRef.current++;
        setSigningStep(null);
        setGranting(false);
        setRevokingWallet(null);
        setConnectedWallet(null);
        setConnectedChainId(null);
        toast.warning('Wallet provider disconnected.');
      };

      window.ethereum?.on?.('accountsChanged', handleAccountsChanged);
      window.ethereum?.on?.('chainChanged', handleChainChanged);
      window.ethereum?.on?.('disconnect', handleDisconnect);

      return () => {
        window.ethereum?.removeListener?.('accountsChanged', handleAccountsChanged);
        window.ethereum?.removeListener?.('chainChanged', handleChainChanged);
        window.ethereum?.removeListener?.('disconnect', handleDisconnect);
      };
    }
  }, [hasWalletProvider, toast]);

  const handleConnectWallet = async () => {
    setIsWalletConnecting(true);
    try {
      const account = await connectWallet();
      setConnectedWallet(account);
      const chainId = await getConnectedChainId().catch(() => null);
      setConnectedChainId(chainId);
      toast.success(
        `Connected wallet: ${account.slice(0, 6)}...${account.slice(-4)}`,
        'Wallet Connected'
      );
    } catch (err: any) {
      toast.error(err.message || 'Failed to connect wallet.', 'Connection Error');
    } finally {
      setIsWalletConnecting(false);
    }
  };

  const handleSwitchToSepolia = async () => {
    setIsSwitchingNetwork(true);
    try {
      const chainId = await switchToSepoliaNetwork();
      setConnectedChainId(chainId);
      toast.success('Wallet switched to Ethereum Sepolia (Chain ID 11155111).', 'Network Updated');
    } catch (err: any) {
      toast.error(err.message || 'Failed to switch wallet network to Sepolia.', 'Network Switch Failed');
    } finally {
      setIsSwitchingNetwork(false);
    }
  };

  // Load user assets and backend blockchain mode
  const loadAssets = useCallback(async () => {
    setAssetsLoading(true);
    setAssetsError(null);
    try {
      const [data, health] = await Promise.all([
        assetService.getAssets(),
        assetService.getHealth().catch(() => null)
      ]);
      const bcStatus = String(health?.blockchain || '').toUpperCase();
      setBlockchainMode(bcStatus === 'MOCK' ? 'mock' : 'real');

      const list = Array.isArray(data) ? data : [];
      setAssets(list);
      setSelectedAssetId(prev => {
        if (prev && list.some(a => a.id === prev)) {
          return prev;
        }
        const firstManageable = list.find(a => a.accessStatus === 'OWNER') || list[0];
        return firstManageable ? firstManageable.id : '';
      });
    } catch (err: any) {
      const msg = err?.response?.data?.error || err?.message || 'Failed to load vault assets.';
      setAssetsError(msg);
      console.error('Failed to load assets for role access:', err);
    } finally {
      setAssetsLoading(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    const initAssets = async () => {
      await Promise.resolve();
      if (active) {
        await loadAssets();
      }
    };
    void initAssets();
    return () => {
      active = false;
    };
  }, [loadAssets]);

  const handleConfirmBindWallet = async () => {
    if (!connectedWallet) return;
    if (blockchainMode === 'real' && connectedChainId !== null && connectedChainId !== SEPOLIA_CHAIN_ID) {
      setBindError(`Wrong network (chain ID ${connectedChainId}). Switch to Ethereum Sepolia (${SEPOLIA_CHAIN_ID}) first.`);
      return;
    }

    setBindLoading(true);
    setBindError(null);
    try {
      const challenge = await authService.requestWalletChallenge(connectedWallet);
      const signature = await signWalletBindingChallenge(challenge.message, challenge.walletAddress);
      const result = await authService.bindWallet({
        challengeId: challenge.challengeId,
        walletAddress: challenge.walletAddress,
        signature
      });
      updateWalletAddress(result.walletAddress);
      setBindConfirmOpen(false);
      toast.success(
        `Wallet ${result.walletAddress.slice(0, 6)}...${result.walletAddress.slice(-4)} bound to your account.`,
        'Wallet Bound Securely'
      );
      await loadAssets();
      if (selectedAssetId) {
        await refreshPermissions(selectedAssetId);
      }
    } catch (err: any) {
      const msg = err?.response?.data?.error || err?.message || 'Failed to bind MetaMask wallet.';
      setBindError(msg);
      toast.error(msg, err instanceof WrongNetworkError ? 'Wrong Network — Switch to Sepolia' : 'Wallet Binding Failed');
    } finally {
      setBindLoading(false);
    }
  };

  const selectedAsset = assets.find(a => a.id === selectedAssetId);
  const selectedStatus = selectedAsset?.blockchainStatus || selectedAsset?.status;
  const isAssetOwner = selectedAsset ? selectedAsset.accessStatus === 'OWNER' : false;
  const isAdminCaller = role === 'ADMIN';
  const canQueryPermissions = Boolean(selectedAsset && (isAssetOwner || isAdminCaller));
  const permissions =
    canQueryPermissions && permissionsState.assetId === selectedAssetId ? permissionsState.items : [];
  const permissionsError =
    canQueryPermissions && permissionsState.assetId === selectedAssetId ? permissionsState.error : null;
  const ownerWallet =
    (permissionsState.assetId === selectedAssetId ? permissionsState.ownerWallet : null) ||
    selectedAsset?.ownerWallet ||
    null;
  const isOwnerConnected =
    Boolean(connectedWallet && ownerWallet && connectedWallet.toLowerCase() === ownerWallet.toLowerCase());
  const permissionsLoading =
    Boolean(selectedAssetId && selectedAsset && canQueryPermissions && loadedPermsAssetId !== selectedAssetId);
  const isConfirmed =
    selectedStatus === 'CONFIRMED' || (blockchainMode === 'mock' && selectedStatus === 'DEMO');
  const isAdminNonOwnerRealMode = Boolean(
    selectedAsset && !isAssetOwner && isAdminCaller && blockchainMode !== 'mock'
  );
  const isSharedReadOnly = Boolean(selectedAsset && !isAssetOwner && !isAdminCaller);
  const canMutateDelegation = Boolean(
    selectedAssetId && isConfirmed && (isAssetOwner || (isAdminCaller && blockchainMode === 'mock'))
  );

  // Refresh permissions on demand
  const refreshPermissions = useCallback(async (assetId: string) => {
    if (!assetId) return;
    setLoadedPermsAssetId('');
    try {
      const data = await assetService.getPermissions(assetId);
      setPermissionsState({
        assetId,
        items: Array.isArray(data.permissions) ? data.permissions : [],
        error: null,
        ownerWallet: data.ownerWallet || null
      });
    } catch (err: any) {
      console.error('Failed to refresh permissions:', err);
      setPermissionsState({
        assetId,
        items: [],
        error: err?.response?.data?.error || err?.message || 'Unable to load permissions.',
        ownerWallet: null
      });
    } finally {
      setLoadedPermsAssetId(assetId);
    }
  }, []);

  const handleRefresh = () => {
    if (selectedAssetId && canQueryPermissions) {
      refreshPermissions(selectedAssetId);
    }
  };

  useEffect(() => {
    if (!selectedAssetId || !selectedAsset || !canQueryPermissions || typeof selectedAssetId !== 'string') {
      return;
    }

    let mounted = true;
    assetService.getPermissions(selectedAssetId)
      .then(data => {
        if (mounted) {
          setPermissionsState({
            assetId: selectedAssetId,
            items: Array.isArray(data.permissions) ? data.permissions : [],
            error: null,
            ownerWallet: data.ownerWallet || selectedAsset.ownerWallet || null
          });
        }
      })
      .catch(err => {
        if (mounted) {
          console.error('Failed to fetch permissions:', err);
          setPermissionsState({
            assetId: selectedAssetId,
            items: [],
            error: err?.response?.data?.error || err?.message || 'Unable to fetch asset permissions.',
            ownerWallet: selectedAsset.ownerWallet || null
          });
        }
      })
      .finally(() => {
        if (mounted) setLoadedPermsAssetId(selectedAssetId);
      });
    return () => { mounted = false; };
  }, [selectedAssetId, selectedAsset, canQueryPermissions]);

  const handleAssetChange = (newAssetId: string) => {
    setSelectedAssetId(newAssetId);
    setShowRevokeConfirm(null);
    setSearchParams(newAssetId ? { assetId: newAssetId } : {});
  };

  const handleCheckIdentityStatus = async () => {
    const trimmed = identityWallet.trim();
    if (!ETH_ADDRESS_REGEX.test(trimmed)) {
      toast.error('Please enter a valid 42-character Ethereum address (0x...)', 'Invalid Address');
      return;
    }
    if (trimmed.toLowerCase() === ZERO_ADDRESS) {
      toast.error('Zero address identity cannot be verified.', 'Invalid Address');
      return;
    }

    setIdentityChecking(true);
    try {
      const res = await assetService.getIdentityStatus(trimmed);
      setIdentityResult({
        walletAddress: res.walletAddress,
        verified: res.verified,
        status: res.verified ? 'VERIFIED' : 'NOT_VERIFIED',
        message: res.verified
          ? 'Wallet identity is verified on the registry.'
          : 'Wallet identity is not yet registered on the registry.'
      });
    } catch (err: any) {
      const msg = err?.response?.data?.error || err?.message || 'Failed to check identity status.';
      toast.error(msg, 'Identity Status Error');
    } finally {
      setIdentityChecking(false);
    }
  };

  const handleRegisterIdentity = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = identityWallet.trim();
    if (!ETH_ADDRESS_REGEX.test(trimmed)) {
      toast.error('Please enter a valid 42-character Ethereum address (0x...)', 'Invalid Address');
      return;
    }
    if (trimmed.toLowerCase() === ZERO_ADDRESS) {
      toast.error('Zero address identity cannot be registered.', 'Invalid Address');
      return;
    }

    setIdentityRegistering(true);
    try {
      const res = await assetService.registerIdentity(trimmed);
      setIdentityResult({
        walletAddress: res.walletAddress,
        verified: true,
        status: res.status,
        alreadyVerified: res.alreadyVerified,
        txHash: res.txHash,
        message: res.message
      });
      toast.success(res.message || 'Identity registered successfully.', 'Identity Registry');
    } catch (err: any) {
      const msg = err?.response?.data?.error || err?.message || 'Failed to register identity.';
      toast.error(msg, 'Identity Registration Failed');
    } finally {
      setIdentityRegistering(false);
    }
  };

  const handleGrant = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedAssetId) {
      toast.error('Please select an asset first.', 'Asset Required');
      return;
    }

    if (!canMutateDelegation) {
      toast.error(
        isAdminNonOwnerRealMode
          ? 'In real blockchain mode, only the asset owner can sign EIP-712 permission permits.'
          : 'You are not authorized to delegate permissions for this asset.',
        'Authorization Required'
      );
      return;
    }

    const trimmedWallet = wallet.trim();
    if (!ETH_ADDRESS_REGEX.test(trimmedWallet)) {
      toast.error('Please enter a valid 42-character Ethereum address (0x...)', 'Invalid Address');
      return;
    }

    if (trimmedWallet.toLowerCase() === '0x0000000000000000000000000000000000000000') {
      toast.error('Cannot delegate access to the zero address (0x0).', 'Invalid Grantee');
      return;
    }

    if (ownerWallet && ownerWallet.toLowerCase() === trimmedWallet.toLowerCase()) {
      toast.error('Cannot grant permissions to the asset owner.', 'Permission Error');
      return;
    }

    if (permissions.map(p => p.toLowerCase()).includes(trimmedWallet.toLowerCase())) {
      toast.error('This wallet address already holds active permissions for this asset.', 'Duplicate Permission');
      return;
    }

    const useDirectMockFlow = blockchainMode === 'mock';
    if (!useDirectMockFlow && !hasWalletProvider && !isDemoMode) {
      toast.error(
        'A Web3 browser wallet extension (such as MetaMask) is required to sign permission authorizations.',
        'Wallet Required'
      );
      return;
    }

    const currentSession = ++workflowSessionRef.current;
    setGranting(true);
    setLastTxHash(null);

    try {
      let res: any;
      if (useDirectMockFlow) {
        setSigningStep('Recording permission delegation in mock blockchain mode...');
        res = await assetService.grantPermission(selectedAssetId, trimmedWallet);
      } else {
        setSigningStep('Retrieving current permission nonce...');
        // 1. Fetch current on-chain nonce, domain separator and registered owner from backend
        const nonceInfo = await assetService.getPermissionNonce(selectedAssetId);
        if (workflowSessionRef.current !== currentSession) {
          throw new Error('Signing workflow was invalidated due to wallet or network state change.');
        }

        const effectiveOwner = nonceInfo.ownerWallet || ownerWallet;
        if (!effectiveOwner) {
          throw new Error('Unable to resolve registered asset owner wallet.');
        }

        // 2. Request client-side EIP-712 signature from connected wallet with domain verification
        setSigningStep('Awaiting EIP-712 wallet signature in MetaMask...');
        const permitPayload = await signGrantPermit({
          tokenId: nonceInfo.tokenId,
          expectedOwner: effectiveOwner,
          grantee: trimmedWallet,
          nonce: nonceInfo.nonce,
          expectedDomainSeparator: nonceInfo.domainSeparator,
          backendContractAddress: nonceInfo.contractAddress
        });

        if (workflowSessionRef.current !== currentSession) {
          throw new Error('Signing workflow was invalidated due to wallet or network state change.');
        }

        // 3. Relay signed permit to backend relayer for sponsored submission
        setSigningStep('Relaying permit via institutional sponsor...');
        res = await assetService.grantPermissionWithPermit(selectedAssetId, permitPayload);
      }

      if (workflowSessionRef.current !== currentSession) {
        throw new Error('Operation completed but active wallet session changed; refreshing authoritative state.');
      }

      const txHash = res.receipt?.transactionHash || res.receipt?.hash || res.txHash || res.transactionHash;
      if (txHash) {
        setLastTxHash(txHash);
      }

      toast.success(
        res.message || `Permission granted to ${trimmedWallet.slice(0, 8)}...`,
        'Permission Granted'
      );
      setWallet('');
      await refreshPermissions(selectedAssetId);
    } catch (err: any) {
      console.error('Grant permission failed:', err);
      const errorMsg =
        err.response?.data?.error ||
        err.message ||
        'Failed to grant permission on blockchain';
      toast.error(
        errorMsg,
        err instanceof WrongNetworkError ? 'Wrong Network — Switch to Sepolia' : 'Grant Authorization Failed'
      );
    } finally {
      if (workflowSessionRef.current === currentSession) {
        setGranting(false);
        setSigningStep(null);
      }
    }
  };

  const executeRevoke = async (targetWallet: string) => {
    if (!selectedAssetId || !targetWallet) return;

    if (!canMutateDelegation) {
      toast.error(
        isAdminNonOwnerRealMode
          ? 'In real blockchain mode, only the asset owner can sign EIP-712 revocation permits.'
          : 'You are not authorized to revoke permissions for this asset.',
        'Authorization Required'
      );
      return;
    }

    const useDirectMockFlow = blockchainMode === 'mock';
    if (!useDirectMockFlow && !hasWalletProvider && !isDemoMode) {
      toast.error(
        'A Web3 browser wallet extension is required to sign revocation permits.',
        'Wallet Required'
      );
      return;
    }

    const currentSession = ++workflowSessionRef.current;
    setRevokingWallet(targetWallet);
    setLastTxHash(null);

    try {
      let res: any;
      if (useDirectMockFlow) {
        setSigningStep('Revoking permission in mock blockchain mode...');
        res = await assetService.revokePermission(selectedAssetId, targetWallet);
      } else {
        setSigningStep('Retrieving current revocation nonce...');
        // 1. Fetch current on-chain nonce and registered owner from backend
        const nonceInfo = await assetService.getPermissionNonce(selectedAssetId);
        if (workflowSessionRef.current !== currentSession) {
          throw new Error('Revocation workflow was invalidated due to wallet or network state change.');
        }

        const effectiveOwner = nonceInfo.ownerWallet || ownerWallet;
        if (!effectiveOwner) {
          throw new Error('Unable to resolve registered asset owner wallet.');
        }

        // 2. Request client-side EIP-712 RevokePermit signature with domain verification
        setSigningStep('Awaiting RevokePermit signature in wallet...');
        const permitPayload = await signRevokePermit({
          tokenId: nonceInfo.tokenId,
          expectedOwner: effectiveOwner,
          grantee: targetWallet,
          nonce: nonceInfo.nonce,
          expectedDomainSeparator: nonceInfo.domainSeparator,
          backendContractAddress: nonceInfo.contractAddress
        });

        if (workflowSessionRef.current !== currentSession) {
          throw new Error('Revocation workflow was invalidated due to wallet or network state change.');
        }

        // 3. Relay signed permit to backend relayer
        setSigningStep('Relaying revocation via institutional sponsor...');
        res = await assetService.revokePermissionWithPermit(selectedAssetId, permitPayload);
      }

      if (workflowSessionRef.current !== currentSession) {
        throw new Error('Revocation completed but active wallet session changed; refreshing authoritative state.');
      }

      const txHash = res.receipt?.transactionHash || res.receipt?.hash || res.txHash || res.transactionHash;
      if (txHash) {
        setLastTxHash(txHash);
      }

      toast.success(
        res.message || `Revoked permission from ${targetWallet.slice(0, 8)}...`,
        'Permission Revoked'
      );
      setShowRevokeConfirm(null);
      await refreshPermissions(selectedAssetId);
    } catch (err: any) {
      console.error('Revoke permission failed:', err);
      const errorMsg =
        err.response?.data?.error ||
        err.message ||
        'Failed to revoke permission on blockchain';
      toast.error(
        errorMsg,
        err instanceof WrongNetworkError ? 'Wrong Network — Switch to Sepolia' : 'Revoke Failed'
      );
    } finally {
      if (workflowSessionRef.current === currentSession) {
        setRevokingWallet(null);
        setSigningStep(null);
      }
    }
  };

  return (
    <div className="space-y-8 max-w-6xl">
      <div className="bg-amber-50 border border-amber-200 p-5 rounded-2xl flex items-start">
        <ShieldAlert className="w-5 h-5 text-amber-600 mr-3 mt-0.5 shrink-0" />
        <div>
          <h3 className="text-sm font-bold text-amber-800">Decentralized Role-Based Access Control</h3>
          <p className="text-sm text-amber-700 mt-1 leading-relaxed">
            Asset permission delegation is verified by institutional cryptography and enforced on the blockchain via EIP-712 owner authorizations. In mock mode, confirmed and DEMO assets can be delegated via backend routes; in real mode, the asset owner retains sole EIP-712 signing authority while the relayer sponsors gas.
          </p>
        </div>
      </div>

      {/* Signing Progress Status */}
      {signingStep && (
        <div className="p-4 bg-blue-50 border border-blue-200 rounded-2xl flex items-center space-x-3 text-sm text-blue-800 animate-pulse">
          <Loader2 className="w-5 h-5 animate-spin text-blue-600 shrink-0" />
          <div>
            <div className="font-semibold">Authorization in Progress</div>
            <div className="text-xs text-blue-700">{signingStep}</div>
          </div>
        </div>
      )}

      {/* Transaction Success Banner */}
      {lastTxHash && (
        <div className="p-4 bg-green-50 border border-green-200 rounded-2xl flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs text-green-800">
          <div className="flex flex-wrap items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-green-600 shrink-0" />
            <span>Latest Transaction:</span>
            <code className="font-mono bg-white px-2 py-0.5 rounded border border-green-200 text-green-900">
              {lastTxHash.length > 20 ? `${lastTxHash.slice(0, 10)}...${lastTxHash.slice(-8)}` : lastTxHash}
            </code>
            {/^0x[a-fA-F0-9]{64}$/.test(lastTxHash) && (
              <a
                href={`https://sepolia.etherscan.io/tx/${lastTxHash}`}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center text-primary hover:underline font-semibold"
              >
                View on Etherscan <ExternalLink className="w-3 h-3 ml-1" />
              </a>
            )}
          </div>
          <span className="text-green-700 font-medium">
            {blockchainMode === 'mock' ? 'Recorded (Mock)' : 'Confirmed on Chain'}
          </span>
        </div>
      )}

      {/* Asset Selector & Wallet Authorization Card */}
      <div className="bg-white rounded-[18px] border border-border-light p-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-center space-x-3">
            <div className="w-10 h-10 rounded-xl bg-primary/8 flex items-center justify-center text-primary">
              <FileText className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-base font-bold text-text-primary">Target Asset Delegation</h2>
              <p className="text-xs text-text-secondary">Select an asset to view or grant external delegation permissions.</p>
            </div>
          </div>

          <div className="flex items-center space-x-3">
            {assetsLoading ? (
              <div className="flex items-center text-xs text-text-muted">
                <Loader2 className="w-4 h-4 animate-spin mr-1.5" /> Loading assets...
              </div>
            ) : assetsError ? (
              <div className="flex items-center gap-2 text-xs text-red-600 bg-red-50 border border-red-200 px-3 py-1.5 rounded-xl">
                <span>{assetsError}</span>
                <button type="button" onClick={loadAssets} className="font-semibold underline">
                  Retry
                </button>
              </div>
            ) : (
              <select
                aria-label="Select target asset for delegation"
                value={selectedAssetId}
                onChange={e => handleAssetChange(e.target.value)}
                className="input-light text-sm max-w-xs font-medium"
              >
                {assets.length === 0 ? (
                  <option value="">No assets found in vault</option>
                ) : (
                  assets.map(a => (
                    <option key={a.id} value={a.id}>
                      {a.name} ({a.blockchainStatus || a.status} - {a.accessStatus || 'ASSET'})
                    </option>
                  ))
                )}
              </select>
            )}

            {selectedAssetId && canQueryPermissions && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                aria-label="Refresh permissions"
                onClick={handleRefresh}
                disabled={permissionsLoading}
                title="Refresh on-chain permissions"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${permissionsLoading ? 'animate-spin' : ''}`} />
              </Button>
            )}
          </div>
        </div>

        {selectedAsset && !isConfirmed && (
          <div className="mt-4 p-3.5 bg-yellow-50 border border-yellow-200 rounded-xl text-xs text-yellow-800">
            <strong>Notice:</strong> This asset is currently in status <code>{selectedStatus}</code>. Permissions can only be delegated for eligible blockchain registry records.
          </div>
        )}

        {isSharedReadOnly && (
          <div className="mt-4 p-3.5 bg-blue-50 border border-blue-200 rounded-xl text-xs text-blue-800">
            <strong>Read-Only Shared Access:</strong> This asset is shared with your account. Only the asset owner or an administrator can inspect or manage delegated grantee lists.
          </div>
        )}

        {isAdminNonOwnerRealMode && (
          <div className="mt-4 p-3.5 bg-amber-50 border border-amber-200 rounded-xl text-xs text-amber-800">
            <strong>Owner Signature Required:</strong> Administrators can inspect permissions for this asset, but in real blockchain mode only the registered asset owner can sign EIP-712 grant or revoke permits.
          </div>
        )}

        {/* Wallet Authorization & Relayer Status */}
        <div className="mt-4 pt-4 border-t border-border-light flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <Wallet className="w-4 h-4 text-text-muted" />
            <span className="text-text-secondary font-medium">
              {selectedAssetId ? 'Asset Owner Wallet:' : 'Account Wallet:'}
            </span>
            <span className="font-mono text-text-primary bg-[#F7F8FA] px-2 py-0.5 rounded border border-border-light">
              {(ownerWallet || accountWallet)
                ? (ownerWallet || accountWallet)!.length > 16
                  ? `${(ownerWallet || accountWallet)!.slice(0, 8)}...${(ownerWallet || accountWallet)!.slice(-6)}`
                  : (ownerWallet || accountWallet)
                : permissionsLoading
                ? 'Loading...'
                : 'Not configured'}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {blockchainMode === 'mock' ? (
              <span className="inline-flex items-center text-amber-700 bg-amber-50 px-2.5 py-1 rounded-lg border border-amber-200 font-medium">
                Mock Blockchain Mode Active (Direct Backend Delegation)
              </span>
            ) : !hasWalletProvider ? (
              <span className="inline-flex items-center text-amber-700 bg-amber-50 px-2.5 py-1 rounded-lg border border-amber-200">
                <AlertTriangle className="w-3.5 h-3.5 mr-1" /> No Web3 Wallet Detected
              </span>
            ) : !connectedWallet ? (
              <Button
                variant="secondary"
                size="sm"
                onClick={handleConnectWallet}
                disabled={isWalletConnecting}
                className="text-xs py-1 px-3 h-8"
              >
                {isWalletConnecting ? (
                  <>
                    <Loader2 className="w-3 h-3 animate-spin mr-1" /> Connecting...
                  </>
                ) : (
                  <>
                    <Wallet className="w-3 h-3 mr-1" /> Connect Wallet
                  </>
                )}
              </Button>
            ) : (
              <>
                {isOwnerConnected ? (
                  <span className="inline-flex items-center text-green-700 bg-green-50 px-2.5 py-1 rounded-lg border border-green-200 font-medium">
                    <CheckCircle2 className="w-3.5 h-3.5 mr-1 text-green-600" />
                    Connected: {connectedWallet.slice(0, 6)}...{connectedWallet.slice(-4)} (Owner)
                  </span>
                ) : (
                  <span className="inline-flex items-center text-amber-700 bg-amber-50 px-2.5 py-1 rounded-lg border border-amber-200 font-medium">
                    <AlertTriangle className="w-3.5 h-3.5 mr-1 text-amber-600" />
                    Connected: {connectedWallet.slice(0, 6)}...{connectedWallet.slice(-4)} (Mismatch)
                  </span>
                )}
                {connectedChainId !== null && connectedChainId !== SEPOLIA_CHAIN_ID && (
                  <>
                    <span className="inline-flex items-center text-red-700 bg-red-50 px-2.5 py-1 rounded-lg border border-red-200 font-medium">
                      <AlertTriangle className="w-3.5 h-3.5 mr-1 text-red-600" />
                      Wrong Network (Chain {connectedChainId}, Sepolia {SEPOLIA_CHAIN_ID} required)
                    </span>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={handleSwitchToSepolia}
                      disabled={isSwitchingNetwork}
                      className="text-xs py-1 px-3 h-8"
                    >
                      {isSwitchingNetwork ? (
                        <>
                          <Loader2 className="w-3 h-3 animate-spin mr-1" /> Switching...
                        </>
                      ) : (
                        'Switch to Sepolia'
                      )}
                    </Button>
                  </>
                )}
                {(!accountWallet || accountWallet.toLowerCase() !== connectedWallet.toLowerCase()) && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => { setBindError(null); setBindConfirmOpen(v => !v); }}
                    disabled={bindLoading}
                    className="text-xs py-1 px-3 h-8"
                  >
                    <Link2 className="w-3 h-3 mr-1" /> Bind Wallet to Account
                  </Button>
                )}
              </>
            )}
          </div>
        </div>

        {/* Explicit User-Confirmed MetaMask Wallet Binding Flow */}
        {bindConfirmOpen && connectedWallet && (
          <div className="mt-4 p-4 rounded-xl bg-blue-50/70 border border-blue-200 text-xs space-y-3">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h4 className="font-bold text-text-primary flex items-center">
                  <Link2 className="w-3.5 h-3.5 mr-1.5 text-primary" /> Confirm MetaMask Wallet Binding
                </h4>
                <p className="text-text-secondary mt-1 leading-relaxed">
                  Bind your connected MetaMask wallet (<code className="font-mono">{connectedWallet}</code>) to your authenticated TrueVault account.
                  Signing proves cryptographic ownership on Sepolia (Chain ID {SEPOLIA_CHAIN_ID}) without exposing private keys or submitting an on-chain transaction.
                </p>
                {accountWallet && accountWallet.toLowerCase() !== connectedWallet.toLowerCase() && (
                  <p className="text-amber-800 mt-1">
                    Current account wallet: <code className="font-mono">{accountWallet}</code>. Rebinding is blocked automatically if confirmed/pending assets already belong to the previous wallet.
                  </p>
                )}
              </div>
            </div>
            {bindError && (
              <div role="alert" className="p-2.5 rounded-lg bg-red-50 border border-red-200 text-red-700">
                {bindError}
              </div>
            )}
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                onClick={handleConfirmBindWallet}
                disabled={bindLoading || (blockchainMode === 'real' && connectedChainId !== null && connectedChainId !== SEPOLIA_CHAIN_ID)}
              >
                {bindLoading ? (
                  <>
                    <Loader2 className="w-3 h-3 animate-spin mr-1.5" /> Awaiting MetaMask Signature...
                  </>
                ) : (
                  'Confirm & Sign in MetaMask'
                )}
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => { setBindConfirmOpen(false); setBindError(null); }}
                disabled={bindLoading}
              >
                Cancel
              </Button>
            </div>
          </div>
        )}
      </div>

      {/* Privileged Identity Verification Registry (ADMIN / VERIFIER only) */}
      {isPrivilegedIdentityRegistrar && (
        <div className="bg-white rounded-[18px] border border-border-light p-6">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-4 border-b border-border-light">
            <div className="flex items-center space-x-3">
              <div className="w-10 h-10 rounded-xl bg-primary/8 flex items-center justify-center text-primary">
                <Fingerprint className="w-5 h-5" />
              </div>
              <div>
                <h2 className="text-base font-bold text-text-primary">On-Chain Identity Verification</h2>
                <p className="text-xs text-text-secondary">
                  Authorized {role} workflow to verify or register wallet addresses on the identity registry.
                </p>
              </div>
            </div>
            <StatusBadge status="success" text={`${role} AUTHORIZED`} />
          </div>

          <form className="mt-5 flex flex-col md:flex-row gap-3 items-stretch md:items-end" onSubmit={handleRegisterIdentity}>
            <div className="flex-1">
              <label htmlFor="identity-wallet" className="block text-sm font-medium text-text-primary mb-1.5">
                Wallet Address to Verify / Register
              </label>
              <input
                id="identity-wallet"
                type="text"
                value={identityWallet}
                onChange={e => setIdentityWallet(e.target.value)}
                placeholder="0x..."
                className="input-light font-mono text-sm w-full"
                required
                disabled={identityRegistering || identityChecking}
              />
            </div>
            <div className="flex gap-2">
              <Button
                type="button"
                variant="secondary"
                onClick={handleCheckIdentityStatus}
                disabled={identityChecking || identityRegistering || !identityWallet.trim()}
              >
                {identityChecking ? (
                  <>
                    <Loader2 className="w-4 h-4 mr-1.5 animate-spin" /> Checking...
                  </>
                ) : (
                  'Check Status'
                )}
              </Button>
              <Button
                type="submit"
                disabled={identityRegistering || identityChecking || !identityWallet.trim()}
              >
                {identityRegistering ? (
                  <>
                    <Loader2 className="w-4 h-4 mr-1.5 animate-spin" /> Registering...
                  </>
                ) : (
                  <>
                    <ShieldCheck className="w-4 h-4 mr-1.5" /> Register Identity
                  </>
                )}
              </Button>
            </div>
          </form>

          {identityResult && (
            <div className="mt-4 p-3.5 rounded-xl bg-[#F7F8FA] border border-border-light flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
              <div>
                <span className="font-semibold text-text-primary">{identityResult.message}</span>
                <div className="font-mono text-text-secondary mt-0.5">{identityResult.walletAddress}</div>
                {identityResult.txHash && (
                  <div className="font-mono text-text-muted mt-0.5 flex flex-wrap items-center gap-2">
                    <span>Tx: {identityResult.txHash}</span>
                    {/^0x[a-fA-F0-9]{64}$/.test(identityResult.txHash) && (
                      <a
                        href={`https://sepolia.etherscan.io/tx/${identityResult.txHash}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center text-primary hover:underline font-sans font-semibold"
                      >
                        Etherscan <ExternalLink className="w-3 h-3 ml-1" />
                      </a>
                    )}
                  </div>
                )}
              </div>
              <StatusBadge
                status={identityResult.verified ? 'success' : 'warning'}
                text={identityResult.status || (identityResult.verified ? 'VERIFIED' : 'NOT VERIFIED')}
              />
            </div>
          )}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
        {/* Grant Form */}
        <div className="lg:col-span-1">
          <div className="bg-white rounded-[18px] border border-border-light p-6">
            <h3 className="text-lg font-bold text-text-primary mb-5 border-b border-border-light pb-4">Grant Access</h3>
            <form className="space-y-5" onSubmit={handleGrant}>
              <div>
                <label htmlFor="grant-wallet" className="block text-sm font-medium text-text-primary mb-1.5">
                  Target Wallet Address
                </label>
                <input
                  id="grant-wallet"
                  type="text"
                  value={wallet}
                  onChange={e => setWallet(e.target.value)}
                  placeholder="0x..."
                  className="input-light font-mono text-sm"
                  required
                  disabled={granting || !canMutateDelegation}
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-text-primary mb-1.5">
                  Delegated Access Scope
                </label>
                <div className="p-3.5 bg-[#F7F8FA] rounded-xl border border-border-light">
                  <div className="flex items-center space-x-2 text-sm font-semibold text-primary">
                    <ShieldCheck className="w-4 h-4 text-primary shrink-0" />
                    <span>AUTHORIZED ASSET ACCESS</span>
                  </div>
                  <p className="text-xs text-text-secondary mt-1.5 leading-relaxed">
                    Grants cryptographically verified, on-chain reading and asset verification permissions. Delegation is authorized directly by the asset owner via an EIP-712 signed permit.
                  </p>
                </div>
              </div>

              <Button
                type="submit"
                disabled={granting || !canMutateDelegation}
                className="w-full"
                size="lg"
              >
                {granting ? (
                  <>
                    <Loader2 className="w-4 h-4 mr-2 animate-spin" /> {signingStep || 'Recording on Chain...'}
                  </>
                ) : (
                  <>
                    <UserCheck className="w-4 h-4 mr-2" /> {blockchainMode === 'mock' ? 'Delegate Permission' : 'Sign & Delegate Permission'}
                  </>
                )}
              </Button>
            </form>
          </div>
        </div>

        {/* Permissions Table */}
        <div className="lg:col-span-2">
          <div className="bg-white rounded-[18px] border border-border-light overflow-hidden h-full flex flex-col">
            <div className="px-6 py-5 border-b border-border-light flex items-center justify-between">
              <h3 className="text-lg font-bold text-text-primary">Active Delegated Permissions</h3>
              <span className="text-xs text-text-muted">
                {permissions.length} active grantee{permissions.length === 1 ? '' : 's'}
              </span>
            </div>

            <div className="overflow-x-auto flex-1">
              <table className="min-w-full">
                <thead className="bg-[#F7F8FA] border-b border-border-light">
                  <tr>
                    <th className="px-6 py-3.5 text-left text-xs font-bold text-text-muted uppercase tracking-wider">Grantee Wallet</th>
                    <th className="px-6 py-3.5 text-left text-xs font-bold text-text-muted uppercase tracking-wider">Access Scope</th>
                    <th className="px-6 py-3.5 text-left text-xs font-bold text-text-muted uppercase tracking-wider">Registry Status</th>
                    <th className="px-6 py-3.5 text-right text-xs font-bold text-text-muted uppercase tracking-wider">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border-light">
                  {permissionsLoading ? (
                    <tr>
                      <td colSpan={4} className="px-6 py-14 text-center text-text-muted">
                        <Loader2 className="w-6 h-6 animate-spin mx-auto mb-2 text-primary" />
                        Fetching on-chain permissions...
                      </td>
                    </tr>
                  ) : permissionsError ? (
                    <tr>
                      <td colSpan={4} className="px-6 py-14 text-center text-red-600 text-sm">
                        <AlertTriangle className="w-7 h-7 mx-auto mb-2 text-red-500" />
                        {permissionsError}
                      </td>
                    </tr>
                  ) : isSharedReadOnly ? (
                    <tr>
                      <td colSpan={4} className="px-6 py-14 text-center text-text-muted text-sm">
                        <ShieldAlert className="w-8 h-8 mx-auto mb-2 opacity-40" />
                        Delegation roster is restricted to the asset owner or administrators.
                      </td>
                    </tr>
                  ) : permissions.length > 0 ? (
                    permissions.map((granteeWallet) => (
                      <tr key={granteeWallet} className="hover:bg-[#F7F8FA] transition-colors">
                        <td className="px-6 py-4 whitespace-nowrap text-sm font-mono text-text-secondary">
                          {granteeWallet}
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap">
                          <div className="text-sm font-bold text-primary mb-0.5">AUTHORIZED</div>
                          <div className="text-xs text-text-muted">Granted by Asset Owner</div>
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap">
                          <StatusBadge status="success" text={blockchainMode === 'mock' ? 'ACTIVE (MOCK)' : 'CONFIRMED'} />
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap text-right relative">
                          {!canMutateDelegation ? (
                            <span className="text-xs text-text-muted">Read-only</span>
                          ) : showRevokeConfirm === granteeWallet ? (
                            <div className="inline-flex items-center bg-white p-2 rounded-xl border border-red-200 shadow-lg">
                              <span className="text-xs text-red-600 mr-2 flex items-center">
                                <AlertTriangle className="w-3 h-3 mr-1" /> Revoke?
                              </span>
                              <button
                                onClick={() => executeRevoke(granteeWallet)}
                                disabled={revokingWallet === granteeWallet}
                                className="px-3 py-1 bg-red-500 text-white rounded-lg text-xs font-bold mr-1.5 hover:bg-red-600 disabled:opacity-50"
                              >
                                {revokingWallet === granteeWallet
                                  ? signingStep
                                    ? 'Processing...'
                                    : 'Revoking...'
                                  : blockchainMode === 'mock'
                                  ? 'Confirm Revoke'
                                  : 'Sign Revoke'}
                              </button>
                              <button
                                onClick={() => setShowRevokeConfirm(null)}
                                className="px-3 py-1 bg-gray-100 text-text-primary rounded-lg text-xs hover:bg-gray-200"
                              >
                                Cancel
                              </button>
                            </div>
                          ) : (
                            <button
                              onClick={() => setShowRevokeConfirm(granteeWallet)}
                              disabled={revokingWallet !== null}
                              className="text-red-500 hover:text-red-700 flex items-center justify-end w-full font-medium text-sm px-3 py-1.5 rounded-lg transition-colors hover:bg-red-50"
                            >
                              <UserX className="w-4 h-4 mr-1.5" /> Revoke
                            </button>
                          )}
                        </td>
                      </tr>
                    ))
                  ) : (
                    <tr>
                      <td colSpan={4} className="px-6 py-14 text-center text-text-muted">
                        <UserX className="w-8 h-8 mx-auto mb-2 opacity-30" />
                        No external permissions delegated for this asset.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
