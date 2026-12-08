const { ethers } = require("ethers");
const fs = require("fs");
const path = require("path");

const EXPECTED_CHAIN_ID = 11155111;
const EXPECTED_NETWORK_NAME = "sepolia";
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const DEFAULT_ADMIN_ROLE_HASH = "0x0000000000000000000000000000000000000000000000000000000000000000";
const EXPECTED_VERIFIER_ROLE_HASH = ethers.keccak256(ethers.toUtf8Bytes("VERIFIER_ROLE"));
const EXPECTED_OFFICIAL_ROLE_HASH = ethers.keccak256(ethers.toUtf8Bytes("OFFICIAL_ROLE"));

const ETH_ADDRESS_REGEX = /^0x[a-fA-F0-9]{40}$/;
const TX_HASH_REGEX = /^0x[a-fA-F0-9]{64}$/;

/**
 * Minimal ABI strictly scoped to AccessControl role inspection and grantRole.
 * Intentionally omits registerIdentity, mintAsset, permit, and transfer functions.
 */
const TRUEVAULT_ROLE_ABI = [
  "function DEFAULT_ADMIN_ROLE() view returns (bytes32)",
  "function VERIFIER_ROLE() view returns (bytes32)",
  "function OFFICIAL_ROLE() view returns (bytes32)",
  "function getRoleAdmin(bytes32 role) view returns (bytes32)",
  "function hasRole(bytes32 role, address account) view returns (bool)",
  "function grantRole(bytes32 role, address account) external",
  "event RoleGranted(bytes32 indexed role, address indexed account, address indexed sender)"
];

const DEFAULT_MANIFEST_PATH = path.join(__dirname, "..", "deployments", "deployment-sepolia.json");

/**
 * Redacts RPC URLs, authorization headers/tokens, and quoted or unquoted secrets
 * from error messages before logging.
 */
function sanitizeErrorMessage(err) {
  const raw = err && err.message ? String(err.message) : String(err || "Unknown error");
  return raw
    .replace(/https?:\/\/[^\s"'`<>]+/gi, "[REDACTED_RPC_URL]")
    .replace(/wss?:\/\/[^\s"'`<>]+/gi, "[REDACTED_RPC_URL]")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9\-._~+/]+=*/gi, (_, scheme) => `${scheme} [REDACTED]`)
    .replace(
      /(["']?)(api[_-]?key|token|secret|password|authorization|private[_-]?key|mnemonic|seed)\1(\s*[=:]\s*)(?!(?:["']?(?:Bearer|Basic)\s+\[REDACTED\]))(?:"([^"]*)"|'([^']*)'|([^\s"'`,;{}[\]()]+))/gi,
      (_, quote, key, sep, dqVal, sqVal) => {
        if (dqVal !== undefined) return `${quote}${key}${quote}${sep}"[REDACTED]"`;
        if (sqVal !== undefined) return `${quote}${key}${quote}${sep}'[REDACTED]'`;
        return `${quote}${key}${quote}${sep}[REDACTED]`;
      }
    );
}

/**
 * Validates an Ethereum address string (format, EIP-55 checksum if mixed-case, non-zero).
 * Returns checksummed address. Throws [ROLE GUARD REJECT] on invalid input.
 */
function validateEthereumAddress(value, label) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`[ROLE GUARD REJECT] Missing required ${label}.`);
  }

  const trimmed = value.trim();
  if (!ETH_ADDRESS_REGEX.test(trimmed)) {
    throw new Error(
      `[ROLE GUARD REJECT] Invalid ${label} format: expected 0x followed by 40 hex characters.`
    );
  }

  let checksummed;
  try {
    checksummed = ethers.getAddress(trimmed);
  } catch (err) {
    throw new Error(`[ROLE GUARD REJECT] Invalid ${label} checksum or address encoding.`);
  }

  if (checksummed === ZERO_ADDRESS) {
    throw new Error(`[ROLE GUARD REJECT] ${label} cannot be the zero address (${ZERO_ADDRESS}).`);
  }

  return checksummed;
}

/**
 * Resolves and validates an Ethereum address from CLI and/or environment fallback.
 * Fails closed if both are provided with conflicting values (SEC-6F-L-02).
 */
function resolveExplicitAddress(cliValue, envValue, cliLabel, envLabel) {
  const hasCli = cliValue !== null && cliValue !== undefined;
  const hasEnv = envValue !== undefined && envValue !== null && String(envValue).trim().length > 0;

  if (!hasCli && !hasEnv) {
    throw new Error(`[ROLE GUARD REJECT] Missing required ${cliLabel}.`);
  }

  const normalizedCli = hasCli ? validateEthereumAddress(cliValue, cliLabel) : null;
  const normalizedEnv = hasEnv ? validateEthereumAddress(String(envValue), envLabel) : null;

  if (normalizedCli && normalizedEnv && normalizedCli.toLowerCase() !== normalizedEnv.toLowerCase()) {
    throw new Error(
      `[ROLE GUARD REJECT] Conflict between ${cliLabel} and ${envLabel}. Supply matching addresses or unset the stale environment variable.`
    );
  }

  return normalizedCli || normalizedEnv;
}

/**
 * Extracts and trims a CLI flag value while rejecting duplicates, missing values,
 * whitespace-only inputs, and flag-like tokens fail-closed.
 */
function extractFlagValue(arg, flagName, existingValue, argv, nextIndex) {
  if (existingValue !== null) {
    throw new Error(`[ROLE GUARD REJECT] Duplicate ${flagName} argument provided.`);
  }
  const usesEquals = arg.includes("=");
  const raw = usesEquals ? arg.slice(flagName.length + 1) : argv[nextIndex];
  if (raw === undefined || raw === null) {
    throw new Error(`[ROLE GUARD REJECT] Missing value for ${flagName} argument.`);
  }
  const trimmed = String(raw).trim();
  if (!trimmed || trimmed.startsWith("-")) {
    throw new Error(`[ROLE GUARD REJECT] Missing or invalid value for ${flagName} argument.`);
  }
  return { value: trimmed, consumedNext: !usesEquals };
}

/**
 * Parses CLI arguments and safe environment selections without loading private keys.
 * Fails closed on unknown flags, positional arguments (without echoing values),
 * CLI/env conflicts, whitespace-only values, missing required values, or non-Sepolia networks.
 */
function parseCliArgs(argv = process.argv.slice(2), env = process.env) {
  let cliNetwork = null;
  let cliContract = null;
  let cliRelayer = null;
  let helpRequested = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];

    if (arg === "--help" || arg === "-h") {
      helpRequested = true;
      continue;
    }

    if (arg === "--network" || arg.startsWith("--network=")) {
      const extracted = extractFlagValue(arg, "--network", cliNetwork, argv, i + 1);
      cliNetwork = extracted.value;
      if (extracted.consumedNext) i++;
      continue;
    }

    if (arg === "--contract" || arg.startsWith("--contract=")) {
      const extracted = extractFlagValue(arg, "--contract", cliContract, argv, i + 1);
      cliContract = extracted.value;
      if (extracted.consumedNext) i++;
      continue;
    }

    if (arg === "--relayer" || arg.startsWith("--relayer=")) {
      const extracted = extractFlagValue(arg, "--relayer", cliRelayer, argv, i + 1);
      cliRelayer = extracted.value;
      if (extracted.consumedNext) i++;
      continue;
    }

    // SEC-6F-L-05: Never echo raw unrecognized CLI/positional values in errors
    if (typeof arg === "string" && arg.startsWith("-")) {
      throw new Error(
        "[ROLE GUARD REJECT] Unrecognized CLI flag provided. Run with --help to view supported flags."
      );
    }
    throw new Error(
      "[ROLE GUARD REJECT] Unexpected positional CLI argument provided. Supply inputs exclusively via --network, --contract, and --relayer flags."
    );
  }

  if (helpRequested) {
    return { helpRequested: true };
  }

  const hasRawEnvNet =
    env.HARDHAT_NETWORK !== undefined &&
    env.HARDHAT_NETWORK !== null &&
    String(env.HARDHAT_NETWORK).length > 0;
  const trimmedEnvNet = hasRawEnvNet ? String(env.HARDHAT_NETWORK).trim() : "";

  if (hasRawEnvNet && !trimmedEnvNet) {
    throw new Error(
      "[ROLE GUARD REJECT] HARDHAT_NETWORK environment variable cannot be whitespace-only."
    );
  }

  if (cliNetwork !== null && trimmedEnvNet && cliNetwork !== trimmedEnvNet) {
    throw new Error(
      "[ROLE GUARD REJECT] Conflict between --network CLI argument and HARDHAT_NETWORK environment variable."
    );
  }

  const effectiveNetwork = cliNetwork || trimmedEnvNet;
  if (!effectiveNetwork) {
    throw new Error(
      `[ROLE GUARD REJECT] Explicit Sepolia network selection (--network ${EXPECTED_NETWORK_NAME}) is required; no network was provided.`
    );
  }

  if (effectiveNetwork !== EXPECTED_NETWORK_NAME) {
    throw new Error(
      `[ROLE GUARD REJECT] Explicit Sepolia network selection (--network ${EXPECTED_NETWORK_NAME}) is required. Non-Sepolia networks are prohibited.`
    );
  }

  const contractAddress = resolveExplicitAddress(
    cliContract,
    env.TARGET_CONTRACT_ADDRESS,
    "target contract address (--contract)",
    "TARGET_CONTRACT_ADDRESS environment variable"
  );

  const relayerAddress = resolveExplicitAddress(
    cliRelayer,
    env.RELAYER_ADDRESS,
    "relayer public address (--relayer)",
    "RELAYER_ADDRESS environment variable"
  );

  if (contractAddress.toLowerCase() === relayerAddress.toLowerCase()) {
    throw new Error(
      "[ROLE GUARD REJECT] Relayer public address cannot be identical to the target contract address."
    );
  }

  const isConfirmed = env.GRANT_SEPOLIA_ROLES_CONFIRM === "true";

  return {
    helpRequested: false,
    networkName: effectiveNetwork,
    contractAddress,
    relayerAddress,
    isConfirmed,
    mode: isConfirmed ? "MUTATION MODE" : "READ-ONLY PREVIEW"
  };
}

/**
 * Validates deployment-sepolia.json strictly for an active Sepolia deployment
 * and enforces exact agreement with the explicitly supplied contract address.
 */
function validateDeployedManifest(manifestPath, expectedContractAddress) {
  if (!fs.existsSync(manifestPath)) {
    throw new Error(
      `[ROLE GUARD REJECT] Deployment manifest not found at ${manifestPath}. Contract must be deployed to Sepolia first.`
    );
  }

  let raw;
  try {
    raw = fs.readFileSync(manifestPath, "utf8");
  } catch (err) {
    throw new Error(
      `[ROLE GUARD REJECT] Unable to read deployment manifest at ${manifestPath}: ${sanitizeErrorMessage(err)}`
    );
  }

  let manifest;
  try {
    manifest = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `[ROLE GUARD REJECT] Corrupted deployment manifest JSON at ${manifestPath}: ${err.message}`
    );
  }

  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error("[ROLE GUARD REJECT] Invalid deployment manifest: root must be a JSON object.");
  }

  const baseFields = ["status", "network", "chainId", "contractName"];
  for (const field of baseFields) {
    if (manifest[field] === undefined || manifest[field] === null) {
      throw new Error(
        `[ROLE GUARD REJECT] Deployment manifest missing required field '${field}'.`
      );
    }
  }

  if (manifest.status !== "DEPLOYED") {
    throw new Error(
      `[ROLE GUARD REJECT] Deployment manifest status is '${manifest.status}', but must be 'DEPLOYED' before granting roles.`
    );
  }

  if (manifest.network !== EXPECTED_NETWORK_NAME) {
    throw new Error(
      `[ROLE GUARD REJECT] Manifest network is '${manifest.network}', expected '${EXPECTED_NETWORK_NAME}'.`
    );
  }

  if (manifest.chainId !== EXPECTED_CHAIN_ID) {
    throw new Error(
      `[ROLE GUARD REJECT] Manifest chainId is ${manifest.chainId}, expected ${EXPECTED_CHAIN_ID}.`
    );
  }

  if (manifest.contractName !== "TrueVaultAsset") {
    throw new Error(
      `[ROLE GUARD REJECT] Manifest contractName is '${manifest.contractName}', expected 'TrueVaultAsset'.`
    );
  }

  const deployedFields = ["contractAddress", "deploymentTxHash", "blockNumber", "deployerAddress"];
  for (const field of deployedFields) {
    if (manifest[field] === undefined || manifest[field] === null) {
      throw new Error(
        `[ROLE GUARD REJECT] Deployment manifest missing required field '${field}' (status: '${manifest.status}').`
      );
    }
  }

  const manifestContract = validateEthereumAddress(manifest.contractAddress, "manifest contractAddress");

  if (!TX_HASH_REGEX.test(String(manifest.deploymentTxHash))) {
    throw new Error("[ROLE GUARD REJECT] Deployment manifest has invalid deploymentTxHash.");
  }

  if (!Number.isInteger(manifest.blockNumber) || manifest.blockNumber < 0) {
    throw new Error("[ROLE GUARD REJECT] Deployment manifest has invalid blockNumber.");
  }

  validateEthereumAddress(manifest.deployerAddress, "manifest deployerAddress");

  if (manifestContract.toLowerCase() !== expectedContractAddress.toLowerCase()) {
    throw new Error(
      `[ROLE GUARD REJECT] Contract address mismatch: supplied '${expectedContractAddress}' disagrees with manifest '${manifestContract}'.`
    );
  }

  return manifest;
}

/**
 * Resolves the Hardhat runtime environment lazily when executing as a CLI script.
 * Never loads BACKEND_PRIVATE_KEY or exposes secrets.
 */
function resolveHardhatRuntime(networkName) {
  if (!process.env.HARDHAT_NETWORK && networkName) {
    process.env.HARDHAT_NETWORK = networkName;
  }
  const hre = require("hardhat");
  return {
    networkName: hre.network.name,
    provider: hre.ethers.provider,
    getSigners: () => hre.ethers.getSigners(),
    createContract: (address, signerOrProvider) =>
      new hre.ethers.Contract(address, TRUEVAULT_ROLE_ABI, signerOrProvider)
  };
}

/**
 * Validates role identifiers, role-admin relationships, deployer admin authority,
 * and current relayer role membership.
 */
async function inspectContractRoleState(contract, deployerAddress, relayerAddress) {
  const [onChainAdminRole, onChainVerifierRole, onChainOfficialRole] = await Promise.all([
    contract.DEFAULT_ADMIN_ROLE(),
    contract.VERIFIER_ROLE(),
    contract.OFFICIAL_ROLE()
  ]);

  if (String(onChainAdminRole).toLowerCase() !== DEFAULT_ADMIN_ROLE_HASH) {
    throw new Error(
      `[ROLE GUARD REJECT] Unexpected DEFAULT_ADMIN_ROLE identifier returned by contract: ${onChainAdminRole}`
    );
  }

  if (String(onChainVerifierRole).toLowerCase() !== EXPECTED_VERIFIER_ROLE_HASH.toLowerCase()) {
    throw new Error(
      `[ROLE GUARD REJECT] Contract VERIFIER_ROLE mismatch: expected ${EXPECTED_VERIFIER_ROLE_HASH}, got ${onChainVerifierRole}`
    );
  }

  if (String(onChainOfficialRole).toLowerCase() !== EXPECTED_OFFICIAL_ROLE_HASH.toLowerCase()) {
    throw new Error(
      `[ROLE GUARD REJECT] Contract OFFICIAL_ROLE mismatch: expected ${EXPECTED_OFFICIAL_ROLE_HASH}, got ${onChainOfficialRole}`
    );
  }

  const [verifierAdminRole, officialAdminRole] = await Promise.all([
    contract.getRoleAdmin(onChainVerifierRole),
    contract.getRoleAdmin(onChainOfficialRole)
  ]);

  if (
    String(verifierAdminRole).toLowerCase() !== DEFAULT_ADMIN_ROLE_HASH ||
    String(officialAdminRole).toLowerCase() !== DEFAULT_ADMIN_ROLE_HASH
  ) {
    throw new Error(
      "[ROLE GUARD REJECT] Unexpected role-admin configuration on target contract: both target roles must be administered by DEFAULT_ADMIN_ROLE."
    );
  }

  const deployerHasAdmin = await contract.hasRole(onChainAdminRole, deployerAddress);
  if (deployerHasAdmin !== true) {
    throw new Error(
      `[ROLE GUARD REJECT] Signer (${deployerAddress}) does not hold DEFAULT_ADMIN_ROLE on contract.`
    );
  }

  const [relayerHasAdmin, relayerHasVerifier, relayerHasOfficial] = await Promise.all([
    contract.hasRole(onChainAdminRole, relayerAddress),
    contract.hasRole(onChainVerifierRole, relayerAddress),
    contract.hasRole(onChainOfficialRole, relayerAddress)
  ]);

  if (relayerHasAdmin === true) {
    throw new Error(
      `[ROLE GUARD REJECT] Target relayer (${relayerAddress}) already holds DEFAULT_ADMIN_ROLE. Refusing role grant to uphold least privilege.`
    );
  }

  const plannedRoles = [];
  const skippedRoles = [];

  if (relayerHasVerifier === true) {
    skippedRoles.push("VERIFIER_ROLE");
  } else {
    plannedRoles.push({ name: "VERIFIER_ROLE", hash: onChainVerifierRole });
  }

  if (relayerHasOfficial === true) {
    skippedRoles.push("OFFICIAL_ROLE");
  } else {
    plannedRoles.push({ name: "OFFICIAL_ROLE", hash: onChainOfficialRole });
  }

  return {
    roleIds: {
      DEFAULT_ADMIN_ROLE: onChainAdminRole,
      VERIFIER_ROLE: onChainVerifierRole,
      OFFICIAL_ROLE: onChainOfficialRole
    },
    deployerHasAdmin,
    relayerHasAdmin,
    relayerHasVerifier,
    relayerHasOfficial,
    plannedRoles,
    skippedRoles
  };
}

/**
 * Core orchestrator supporting both READ-ONLY PREVIEW and guarded MUTATION MODE.
 */
async function executeRelayerRoleAssignment(options = {}) {
  const argv = options.argv !== undefined ? options.argv : process.argv.slice(2);
  const env = options.env !== undefined ? options.env : process.env;
  const manifestPath = options.manifestPath || DEFAULT_MANIFEST_PATH;
  const log = options.logger || console.log;

  const parsed = parseCliArgs(argv, env);
  if (parsed.helpRequested) {
    log("==================================================================");
    log("TRUEVAULT SEPOLIA RELAYER ROLE-GRANT SCRIPT — USAGE");
    log("==================================================================");
    log("IMPORTANT: Direct Node and Hardhat invocations MUST be executed from");
    log("the 'blockchain/' directory (otherwise Hardhat fails closed with HH1).");
    log("");
    log("1. Supported Direct Node Invocation (READ-ONLY PREVIEW by default):");
    log("   cd blockchain");
    log("   node scripts/grant_relayer_roles_sepolia.js --network sepolia --contract <0xContractAddress> --relayer <0xRelayerPublicAddress>");
    log("");
    log("2. Supported Hardhat CLI Invocation (uses env inputs because Hardhat v2");
    log("   'run' does not forward custom script flags):");
    log("   cd blockchain");
    log("   TARGET_CONTRACT_ADDRESS=<0xContractAddress> RELAYER_ADDRESS=<0xRelayerPublicAddress> npx hardhat run scripts/grant_relayer_roles_sepolia.js --network sepolia");
    log("");
    log("Required Inputs:");
    log("  --network sepolia       Required (or HARDHAT_NETWORK=sepolia via Hardhat)");
    log("  --contract <address>    Required deployed TrueVaultAsset address (fallback: TARGET_CONTRACT_ADDRESS)");
    log("  --relayer <address>     Required relayer PUBLIC address (fallback: RELAYER_ADDRESS)");
    log("                          Note: Conflicting CLI and env values are rejected fail-closed.");
    log("");
    log("Execution Modes:");
    log("  READ-ONLY PREVIEW       Default whenever GRANT_SEPOLIA_ROLES_CONFIRM is not 'true'.");
    log("                          Zero transactions are submitted.");
    log("  MUTATION MODE           Requires GRANT_SEPOLIA_ROLES_CONFIRM='true' in addition to all");
    log("                          guards above. Grants only missing VERIFIER_ROLE and OFFICIAL_ROLE.");
    log("==================================================================");
    return { helpRequested: true, mode: "HELP", executed: false };
  }

  const { networkName, contractAddress, relayerAddress, isConfirmed, mode } = parsed;

  // 1. Verify deployed manifest matches explicitly supplied contract address
  const manifest = validateDeployedManifest(manifestPath, contractAddress);

  // 2. Resolve runtime provider and single deployer signer
  const runtimeResolver = options.resolveRuntime || resolveHardhatRuntime;
  let runtime = options.runtime;
  if (!runtime) {
    try {
      runtime = runtimeResolver(networkName);
    } catch (err) {
      throw new Error(
        `[ROLE GUARD REJECT] Runtime initialization failed: ${sanitizeErrorMessage(err)}`
      );
    }
  }
  if (runtime.networkName !== EXPECTED_NETWORK_NAME) {
    throw new Error(
      `[ROLE GUARD REJECT] Runtime network is '${runtime.networkName}', expected '${EXPECTED_NETWORK_NAME}'.`
    );
  }

  const network = await runtime.provider.getNetwork();
  const chainId = Number(network.chainId);
  if (chainId !== EXPECTED_CHAIN_ID) {
    throw new Error(
      `[ROLE GUARD REJECT] Target chain ID is ${chainId}, but Ethereum Sepolia (${EXPECTED_CHAIN_ID}) is required.`
    );
  }

  // 3. Verify live contract bytecode at target address
  const bytecode = await runtime.provider.getCode(contractAddress);
  if (!bytecode || bytecode === "0x" || bytecode === "0x0") {
    throw new Error(
      `[ROLE GUARD REJECT] No contract bytecode found at ${contractAddress} on Sepolia.`
    );
  }

  // 4. Load ONLY the single configured deployer/admin signer (never load a second signer)
  const signers = await runtime.getSigners();
  if (!Array.isArray(signers) || signers.length === 0 || !signers[0]) {
    throw new Error(
      "[ROLE GUARD REJECT] No deployer signer available. DEPLOYER_PRIVATE_KEY must be configured."
    );
  }
  const deployerSigner = signers[0];
  const deployerAddress = validateEthereumAddress(deployerSigner.address, "deployer signer address");

  // 5. Inspect contract using read-only provider (signer is NOT bound in preview mode)
  const readContract = runtime.createContract(contractAddress, runtime.provider);
  const state = await inspectContractRoleState(readContract, deployerAddress, relayerAddress);

  log("==================================================================");
  log(`TRUEVAULT SEPOLIA RELAYER ROLE ASSIGNMENT — ${mode}`);
  log("==================================================================");
  log(`Network:            ${networkName} (Chain ID: ${chainId})`);
  log(`Contract Address:   ${contractAddress}`);
  log(`Manifest Block:     ${manifest.blockNumber}`);
  log(`Deployer Admin:     ${deployerAddress}`);
  log(`Relayer Target:     ${relayerAddress}`);
  log(`Skipped (Present):  ${state.skippedRoles.length ? state.skippedRoles.join(", ") : "None"}`);
  log(
    `Planned Grants:     ${
      state.plannedRoles.length ? state.plannedRoles.map((r) => r.name).join(", ") : "None (Already Compliant)"
    }`
  );
  log("==================================================================");

  // 6. Enforce READ-ONLY PREVIEW whenever GRANT_SEPOLIA_ROLES_CONFIRM !== "true"
  if (!isConfirmed) {
    log("[READ-ONLY PREVIEW] GRANT_SEPOLIA_ROLES_CONFIRM is not 'true'. Zero transactions sent.");
    return {
      mode,
      executed: false,
      chainId,
      contractAddress,
      deployerAddress,
      relayerAddress,
      plannedRoles: state.plannedRoles.map((r) => r.name),
      skippedRoles: state.skippedRoles,
      txReceipts: []
    };
  }

  if (state.plannedRoles.length === 0) {
    log("[MUTATION MODE] Relayer already holds VERIFIER_ROLE and OFFICIAL_ROLE. Zero transactions required.");
    return {
      mode,
      executed: false,
      chainId,
      contractAddress,
      deployerAddress,
      relayerAddress,
      plannedRoles: [],
      skippedRoles: state.skippedRoles,
      txReceipts: []
    };
  }

  // 7. Guarded MUTATION MODE pre-broadcast checks & full revalidation
  const balanceWei = await runtime.provider.getBalance(deployerAddress);
  if (BigInt(balanceWei) === 0n) {
    throw new Error(
      `[ROLE GUARD REJECT] Deployer admin account (${deployerAddress}) has zero Sepolia ETH balance.`
    );
  }

  const recheckNetwork = await runtime.provider.getNetwork();
  if (Number(recheckNetwork.chainId) !== EXPECTED_CHAIN_ID) {
    throw new Error("[ROLE GUARD REJECT] Network chain ID changed prior to mutation; aborting.");
  }
  const recheckBytecode = await runtime.provider.getCode(contractAddress);
  if (!recheckBytecode || recheckBytecode === "0x" || recheckBytecode === "0x0") {
    throw new Error(`[ROLE GUARD REJECT] Contract bytecode missing at ${contractAddress} prior to mutation.`);
  }
  validateDeployedManifest(manifestPath, contractAddress);

  const recheckSigners = await runtime.getSigners();
  if (!Array.isArray(recheckSigners) || recheckSigners.length === 0 || !recheckSigners[0]) {
    throw new Error("[ROLE GUARD REJECT] Deployer signer unavailable prior to mutation.");
  }
  const activeSigner = recheckSigners[0];
  const activeSignerAddress = validateEthereumAddress(activeSigner.address, "active deployer signer address");
  if (activeSignerAddress.toLowerCase() !== deployerAddress.toLowerCase()) {
    throw new Error("[ROLE GUARD REJECT] Active deployer signer changed between pre-check and mutation.");
  }

  const mutationContract = runtime.createContract(contractAddress, activeSigner);
  const recheckState = await inspectContractRoleState(mutationContract, activeSignerAddress, relayerAddress);

  const txReceipts = [];
  for (const role of recheckState.plannedRoles) {
    if (role.name !== "VERIFIER_ROLE" && role.name !== "OFFICIAL_ROLE") {
      throw new Error(`[ROLE GUARD REJECT] Prohibited role '${role.name}' blocked from grant.`);
    }
    if (String(role.hash).toLowerCase() === DEFAULT_ADMIN_ROLE_HASH) {
      throw new Error("[ROLE GUARD REJECT] Granting DEFAULT_ADMIN_ROLE is strictly prohibited.");
    }

    log(`[MUTATION MODE] Submitting grantRole(${role.name}) for ${relayerAddress}...`);
    const tx = await mutationContract.grantRole(role.hash, relayerAddress);
    const receipt = await tx.wait(1);

    if (!receipt || receipt.status !== 1) {
      throw new Error(
        `[ROLE MUTATION ERROR] Transaction for ${role.name} failed or returned non-success status.`
      );
    }

    const txHash = receipt.hash || tx.hash;
    log(`[MUTATION MODE] Confirmed ${role.name}: txHash=${txHash}, block=${receipt.blockNumber}`);
    txReceipts.push({ role: role.name, txHash, blockNumber: receipt.blockNumber });
  }

  // 8. Post-grant on-chain verification
  const [finalHasVerifier, finalHasOfficial, finalHasAdmin] = await Promise.all([
    readContract.hasRole(state.roleIds.VERIFIER_ROLE, relayerAddress),
    readContract.hasRole(state.roleIds.OFFICIAL_ROLE, relayerAddress),
    readContract.hasRole(state.roleIds.DEFAULT_ADMIN_ROLE, relayerAddress)
  ]);

  if (finalHasVerifier !== true || finalHasOfficial !== true) {
    throw new Error(
      "[ROLE MUTATION ERROR] Post-transaction verification failed: target roles were not persisted on-chain."
    );
  }

  if (finalHasAdmin !== false) {
    throw new Error(
      "[ROLE MUTATION ERROR] Security invariant violated: relayer holds DEFAULT_ADMIN_ROLE after grant."
    );
  }

  log("[MUTATION MODE] Post-grant verification PASSED (VERIFIER_ROLE=true, OFFICIAL_ROLE=true, DEFAULT_ADMIN_ROLE=false).");

  return {
    mode,
    executed: true,
    chainId,
    contractAddress,
    deployerAddress,
    relayerAddress,
    plannedRoles: recheckState.plannedRoles.map((r) => r.name),
    skippedRoles: state.skippedRoles,
    txReceipts,
    verifiedFinalState: {
      VERIFIER_ROLE: finalHasVerifier,
      OFFICIAL_ROLE: finalHasOfficial,
      DEFAULT_ADMIN_ROLE: finalHasAdmin
    }
  };
}

module.exports = {
  EXPECTED_CHAIN_ID,
  EXPECTED_NETWORK_NAME,
  ZERO_ADDRESS,
  DEFAULT_ADMIN_ROLE_HASH,
  EXPECTED_VERIFIER_ROLE_HASH,
  EXPECTED_OFFICIAL_ROLE_HASH,
  TRUEVAULT_ROLE_ABI,
  sanitizeErrorMessage,
  validateEthereumAddress,
  resolveExplicitAddress,
  parseCliArgs,
  validateDeployedManifest,
  inspectContractRoleState,
  executeRelayerRoleAssignment
};

if (require.main === module) {
  executeRelayerRoleAssignment().catch((err) => {
    console.error(sanitizeErrorMessage(err));
    process.exitCode = 1;
  });
}
