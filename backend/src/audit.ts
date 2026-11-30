import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

export async function logEvent(action: string, details: any = {}) {
  try {
    const assetId = (details && typeof details.assetId === 'string' && details.assetId.trim().length > 0)
      ? details.assetId.trim()
      : null;

    // We store assetId at the top level for relational lookups, and details as JSON
    await prisma.auditEvent.create({
      data: {
        action,
        assetId,
        details: JSON.stringify(details),
      }
    });
    console.log(`[AUDIT] ${action}:`, details);
  } catch (error) {
    console.error(`[AUDIT ERROR] Failed to log event ${action}:`, error);
  }
}
