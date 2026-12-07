import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcrypt';
import { ethers } from 'ethers';

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const ETH_ADDRESS_REGEX = /^0x[a-fA-F0-9]{40}$/;

const DEMO_ROLES = ['ADMIN', 'OWNER', 'OFFICIAL', 'VERIFIER'] as const;

export function isValidNonZeroWallet(wallet: string | null | undefined): boolean {
  if (typeof wallet !== 'string') {
    return false;
  }
  const trimmed = wallet.trim();
  if (!ETH_ADDRESS_REGEX.test(trimmed) || trimmed.toLowerCase() === ZERO_ADDRESS) {
    return false;
  }
  try {
    ethers.getAddress(trimmed);
    return true;
  } catch {
    return false;
  }
}

export function getDeterministicDemoWallet(role: string): string {
  const hash = ethers.keccak256(ethers.toUtf8Bytes(`truevault-demo-wallet-${role.toUpperCase()}`));
  return ethers.getAddress(`0x${hash.slice(26)}`);
}

export async function seedDemoUsers(
  prismaClient: {
    user: {
      findUnique: (args: any) => Promise<any>;
      create: (args: any) => Promise<any>;
      update: (args: any) => Promise<any>;
    };
  },
  passwordPlaintext: string = 'demo_password_123'
): Promise<Array<{ username: string; action: 'created' | 'repaired' | 'preserved'; walletAddress: string }>> {
  const passwordHash = await bcrypt.hash(passwordPlaintext, 10);
  const results: Array<{ username: string; action: 'created' | 'repaired' | 'preserved'; walletAddress: string }> = [];

  for (const role of DEMO_ROLES) {
    const username = `demo_${role.toLowerCase()}`;
    const deterministicWallet = getDeterministicDemoWallet(role);
    const existing = await prismaClient.user.findUnique({ where: { username } });

    if (!existing) {
      await prismaClient.user.create({
        data: {
          username,
          passwordHash,
          role: role as any,
          walletAddress: deterministicWallet,
        },
      });
      results.push({ username, action: 'created', walletAddress: deterministicWallet });
      console.log(`Created demo user: ${username}`);
    } else if (!isValidNonZeroWallet(existing.walletAddress)) {
      await prismaClient.user.update({
        where: { username },
        data: { walletAddress: deterministicWallet },
      });
      results.push({ username, action: 'repaired', walletAddress: deterministicWallet });
      console.log(`Repaired invalid wallet for demo user: ${username}`);
    } else {
      results.push({ username, action: 'preserved', walletAddress: existing.walletAddress });
      console.log(`Preserved valid wallet for demo user: ${username}`);
    }
  }

  return results;
}

async function main() {
  // WARNING: These are LOCAL DEMO-ONLY CREDENTIALS meant exclusively for the development environment.
  // DO NOT use these credentials in a production environment.
  // Passwords are still securely hashed before storage.
  const prisma = new PrismaClient();
  try {
    await seedDemoUsers(prisma);
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
