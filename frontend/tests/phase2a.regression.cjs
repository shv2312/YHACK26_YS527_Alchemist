const assert = require('assert');
const fs = require('fs');
const Module = require('module');
const path = require('path');

const frontendRoot = path.resolve(__dirname, '..');
const ts = require(path.join(frontendRoot, 'node_modules', 'typescript'));

function loadTsServiceModule(relativePath, metaEnv = { DEV: false, VITE_CONTRACT_ADDRESS: '' }) {
  const absPath = path.join(frontendRoot, relativePath);
  const rawSource = fs.readFileSync(absPath, 'utf8');
  // Substitute Vite's import.meta.env with a deterministic test object before CJS transpilation.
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
  console.log('TRUEVAULT PHASE 2A SECURITY & REGRESSION TESTS');
  console.log('====================================================');

  const VALID_CONTRACT = '0x47F583021Ed9146b0cE6D71E842ab5B4E77A5ad5';
  const ALT_CONTRACT = '0x1111111111111111111111111111111111111111';
  const OWNER = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const GRANTEE = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const ZERO = '0x0000000000000000000000000000000000000000';
  const SEPARATOR = '0x' + 'cc'.repeat(32);

  // 1. Contract validation: rejects invalid, zero, missing (prod), and mismatches with VITE_CONTRACT_ADDRESS
  const permitProd = loadTsServiceModule('src/services/permitSigning.ts', {
    DEV: false,
    VITE_CONTRACT_ADDRESS: VALID_CONTRACT
  });

  assert.strictEqual(
    permitProd.resolveAndValidateVerifyingContract({
      backendContractAddress: VALID_CONTRACT,
      configuredContractAddress: VALID_CONTRACT,
      isDev: false
    }),
    VALID_CONTRACT
  );

  assert.throws(
    () =>
      permitProd.resolveAndValidateVerifyingContract({
        backendContractAddress: ZERO,
        configuredContractAddress: VALID_CONTRACT,
        isDev: false
      }),
    /zero address/i
  );

  assert.throws(
    () =>
      permitProd.resolveAndValidateVerifyingContract({
        backendContractAddress: VALID_CONTRACT,
        configuredContractAddress: ZERO,
        isDev: false
      }),
    /zero address/i
  );

  assert.throws(
    () =>
      permitProd.resolveAndValidateVerifyingContract({
        backendContractAddress: ALT_CONTRACT,
        configuredContractAddress: VALID_CONTRACT,
        isDev: false
      }),
    /mismatch/i
  );

  assert.throws(
    () =>
      permitProd.resolveAndValidateVerifyingContract({
        backendContractAddress: 'not-an-address',
        configuredContractAddress: VALID_CONTRACT,
        isDev: false
      }),
    /missing or invalid/i
  );

  assert.throws(
    () =>
      permitProd.resolveAndValidateVerifyingContract({
        backendContractAddress: '',
        configuredContractAddress: '',
        isDev: false
      }),
    /VITE_CONTRACT_ADDRESS/i
  );
  console.log('✓ 1. Contract address cross-validation & zero/invalid rejection verified (PASSED)');

  // 2. Sepolia chainId (11155111) enforcement & zero silent network switching or silent signing
  const originalWindow = globalThis.window;
  const originalLocalStorage = globalThis.localStorage;
  try {
    globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };

    const mainnetCalls = [];
    globalThis.window = {
      ethereum: {
        request: async ({ method }) => {
          mainnetCalls.push(method);
          if (method === 'eth_accounts') return [OWNER];
          if (method === 'eth_chainId') return '0x1'; // Ethereum Mainnet (wrong network)
          throw new Error(`Unexpected RPC method on wrong chain: ${method}`);
        }
      }
    };

    await assert.rejects(
      () =>
        permitProd.signGrantPermit({
          tokenId: '123456',
          expectedOwner: OWNER,
          grantee: GRANTEE,
          nonce: '0',
          expectedDomainSeparator: SEPARATOR,
          backendContractAddress: VALID_CONTRACT
        }),
      (err) => err && err.name === 'WrongNetworkError' && err.actualChainId === 1 && err.expectedChainId === 11155111
    );
    assert(!mainnetCalls.includes('wallet_switchEthereumChain'), 'Must NEVER silently auto-switch network during signing');
    assert(!mainnetCalls.includes('eth_signTypedData_v4'), 'Must NEVER invoke signature prompt on wrong chain');
    assert(!mainnetCalls.includes('eth_call'), 'Must NEVER invoke eth_call DOMAIN_SEPARATOR on wrong chain');

    // Explicit user-initiated Sepolia switch works only when called explicitly
    let switchRequested = false;
    let activeChainHex = '0x1';
    globalThis.window = {
      ethereum: {
        request: async ({ method, params }) => {
          if (method === 'wallet_switchEthereumChain') {
            switchRequested = true;
            assert.strictEqual(params[0].chainId, '0xaa36a7');
            activeChainHex = '0xaa36a7';
            return null;
          }
          if (method === 'eth_chainId') return activeChainHex;
          throw new Error(`Unexpected RPC: ${method}`);
        }
      }
    };
    const switchedChain = await permitProd.switchToSepoliaNetwork();
    assert.strictEqual(switchRequested, true);
    assert.strictEqual(switchedChain, 11155111);

    // 4902 unknown chain triggers wallet_addEthereumChain fallback cleanly
    let addCalled = false;
    activeChainHex = '0x1';
    globalThis.window = {
      ethereum: {
        request: async ({ method }) => {
          if (method === 'wallet_switchEthereumChain') {
            const err = new Error('Unrecognized chain ID');
            err.code = 4902;
            throw err;
          }
          if (method === 'wallet_addEthereumChain') {
            addCalled = true;
            activeChainHex = '0xaa36a7';
            return null;
          }
          if (method === 'eth_chainId') return activeChainHex;
          throw new Error(`Unexpected RPC: ${method}`);
        }
      }
    };
    const addedChain = await permitProd.switchToSepoliaNetwork();
    assert.strictEqual(addCalled, true);
    assert.strictEqual(addedChain, 11155111);

    // Successful Sepolia signing validates domain, chainId 11155111, and signature format
    let signedDomain = null;
    globalThis.window = {
      ethereum: {
        request: async ({ method, params }) => {
          if (method === 'eth_accounts') return [OWNER];
          if (method === 'eth_chainId') return '0xaa36a7';
          if (method === 'eth_call') return SEPARATOR;
          if (method === 'eth_signTypedData_v4') {
            const parsed = JSON.parse(params[1]);
            signedDomain = parsed.domain;
            return '0x' + 'ab'.repeat(65);
          }
          throw new Error(`Unexpected RPC: ${method}`);
        }
      }
    };
    const signedPayload = await permitProd.signRevokePermit({
      tokenId: '999',
      expectedOwner: OWNER,
      grantee: GRANTEE,
      nonce: '2',
      expectedDomainSeparator: SEPARATOR,
      backendContractAddress: VALID_CONTRACT
    });
    assert.strictEqual(signedDomain.chainId, 11155111);
    assert.strictEqual(signedDomain.verifyingContract, VALID_CONTRACT);
    assert.strictEqual(signedPayload.signature, '0x' + 'ab'.repeat(65));

    // Malformed signature returned from wallet is rejected
    globalThis.window = {
      ethereum: {
        request: async ({ method }) => {
          if (method === 'eth_accounts') return [OWNER];
          if (method === 'eth_chainId') return '0xaa36a7';
          if (method === 'eth_call') return SEPARATOR;
          if (method === 'eth_signTypedData_v4') return '0xshort';
          throw new Error(`Unexpected RPC: ${method}`);
        }
      }
    };
    await assert.rejects(
      () =>
        permitProd.signGrantPermit({
          tokenId: '999',
          expectedOwner: OWNER,
          grantee: GRANTEE,
          nonce: '2',
          expectedDomainSeparator: SEPARATOR,
          backendContractAddress: VALID_CONTRACT
        }),
      /Invalid ECDSA signature/i
    );
    console.log('✓ 2. Sepolia enforcement, explicit switch action, and signature checks verified (PASSED)');
  } finally {
    globalThis.window = originalWindow;
    globalThis.localStorage = originalLocalStorage;
  }

  // 3. PublicVerify status mapping: STORAGE_UNAVAILABLE is temporary error, never TAMPERED
  const { classifyPublicVerificationResult } = loadTsServiceModule('src/services/verificationStatus.ts');

  const storageOutage = classifyPublicVerificationResult(false, 'STORAGE_UNAVAILABLE', null);
  assert.strictEqual(storageOutage.isTemporaryUnavailable, true);
  assert.strictEqual(storageOutage.badgeStatus, 'warning');
  assert.strictEqual(storageOutage.badgeText, 'Storage Unavailable');
  assert(!storageOutage.integrityLabel.includes('TAMPER'), 'STORAGE_UNAVAILABLE must NEVER display TAMPERED');
  assert(!storageOutage.description.toLowerCase().includes('altered'), 'STORAGE_UNAVAILABLE must NOT claim ciphertext was altered');

  const bcOutage = classifyPublicVerificationResult(false, 'BLOCKCHAIN_UNAVAILABLE', null);
  assert.strictEqual(bcOutage.isTemporaryUnavailable, true);
  assert.strictEqual(bcOutage.badgeStatus, 'warning');

  const tampered = classifyPublicVerificationResult(false, 'TAMPER_DETECTED', null);
  assert.strictEqual(tampered.isTemporaryUnavailable, false);
  assert.strictEqual(tampered.badgeStatus, 'danger');
  assert.strictEqual(tampered.integrityLabel, 'FAILED (TAMPERED)');

  const passedVerify = classifyPublicVerificationResult(true, 'CONFIRMED', 'deed.pdf');
  assert.strictEqual(passedVerify.verified, true);
  assert.strictEqual(passedVerify.badgeStatus, 'success');
  assert.strictEqual(passedVerify.integrityLabel, 'PASSED (UNMODIFIED)');
  console.log('✓ 3. PublicVerify STORAGE_UNAVAILABLE vs TAMPER_DETECTED mapping verified (PASSED)');

  // 4. UI source checks: Switch to Sepolia button present, Login/Dashboard remove fake biometric controls
  const roleAccessSrc = fs.readFileSync(path.join(frontendRoot, 'src/pages/RoleAccess.tsx'), 'utf8');
  assert(roleAccessSrc.includes('Switch to Sepolia'), 'RoleAccess must expose explicit Switch to Sepolia button');
  assert(roleAccessSrc.includes('Wrong Network'), 'RoleAccess must display wrong-network status');

  const loginSrc = fs.readFileSync(path.join(frontendRoot, 'src/pages/Login.tsx'), 'utf8');
  assert(!loginSrc.includes('Start Demo Verification'), 'Login.tsx must not present simulated biometric verification button');
  assert(!loginSrc.includes('Simulate Failure State'), 'Login.tsx must not include simulated biometric failure control');
  assert(!loginSrc.includes('Final Authorization'), 'Login.tsx must not claim simulated biometric is Final Authorization');
  assert(!loginSrc.includes('setTimeout'), 'Login.tsx must not use artificial setTimeout verification delays');

  const dashboardSrc = fs.readFileSync(path.join(frontendRoot, 'src/pages/Dashboard.tsx'), 'utf8');
  assert(!dashboardSrc.includes('Simulated'), 'Dashboard.tsx must not display Simulated biometric status');
  assert(dashboardSrc.includes('Verified JWT'), 'Dashboard.tsx should truthfully display Verified JWT session auth');
  console.log('✓ 4. UI controls & honest auth representation verified (PASSED)');

  console.log('====================================================');
  console.log('ALL PHASE 2A REGRESSION TESTS PASSED!');
  console.log('====================================================');
}

runTests().catch((err) => {
  console.error('PHASE 2A REGRESSION TEST FAILED:', err);
  process.exit(1);
});
