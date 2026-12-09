# TrueVault

**Decentralized Identity, Asset Ownership & Zero-Trust Access Control Platform**

TrueVault protects sensitive digital assets using AES-256-GCM authenticated encryption, private cloud/local blob storage, PostgreSQL metadata and audit logging, and Ethereum Sepolia ERC-721 + EIP-712 gas-sponsored access delegation.

---

## Architecture & Tech Stack

- **Backend (`backend/`)**: Node.js, TypeScript, Express, Prisma ORM (`PostgreSQL` + `Supabase` Transaction/Session Pooler), `bcrypt` (`6.x`), JWT session auth + revoked-token rehydration, AES-256-GCM encryption (`crypto.ts`), Supabase Storage / local encrypted vault (`storage.ts`), `ethers` v6 relayer & bounded Sepolia RPC startup gate (`RealBlockchainAdapter.ts`, `server.ts`, `timeout.ts`).
- **Frontend (`frontend/`)**: React 19, Vite 8, TypeScript, Tailwind CSS v4, Axios, `react-router-dom` v7, client-side Web Crypto SHA-256 verification (`PublicVerify.tsx`), MetaMask EIP-712 permit & wallet-binding signing (`permitSigning.ts`).
- **Smart Contract (`blockchain/`)**: Solidity `0.8.24` (`TrueVaultAsset.sol` — ERC-721 + OpenZeppelin `AccessControl` + EIP-712 `GrantPermit` / `RevokePermit`), Hardhat.

---

## Key Features & API Endpoints

- **Authentication & Wallet Binding**:
  - `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me`
  - `POST /api/auth/wallet/challenge` & `POST /api/auth/wallet/bind` (single-use cryptographic challenge bound to user, wallet, domain, and Sepolia chain ID `11155111`)
- **Asset Encryption, Storage & Verification**:
  - `POST /api/assets/upload` (AES-256-GCM encryption + private Supabase/local storage + `OFFICIAL_ROLE` Sepolia mint)
  - `GET /api/assets`, `GET /api/assets/:id`, `GET /api/assets/:id/download` (verified owner/grantee decryption & SHA-256 integrity check), `POST /api/assets/:id/retry-mint`
  - `GET /api/assets/verify/:hash` (public zero-upload SHA-256 integrity verification)
- **Identity & EIP-712 Access Delegation**:
  - `POST /api/identities/register` (`VERIFIER_ROLE` / `ADMIN`), `GET /api/identities/:walletAddress`
  - `GET /api/assets/:id/permissions`, `GET /api/assets/:id/permissions/nonce`, `POST /api/assets/:id/permissions/grant-permit`, `POST /api/assets/:id/permissions/revoke-permit`
- **Health & Audit Trail**:
  - `GET /api/health` (fail-closed `503` readiness gate during startup initialization, `200` when DB + blockchain checks pass)
  - `GET /api/audit` (`limit` & `offset` pagination, scoped to caller permissions)

---

## Local Setup & Commands

### Backend (`backend/`)

1. Copy `backend/.env.example` to `backend/.env` and configure PostgreSQL (`DATABASE_URL`, `DIRECT_URL`), `JWT_SECRET`, `FILE_ENCRYPTION_KEY`, `STORAGE_PROVIDER`, and `BLOCKCHAIN_MODE`.
2. Install & generate Prisma Client:
   ```bash
   cd backend
   npm install
   npx prisma generate
   ```
3. Build & run:
   ```bash
   npm run build
   npm start
   ```

### Frontend (`frontend/`)

1. Copy `frontend/.env.example` to `frontend/.env.local` and configure `VITE_API_BASE_URL` and `VITE_CONTRACT_ADDRESS`.
2. Install, lint, & build:
   ```bash
   cd frontend
   npm install
   npm run lint
   npm run build
   ```

### Blockchain (`blockchain/`)

```bash
cd blockchain
npm install
npx hardhat test
```
