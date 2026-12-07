const { ethers } = require("hardhat");
const fs = require("fs");
const path = require("path");

const EXPECTED_CHAIN_ID = 11155111;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const ETH_ADDRESS_REGEX = /^0x[a-fA-F0-9]{40}$/;
const HEX_64_REGEX = /^0x[a-fA-F0-9]{64}$/;

/**
 * Redacts RPC URLs, query parameters, authorization headers, quoted/unquoted keys,
 * and private-key-like 64-hex values from deployment errors (PRE-6F-Q-03).
 */
function sanitizeDeployError(err) {
  const raw = err && err.message ? String(err.message) : String(err || "Unknown deployment error");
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
    )
    .replace(/(?<![tT]x[hH]ash[=:\s])(?<![tT]ransaction[hH]ash[=:\s])\b0x[a-fA-F0-9]{64}\b/g, "[REDACTED_HEX_64]");
}

/**
 * Explicitly validates deployed contract address, transaction hash, and receipt status (PRE-6F-Q-03).
 * Fails closed before any manifest write occurs.
 */
function verifyDeploymentOutcome(contractAddress, deployTx, receipt) {
  if (
    typeof contractAddress !== "string" ||
    !ETH_ADDRESS_REGEX.test(contractAddress.trim()) ||
    contractAddress.trim().toLowerCase() === ZERO_ADDRESS
  ) {
    throw new Error("[DEPLOY ERROR] Deployment returned invalid or zero contract address.");
  }

  if (!deployTx || typeof deployTx.hash !== "string" || !HEX_64_REGEX.test(deployTx.hash)) {
    throw new Error("[DEPLOY ERROR] Deployment transaction hash is missing or malformed.");
  }

  if (!receipt || typeof receipt !== "object") {
    throw new Error("[DEPLOY ERROR] Deployment transaction confirmation returned no receipt.");
  }

  if (receipt.status !== 1) {
    throw new Error(
      `[DEPLOY ERROR] Deployment transaction confirmation failed with receipt status '${receipt.status}'.`
    );
  }

  if (!Number.isInteger(receipt.blockNumber) || receipt.blockNumber < 0) {
    throw new Error(
      `[DEPLOY ERROR] Deployment receipt has invalid blockNumber '${receipt.blockNumber}'.`
    );
  }

  return {
    contractAddress: contractAddress.trim(),
    deploymentTxHash: deployTx.hash,
    blockNumber: receipt.blockNumber
  };
}

/**
 * Validates an existing deployment manifest file.
 * Fails closed if the manifest is corrupted, malformed, or has an invalid structure.
 * FORCE_REDEPLOY cannot bypass malformed or structurally invalid manifests.
 */
function validateExistingManifest(manifestPath) {
  if (!fs.existsSync(manifestPath)) {
    return null;
  }

  let rawContent;
  try {
    rawContent = fs.readFileSync(manifestPath, "utf8");
  } catch (readErr) {
    throw new Error(
      `[DEPLOY GUARD REJECT] Cannot read deployment manifest at ${manifestPath}: ${readErr.message}. Operator review required.`
    );
  }

  let existing;
  try {
    existing = JSON.parse(rawContent);
  } catch (parseErr) {
    throw new Error(
      `[DEPLOY GUARD REJECT] Corrupted deployment manifest detected at ${manifestPath}: ${parseErr.message}. Operator review required.`
    );
  }

  if (!existing || typeof existing !== "object" || Array.isArray(existing)) {
    throw new Error(
      `[DEPLOY GUARD REJECT] Corrupted deployment manifest: manifest root must be a JSON object. Operator review required.`
    );
  }

  const requiredFields = ["status", "network", "chainId", "contractName"];
  for (const field of requiredFields) {
    if (existing[field] === undefined || existing[field] === null) {
      throw new Error(
        `[DEPLOY GUARD REJECT] Corrupted deployment manifest: missing required field '${field}'. Operator review required.`
      );
    }
  }

  if (existing.chainId !== EXPECTED_CHAIN_ID) {
    throw new Error(
      `[DEPLOY GUARD REJECT] Manifest chainId is ${existing.chainId}, but expected ${EXPECTED_CHAIN_ID}. Operator review required.`
    );
  }

  if (existing.network !== "sepolia") {
    throw new Error(
      `[DEPLOY GUARD REJECT] Manifest network designation is '${existing.network}', but expected 'sepolia'. Operator review required.`
    );
  }

  if (existing.status !== "UNDEPLOYED TEMPLATE" && existing.status !== "DEPLOYED") {
    throw new Error(
      `[DEPLOY GUARD REJECT] Invalid deployment status '${existing.status}'. Operator review required.`
    );
  }

  if (existing.status === "DEPLOYED") {
    const addressRegex = /^0x[a-fA-F0-9]{40}$/;
    const txHashRegex = /^0x[a-fA-F0-9]{64}$/;

    if (!existing.contractAddress || !addressRegex.test(existing.contractAddress)) {
      throw new Error(
        `[DEPLOY GUARD REJECT] Deployment record has missing or invalid contractAddress ('${existing.contractAddress}'). Operator review required.`
      );
    }

    if (!existing.deploymentTxHash || !txHashRegex.test(existing.deploymentTxHash)) {
      throw new Error(
        `[DEPLOY GUARD REJECT] Deployment record has missing or invalid deploymentTxHash ('${existing.deploymentTxHash}'). Operator review required.`
      );
    }

    if (
      typeof existing.blockNumber !== "number" ||
      !Number.isInteger(existing.blockNumber) ||
      existing.blockNumber < 0
    ) {
      throw new Error(
        `[DEPLOY GUARD REJECT] Deployment record has missing or invalid blockNumber ('${existing.blockNumber}'). Operator review required.`
      );
    }

    if (!existing.deployerAddress || !addressRegex.test(existing.deployerAddress)) {
      throw new Error(
        `[DEPLOY GUARD REJECT] Deployment record has missing or invalid deployerAddress ('${existing.deployerAddress}'). Operator review required.`
      );
    }

    // Active deployment collision check: FORCE_REDEPLOY can only bypass for a fully valid DEPLOYED record
    if (process.env.FORCE_REDEPLOY !== "true") {
      throw new Error(
        `[DEPLOY GUARD REJECT] Active deployment already recorded at ${existing.contractAddress} (block ${existing.blockNumber}). Set FORCE_REDEPLOY='true' if redeployment is intentional.`
      );
    }
  }

  return existing;
}

/**
 * Atomically writes manifest data to targetPath by writing to a unique temporary file
 * in the same directory and renaming it into place. Cleans up temp file on failure.
 */
function atomicWriteManifest(targetPath, manifestData) {
  const serialized = JSON.stringify(manifestData, null, 2);
  const dir = path.dirname(targetPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const tempPath = `${targetPath}.${Date.now()}.${Math.random().toString(36).substring(2, 9)}.tmp`;

  try {
    fs.writeFileSync(tempPath, serialized, "utf8");
    fs.renameSync(tempPath, targetPath);
  } catch (err) {
    // Attempt cleanup of the temporary file if it was created
    try {
      if (fs.existsSync(tempPath)) {
        fs.unlinkSync(tempPath);
      }
    } catch (_) {
      // Ignore cleanup error, throw primary error
    }
    throw new Error(
      `[DEPLOY MANIFEST ERROR] Failed to atomically persist deployment manifest at ${targetPath}: ${err.message}`
    );
  }
}

/**
 * Validates deployment preconditions before any contract compilation or deployment broadcast.
 * Fails closed if any prerequisite is unfulfilled.
 */
async function validateDeploymentGuards(customProvider, customManifestPath) {
  const provider = customProvider || ethers.provider;

  // 1. Verify live provider network chain ID
  const network = await provider.getNetwork();
  const chainId = Number(network.chainId);

  if (chainId !== EXPECTED_CHAIN_ID) {
    throw new Error(
      `[DEPLOY GUARD REJECT] Target chain ID is ${chainId}, but Ethereum Sepolia (${EXPECTED_CHAIN_ID}) is required. Silent fallback is prohibited.`
    );
  }

  // 2. Verify deployment signer account presence
  const signers = await ethers.getSigners();
  if (!signers || signers.length === 0 || !signers[0].address) {
    throw new Error(
      "[DEPLOY GUARD REJECT] No deployment signer account available. DEPLOYER_PRIVATE_KEY must be configured."
    );
  }
  const deployer = signers[0];

  // 3. Verify deployment signer balance
  const balanceWei = await provider.getBalance(deployer.address);
  if (balanceWei === 0n) {
    throw new Error(
      `[DEPLOY GUARD REJECT] Deployer account (${deployer.address}) has zero balance. Sepolia ETH faucet funding required.`
    );
  }

  // 4. Require explicit deployment confirmation environment variable
  if (process.env.DEPLOY_SEPOLIA_CONFIRM !== "true") {
    throw new Error(
      "[DEPLOY GUARD REJECT] Deployment execution is not authorized. DEPLOY_SEPOLIA_CONFIRM='true' environment variable is required to execute contract deployment."
    );
  }

  // 5. Fail-closed manifest verification & collision prevention (SEC-6F-F-02)
  const manifestPath = customManifestPath || path.join(__dirname, "..", "deployments", "deployment-sepolia.json");
  validateExistingManifest(manifestPath);

  return { deployer, chainId, balanceWei };
}

async function main() {
  const { deployer, chainId, balanceWei } = await validateDeploymentGuards();

  console.log("==================================================================");
  console.log("TRUEVAULT SMART CONTRACT DEPLOYMENT — ETHEREUM SEPOLIA");
  console.log("==================================================================");
  console.log(`Network:              Ethereum Sepolia`);
  console.log(`Chain ID:             ${chainId}`);
  console.log(`Deployer Address:     ${deployer.address}`);
  console.log(`Deployer Balance:     ${ethers.formatEther(balanceWei)} ETH`);
  console.log("==================================================================");

  const TrueVaultAsset = await ethers.getContractFactory("TrueVaultAsset");
  const trueVaultAsset = await TrueVaultAsset.deploy();
  await trueVaultAsset.waitForDeployment();

  const contractAddress = await trueVaultAsset.getAddress();
  const deployTx = trueVaultAsset.deploymentTransaction();
  const receipt = await deployTx.wait(1);

  const verified = verifyDeploymentOutcome(contractAddress, deployTx, receipt);
  const blockNumber = verified.blockNumber;
  const deploymentTxHash = verified.deploymentTxHash;
  const deployedAt = new Date().toISOString();

  console.log(`Contract Deployed:    ${verified.contractAddress}`);
  console.log(`Transaction Hash:     ${deploymentTxHash}`);
  console.log(`Deployment Block:     ${blockNumber}`);
  console.log("==================================================================");

  // Record deployment manifest safely using atomic write (SEC-6F-F-01)
  const deploymentsDir = path.join(__dirname, "..", "deployments");
  const manifestPath = path.join(deploymentsDir, "deployment-sepolia.json");
  const manifest = {
    status: "DEPLOYED",
    network: "sepolia",
    chainId,
    contractName: "TrueVaultAsset",
    contractAddress: verified.contractAddress,
    deploymentTxHash,
    blockNumber,
    deployerAddress: deployer.address,
    deployedAt
  };

  atomicWriteManifest(manifestPath, manifest);
  console.log(`Deployment manifest written to: ${manifestPath}`);
}

module.exports = {
  validateDeploymentGuards,
  validateExistingManifest,
  atomicWriteManifest,
  sanitizeDeployError,
  verifyDeploymentOutcome,
  EXPECTED_CHAIN_ID
};

if (require.main === module) {
  main().catch((error) => {
    console.error(sanitizeDeployError(error));
    process.exitCode = 1;
  });
}
