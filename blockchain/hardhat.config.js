require("dotenv").config();
require("@nomicfoundation/hardhat-toolbox");

const SEPOLIA_RPC_URL = (process.env.SEPOLIA_RPC_URL || "").trim();
const rawDeployerKey = (process.env.DEPLOYER_PRIVATE_KEY || "").trim();
const deployerKey = rawDeployerKey
  ? (rawDeployerKey.startsWith("0x") ? rawDeployerKey : `0x${rawDeployerKey}`)
  : "";

/** @type import('hardhat/config').HardhatUserConfig */
module.exports = {
  solidity: {
    version: "0.8.24",
    settings: {
      evmVersion: "cancun"
    }
  },
  networks: {
    sepolia: {
      url: SEPOLIA_RPC_URL,
      accounts: deployerKey ? [deployerKey] : [],
      chainId: 11155111
    }
  }
};
