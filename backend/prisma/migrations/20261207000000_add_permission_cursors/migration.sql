-- CreateTable
CREATE TABLE "PermissionCursor" (
    "key" TEXT NOT NULL,
    "chainId" INTEGER NOT NULL,
    "contractAddress" TEXT NOT NULL,
    "tokenId" TEXT NOT NULL,
    "syncedFromBlock" INTEGER NOT NULL,
    "lastSyncedBlock" INTEGER NOT NULL,
    "eventsJson" TEXT NOT NULL DEFAULT '[]',
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PermissionCursor_pkey" PRIMARY KEY ("key")
);
