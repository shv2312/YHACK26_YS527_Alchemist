const assert = require('assert');
const fs = require('fs');
const Module = require('module');
const path = require('path');

const frontendRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(frontendRoot, '..');
const ts = require(path.join(frontendRoot, 'node_modules', 'typescript'));

function loadTsServiceModule(relativePath, metaEnv = { DEV: false, VITE_CONTRACT_ADDRESS: '' }) {
  const absPath = path.join(frontendRoot, relativePath);
  const rawSource = fs.readFileSync(absPath, 'utf8');
  const replaced = rawSource.replace(/\bimport\.meta\.env\b/g, 'globalThis.__TEST_META_ENV__');
  globalThis.__TEST_META_ENV__ = metaEnv;

  const transpiled = ts.transpileModule(replaced, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true
    },
    fileName: absPath
  });

  const mod = new Module(absPath);
  mod.filename = absPath;
  mod.paths = Module._nodeModulePaths(path.dirname(absPath));
  mod._compile(transpiled.outputText, absPath);
  return mod.exports;
}

async function runTests() {
  console.log('====================================================');
  console.log('TRUEVAULT PHASE 2B REGRESSION & UI VERIFICATION TESTS');
  console.log('====================================================');

  const OWNER = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const OTHER = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const ZERO = '0x0000000000000000000000000000000000000000';
  const VALID_SIG = '0x' + 'ab'.repeat(65);
  const SAMPLE_MSG = 'TrueVault Wallet Binding Confirmation\nAction: BIND_WALLET\nChain ID: 11155111';

  const permit = loadTsServiceModule('src/services/permitSigning.ts', {
    DEV: false,
    VITE_CONTRACT_ADDRESS: '0x47F583021Ed9146b0cE6D71E842ab5B4E77A5ad5'
  });

  // 1. Wallet binding signing rejects empty message and zero address
  global.window = {
    ethereum: {
      request: async () => {
        throw new Error('Should not reach provider before validation');
      }
    }
  };
  await assert.rejects(
    permit.signWalletBindingChallenge('   ', OWNER),
    /challenge message is required/i
  );
  await assert.rejects(
    permit.signWalletBindingChallenge(SAMPLE_MSG, ZERO),
    /zero address/i
  );
  console.log('✓ 1. Wallet-binding challenge validation & zero-address rejection verified (PASSED)');

  // 2. Enforces Sepolia chain ID 11155111 before calling personal_sign (never silently switches)
  const calls = [];
  global.window = {
    ethereum: {
      request: async ({ method }) => {
        calls.push(method);
        if (method === 'eth_accounts') return [OWNER];
        if (method === 'eth_chainId') return '0x1'; // Mainnet
        return VALID_SIG;
      }
    }
  };
  await assert.rejects(
    permit.signWalletBindingChallenge(SAMPLE_MSG, OWNER),
    (err) => err instanceof permit.WrongNetworkError && err.actualChainId === 1
  );
  assert(!calls.includes('personal_sign'), 'Must not invoke personal_sign on wrong chain');
  assert(!calls.includes('wallet_switchEthereumChain'), 'Must never auto-switch chains silently');
  console.log('✓ 2. Sepolia chain enforcement without silent switching verified (PASSED)');

  // 3. Rejects signer mismatch and malformed ECDSA signature
  global.window = {
    ethereum: {
      request: async ({ method }) => {
        if (method === 'eth_accounts') return [OTHER];
        if (method === 'eth_chainId') return '0xaa36a7';
        return VALID_SIG;
      }
    }
  };
  await assert.rejects(
    permit.signWalletBindingChallenge(SAMPLE_MSG, OWNER),
    /does not match|mismatch|connect your bound wallet/i
  );

  global.window = {
    ethereum: {
      request: async ({ method }) => {
        if (method === 'eth_accounts') return [OWNER];
        if (method === 'eth_chainId') return '0xaa36a7';
        if (method === 'personal_sign') return '0x1234';
        return null;
      }
    }
  };
  await assert.rejects(
    permit.signWalletBindingChallenge(SAMPLE_MSG, OWNER),
    /Invalid ECDSA signature/i
  );
  console.log('✓ 3. Connected-account mismatch & malformed signature guards verified (PASSED)');

  // 4. Error 4001 normalization & happy-path personal_sign call
  global.window = {
    ethereum: {
      request: async ({ method }) => {
        if (method === 'eth_accounts') return [OWNER];
        if (method === 'eth_chainId') return '0xaa36a7';
        if (method === 'personal_sign') {
          const e = new Error('User rejected request');
          e.code = 4001;
          throw e;
        }
        return null;
      }
    }
  };
  await assert.rejects(
    permit.signWalletBindingChallenge(SAMPLE_MSG, OWNER),
    /cancelled by user/i
  );

  let signedParams = null;
  global.window = {
    ethereum: {
      request: async ({ method, params }) => {
        if (method === 'eth_accounts') return [OWNER];
        if (method === 'eth_chainId') return '0xaa36a7';
        if (method === 'personal_sign') {
          signedParams = params;
          return VALID_SIG;
        }
        return null;
      }
    }
  };
  const sig = await permit.signWalletBindingChallenge(SAMPLE_MSG, OWNER);
  assert.strictEqual(sig, VALID_SIG);
  assert.deepStrictEqual(signedParams, [SAMPLE_MSG, OWNER]);
  delete global.window;
  console.log('✓ 4. Wallet-binding personal_sign happy path & user cancel normalization verified (PASSED)');

  // 5. Phase 2B UI structure & route checks
  const readFrontend = (rel) => fs.readFileSync(path.join(frontendRoot, rel), 'utf8');

  const roleAccessSrc = readFrontend('src/pages/RoleAccess.tsx');
  assert(roleAccessSrc.includes('bindConfirmOpen') && roleAccessSrc.includes('Confirm MetaMask Wallet Binding'), 'RoleAccess must hold explicit confirmation dialog state');
  assert(roleAccessSrc.includes('Confirm & Sign in MetaMask'), 'RoleAccess must require explicit user confirmation button');
  assert(roleAccessSrc.includes('signWalletBindingChallenge'), 'RoleAccess must call signWalletBindingChallenge');
  assert(roleAccessSrc.includes('https://sepolia.etherscan.io/tx/'), 'RoleAccess must include Sepolia Etherscan links');
  assert(roleAccessSrc.includes('assetsError'), 'RoleAccess must expose retryable asset load errors');

  const appSrc = readFrontend('src/App.tsx');
  assert(
    /path="\/upload"[\s\S]*<RequireRole\s+roles=\{\['ADMIN',\s*'OWNER'\]\}>\s*<UploadAsset\s*\/>/.test(appSrc),
    'App.tsx must guard /upload with RequireRole ADMIN/OWNER'
  );
  assert(appSrc.includes('path="*"') && appSrc.includes('<NotFound />'), 'App.tsx must render NotFound on unknown routes');
  assert(fs.existsSync(path.join(frontendRoot, 'src/pages/NotFound.tsx')), 'NotFound.tsx page must exist');

  const uploadSrc = readFrontend('src/pages/UploadAsset.tsx');
  assert(uploadSrc.includes('onDragOver') && uploadSrc.includes('onDrop'), 'UploadAsset must handle drag-and-drop');
  assert(uploadSrc.includes('uploadPercent'), 'UploadAsset must track real upload byte progress');

  const detailsSrc = readFrontend('src/pages/AssetDetails.tsx');
  assert(detailsSrc.includes('downloadError') && detailsSrc.includes('Retry Download'), 'AssetDetails must expose download retry');
  assert(detailsSrc.includes('verifyError') && detailsSrc.includes('Retry Verification'), 'AssetDetails must expose verify retry');
  assert(detailsSrc.includes('https://sepolia.etherscan.io/tx/'), 'AssetDetails must link mintTxHash to Sepolia Etherscan');

  const auditSrc = readFrontend('src/pages/AuditTrail.tsx');
  assert(auditSrc.includes('AUDIT_PAGE_SIZE') && auditSrc.includes('offset'), 'AuditTrail must implement server pagination');

  const dashSrc = readFrontend('src/pages/Dashboard.tsx');
  assert(dashSrc.includes('Retry') && dashSrc.includes('error'), 'Dashboard must expose retryable fetch error state');

  const htmlSrc = readFrontend('index.html');
  assert(!htmlSrc.includes('<title>frontend</title>') && htmlSrc.includes('TrueVault'), 'index.html must have updated TrueVault title');

  const readmeSrc = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
  assert(readmeSrc.includes('TrueVault') && readmeSrc.includes('Sepolia') && readmeSrc.includes('wallet/bind'), 'README.md must reflect current Phase 2B architecture');

  console.log('✓ 5. Phase 2B UI completion, routing guards, pagination & documentation checks verified (PASSED)');
  console.log('ALL PHASE 2B REGRESSION TESTS PASSED!');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
