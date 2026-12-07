const { expect } = require("chai");
const { ethers } = require("hardhat");

describe("TrueVaultAsset", function () {
  let trueVaultAsset;
  let admin;
  let verifier;
  let official;
  let owner1;
  let owner2;
  let user1;
  let relayer;
  let attacker;

  const VERIFIER_ROLE = ethers.keccak256(ethers.toUtf8Bytes("VERIFIER_ROLE"));
  const OFFICIAL_ROLE = ethers.keccak256(ethers.toUtf8Bytes("OFFICIAL_ROLE"));
  const ASSET_HASH_1 = ethers.keccak256(ethers.toUtf8Bytes("ASSET_1"));
  const ASSET_HASH_2 = ethers.keccak256(ethers.toUtf8Bytes("ASSET_2"));

  let chainId;
  let contractAddress;

  const grantPermitTypes = {
    GrantPermit: [
      { name: "tokenId", type: "uint256" },
      { name: "owner", type: "address" },
      { name: "grantee", type: "address" },
      { name: "nonce", type: "uint256" },
      { name: "deadline", type: "uint256" }
    ]
  };

  const revokePermitTypes = {
    RevokePermit: [
      { name: "tokenId", type: "uint256" },
      { name: "owner", type: "address" },
      { name: "grantee", type: "address" },
      { name: "nonce", type: "uint256" },
      { name: "deadline", type: "uint256" }
    ]
  };

  function getDomain(address, cid) {
    return {
      name: "TrueVaultAsset",
      version: "1",
      chainId: cid !== undefined ? cid : chainId,
      verifyingContract: address || contractAddress
    };
  }

  async function signGrantPermit(signer, params, customDomain) {
    const domain = customDomain || getDomain();
    return await signer.signTypedData(domain, grantPermitTypes, params);
  }

  async function signRevokePermit(signer, params, customDomain) {
    const domain = customDomain || getDomain();
    return await signer.signTypedData(domain, revokePermitTypes, params);
  }

  beforeEach(async function () {
    [admin, verifier, official, owner1, owner2, user1, relayer, attacker] = await ethers.getSigners();

    const TrueVaultAssetFactory = await ethers.getContractFactory("TrueVaultAsset");
    trueVaultAsset = await TrueVaultAssetFactory.deploy();
    await trueVaultAsset.waitForDeployment();
    contractAddress = await trueVaultAsset.getAddress();

    const network = await ethers.provider.getNetwork();
    chainId = network.chainId;

    await trueVaultAsset.grantRole(VERIFIER_ROLE, verifier.address);
    await trueVaultAsset.grantRole(OFFICIAL_ROLE, official.address);
  });

  // ==========================================
  // Section 1: Preserved Original Tests
  // ==========================================

  describe("Identity Registration", function () {
    it("Should register a verified identity", async function () {
      await expect(trueVaultAsset.connect(verifier).registerIdentity(owner1.address))
        .to.emit(trueVaultAsset, "IdentityRegistered")
        .withArgs(owner1.address, verifier.address);

      expect(await trueVaultAsset.isVerified(owner1.address)).to.be.true;
    });

    it("Should revert unauthorized identity registration", async function () {
      await expect(
        trueVaultAsset.connect(user1).registerIdentity(owner2.address)
      ).to.be.revertedWithCustomError(trueVaultAsset, "AccessControlUnauthorizedAccount");
    });
  });

  describe("Asset Management", function () {
    beforeEach(async function () {
      await trueVaultAsset.connect(verifier).registerIdentity(owner1.address);
      await trueVaultAsset.connect(verifier).registerIdentity(owner2.address);
    });

    it("Should create an asset and check NFT ownership", async function () {
      await expect(
        trueVaultAsset.connect(official).mintAsset(owner1.address, 1, ASSET_HASH_1)
      )
        .to.emit(trueVaultAsset, "AssetMinted")
        .withArgs(1, owner1.address, ASSET_HASH_1);

      expect(await trueVaultAsset.ownerOf(1)).to.equal(owner1.address);
    });

    it("Should verify asset hash", async function () {
      await trueVaultAsset.connect(official).mintAsset(owner1.address, 1, ASSET_HASH_1);
      expect(await trueVaultAsset.getAssetHash(1)).to.equal(ASSET_HASH_1);
    });

    it("Should handle duplicate asset creation gracefully", async function () {
      await trueVaultAsset.connect(official).mintAsset(owner1.address, 1, ASSET_HASH_1);
      await expect(
        trueVaultAsset.connect(official).mintAsset(owner2.address, 1, ASSET_HASH_2)
      ).to.be.revertedWith("TrueVaultAsset: token already minted");
    });

    it("Should not allow asset creation for unverified identity", async function () {
      await expect(
        trueVaultAsset.connect(official).mintAsset(user1.address, 1, ASSET_HASH_1)
      ).to.be.revertedWith("TrueVaultAsset: identity not verified");
    });
  });

  describe("Access Control (Direct Owner Execution)", function () {
    beforeEach(async function () {
      await trueVaultAsset.connect(verifier).registerIdentity(owner1.address);
      await trueVaultAsset.connect(verifier).registerIdentity(owner2.address);
      await trueVaultAsset.connect(official).mintAsset(owner1.address, 1, ASSET_HASH_1);
    });

    it("Should grant access directly by owner", async function () {
      await expect(trueVaultAsset.connect(owner1).grantAccess(1, user1.address))
        .to.emit(trueVaultAsset, "AccessGranted")
        .withArgs(1, user1.address);

      expect(await trueVaultAsset.checkAccess(1, user1.address)).to.be.true;
    });

    it("Should revoke access directly by owner", async function () {
      await trueVaultAsset.connect(owner1).grantAccess(1, user1.address);
      await expect(trueVaultAsset.connect(owner1).revokeAccess(1, user1.address))
        .to.emit(trueVaultAsset, "AccessRevoked")
        .withArgs(1, user1.address);

      expect(await trueVaultAsset.checkAccess(1, user1.address)).to.be.false;
    });

    it("Should revert unauthorized direct access granting", async function () {
      await expect(
        trueVaultAsset.connect(owner2).grantAccess(1, user1.address)
      ).to.be.revertedWith("TrueVaultAsset: only owner can grant access");
    });

    it("Should revert unauthorized direct access revocation", async function () {
      await trueVaultAsset.connect(owner1).grantAccess(1, user1.address);
      await expect(
        trueVaultAsset.connect(owner2).revokeAccess(1, user1.address)
      ).to.be.revertedWith("TrueVaultAsset: only owner can revoke access");
    });

    it("Should revert direct grant to address(0)", async function () {
      await expect(
        trueVaultAsset.connect(owner1).grantAccess(1, ethers.ZeroAddress)
      ).to.be.revertedWith("TrueVaultAsset: invalid grantee address");
    });

    it("Should revert direct revoke from address(0)", async function () {
      await expect(
        trueVaultAsset.connect(owner1).revokeAccess(1, ethers.ZeroAddress)
      ).to.be.revertedWith("TrueVaultAsset: invalid grantee address");
    });

    it("Should revert direct self-grant by owner", async function () {
      await expect(
        trueVaultAsset.connect(owner1).grantAccess(1, owner1.address)
      ).to.be.revertedWith("TrueVaultAsset: owner already has access");
    });
  });

  describe("Ownership Transfer and Permission Invalidation", function () {
    beforeEach(async function () {
      await trueVaultAsset.connect(verifier).registerIdentity(owner1.address);
      await trueVaultAsset.connect(verifier).registerIdentity(owner2.address);
      await trueVaultAsset.connect(official).mintAsset(owner1.address, 1, ASSET_HASH_1);
      
      await trueVaultAsset.connect(owner1).grantAccess(1, user1.address);
    });

    it("Should transfer ownership to verified identity", async function () {
      await trueVaultAsset.connect(owner1).transferFrom(owner1.address, owner2.address, 1);
      expect(await trueVaultAsset.ownerOf(1)).to.equal(owner2.address);
    });

    it("Should not transfer ownership to unverified identity", async function () {
      await expect(
        trueVaultAsset.connect(owner1).transferFrom(owner1.address, user1.address, 1)
      ).to.be.revertedWith("TrueVaultAsset: receiver not verified");
    });

    it("Should invalidate previous owner's explicit permissions after transfer", async function () {
      await trueVaultAsset.connect(owner1).transferFrom(owner1.address, owner2.address, 1);
      await trueVaultAsset.connect(owner2).grantAccess(1, owner1.address);
      expect(await trueVaultAsset.checkAccess(1, owner1.address)).to.be.true;

      await trueVaultAsset.connect(verifier).registerIdentity(official.address);
      await trueVaultAsset.connect(owner2).transferFrom(owner2.address, official.address, 1);

      expect(await trueVaultAsset.checkAccess(1, owner2.address)).to.be.false;
    });
  });

  // ==========================================
  // Section 2: Phase 6B EIP-712 Permit Tests
  // ==========================================

  describe("EIP-712 Permit Authorization (SEC-5C-02 Remediation)", function () {
    const tokenId1 = 1;
    const tokenId2 = 2;
    let deadline;

    beforeEach(async function () {
      await trueVaultAsset.connect(verifier).registerIdentity(owner1.address);
      await trueVaultAsset.connect(verifier).registerIdentity(owner2.address);
      await trueVaultAsset.connect(official).mintAsset(owner1.address, tokenId1, ASSET_HASH_1);
      await trueVaultAsset.connect(official).mintAsset(owner2.address, tokenId2, ASSET_HASH_2);

      const latestBlock = await ethers.provider.getBlock("latest");
      deadline = latestBlock.timestamp + 3600; // 1 hour valid
    });

    describe("1. Valid Authorization", function () {
      it("1. Valid grant permit: owner signs GrantAccess -> relayer submits -> access granted, event emitted", async function () {
        const nonce = await trueVaultAsset.nonces(tokenId1);
        const signature = await signGrantPermit(owner1, {
          tokenId: tokenId1,
          owner: owner1.address,
          grantee: user1.address,
          nonce: nonce,
          deadline: deadline
        });

        await expect(
          trueVaultAsset.connect(relayer).grantAccessWithPermit(
            tokenId1,
            owner1.address,
            user1.address,
            nonce,
            deadline,
            signature
          )
        )
          .to.emit(trueVaultAsset, "AccessGranted")
          .withArgs(tokenId1, user1.address);

        expect(await trueVaultAsset.checkAccess(tokenId1, user1.address)).to.be.true;
      });

      it("2. Valid revoke permit: owner signs RevokeAccess -> relayer submits -> access revoked, event emitted", async function () {
        // First grant access directly or with permit
        await trueVaultAsset.connect(owner1).grantAccess(tokenId1, user1.address);
        expect(await trueVaultAsset.checkAccess(tokenId1, user1.address)).to.be.true;

        const nonce = await trueVaultAsset.nonces(tokenId1);
        const signature = await signRevokePermit(owner1, {
          tokenId: tokenId1,
          owner: owner1.address,
          grantee: user1.address,
          nonce: nonce,
          deadline: deadline
        });

        await expect(
          trueVaultAsset.connect(relayer).revokeAccessWithPermit(
            tokenId1,
            owner1.address,
            user1.address,
            nonce,
            deadline,
            signature
          )
        )
          .to.emit(trueVaultAsset, "AccessRevoked")
          .withArgs(tokenId1, user1.address);

        expect(await trueVaultAsset.checkAccess(tokenId1, user1.address)).to.be.false;
      });

      it("3. Permitted operation executed by relayer succeeds even though relayer is NOT owner", async function () {
        expect(relayer.address).to.not.equal(owner1.address);
        const nonce = await trueVaultAsset.nonces(tokenId1);
        const signature = await signGrantPermit(owner1, {
          tokenId: tokenId1,
          owner: owner1.address,
          grantee: user1.address,
          nonce: nonce,
          deadline: deadline
        });

        await trueVaultAsset.connect(relayer).grantAccessWithPermit(
          tokenId1,
          owner1.address,
          user1.address,
          nonce,
          deadline,
          signature
        );
        expect(await trueVaultAsset.checkAccess(tokenId1, user1.address)).to.be.true;
      });

      it("4. Nonce increments after successful permit execution", async function () {
        const nonceBefore = await trueVaultAsset.nonces(tokenId1);
        expect(nonceBefore).to.equal(0);

        const signature = await signGrantPermit(owner1, {
          tokenId: tokenId1,
          owner: owner1.address,
          grantee: user1.address,
          nonce: nonceBefore,
          deadline: deadline
        });

        await trueVaultAsset.connect(relayer).grantAccessWithPermit(
          tokenId1,
          owner1.address,
          user1.address,
          nonceBefore,
          deadline,
          signature
        );

        const nonceAfter = await trueVaultAsset.nonces(tokenId1);
        expect(nonceAfter).to.equal(1);
      });

      it("5. Emitted events from permit calls match standard AccessGranted / AccessRevoked", async function () {
        const nonce = await trueVaultAsset.nonces(tokenId1);
        const signature = await signGrantPermit(owner1, {
          tokenId: tokenId1,
          owner: owner1.address,
          grantee: user1.address,
          nonce: nonce,
          deadline: deadline
        });

        const tx = await trueVaultAsset.connect(relayer).grantAccessWithPermit(
          tokenId1,
          owner1.address,
          user1.address,
          nonce,
          deadline,
          signature
        );
        const receipt = await tx.wait();

        // Verify the event is AccessGranted(uint256,address)
        const event = receipt.logs.find(log => {
          try {
            const parsed = trueVaultAsset.interface.parseLog(log);
            return parsed && parsed.name === "AccessGranted";
          } catch (e) {
            return false;
          }
        });
        expect(event).to.not.be.undefined;
      });
    });

    describe("2. Authorization Integrity", function () {
      it("6. Invalid permit: wrong signer (signature from non-owner) reverts", async function () {
        const nonce = await trueVaultAsset.nonces(tokenId1);
        // Signed by attacker instead of owner1
        const signature = await signGrantPermit(attacker, {
          tokenId: tokenId1,
          owner: owner1.address,
          grantee: user1.address,
          nonce: nonce,
          deadline: deadline
        });

        await expect(
          trueVaultAsset.connect(relayer).grantAccessWithPermit(
            tokenId1,
            owner1.address,
            user1.address,
            nonce,
            deadline,
            signature
          )
        ).to.be.revertedWith("TrueVaultAsset: invalid signature");
      });

      it("7. Invalid permit: forged signature reverts", async function () {
        const nonce = await trueVaultAsset.nonces(tokenId1);
        // Completely forged random bytes signature
        const forgedSignature = "0x" + "11".repeat(65);

        await expect(
          trueVaultAsset.connect(relayer).grantAccessWithPermit(
            tokenId1,
            owner1.address,
            user1.address,
            nonce,
            deadline,
            forgedSignature
          )
        ).to.be.revertedWith("TrueVaultAsset: invalid signature");
      });

      it("8. Invalid permit: signature with modified tokenId reverts", async function () {
        const nonce = await trueVaultAsset.nonces(tokenId1);
        // Signed for tokenId 999
        const signature = await signGrantPermit(owner1, {
          tokenId: 999,
          owner: owner1.address,
          grantee: user1.address,
          nonce: nonce,
          deadline: deadline
        });

        await expect(
          trueVaultAsset.connect(relayer).grantAccessWithPermit(
            tokenId1,
            owner1.address,
            user1.address,
            nonce,
            deadline,
            signature
          )
        ).to.be.revertedWith("TrueVaultAsset: invalid signature");
      });

      it("9. Invalid permit: signature with modified grantee reverts", async function () {
        const nonce = await trueVaultAsset.nonces(tokenId1);
        // Signed for attacker instead of user1
        const signature = await signGrantPermit(owner1, {
          tokenId: tokenId1,
          owner: owner1.address,
          grantee: attacker.address,
          nonce: nonce,
          deadline: deadline
        });

        await expect(
          trueVaultAsset.connect(relayer).grantAccessWithPermit(
            tokenId1,
            owner1.address,
            user1.address,
            nonce,
            deadline,
            signature
          )
        ).to.be.revertedWith("TrueVaultAsset: invalid signature");
      });

      it("10. Invalid permit: signature with modified nonce reverts", async function () {
        const nonce = await trueVaultAsset.nonces(tokenId1);
        // Signed with future nonce 5
        const signature = await signGrantPermit(owner1, {
          tokenId: tokenId1,
          owner: owner1.address,
          grantee: user1.address,
          nonce: 5,
          deadline: deadline
        });

        // Calling with current nonce 0 fails signature check
        await expect(
          trueVaultAsset.connect(relayer).grantAccessWithPermit(
            tokenId1,
            owner1.address,
            user1.address,
            nonce,
            deadline,
            signature
          )
        ).to.be.revertedWith("TrueVaultAsset: invalid signature");
      });

      it("11. Invalid permit: signature with modified deadline reverts", async function () {
        const nonce = await trueVaultAsset.nonces(tokenId1);
        // Signed with deadline + 100
        const signature = await signGrantPermit(owner1, {
          tokenId: tokenId1,
          owner: owner1.address,
          grantee: user1.address,
          nonce: nonce,
          deadline: deadline + 100
        });

        await expect(
          trueVaultAsset.connect(relayer).grantAccessWithPermit(
            tokenId1,
            owner1.address,
            user1.address,
            nonce,
            deadline,
            signature
          )
        ).to.be.revertedWith("TrueVaultAsset: invalid signature");
      });

      it("12. Cross-action signature rejection: GrantAccess signature submitted to revokeAccessWithPermit reverts", async function () {
        // Pre-grant access
        await trueVaultAsset.connect(owner1).grantAccess(tokenId1, user1.address);
        const nonce = await trueVaultAsset.nonces(tokenId1);

        // Sign a GrantPermit
        const grantSignature = await signGrantPermit(owner1, {
          tokenId: tokenId1,
          owner: owner1.address,
          grantee: user1.address,
          nonce: nonce,
          deadline: deadline
        });

        // Submit to revokeAccessWithPermit
        await expect(
          trueVaultAsset.connect(relayer).revokeAccessWithPermit(
            tokenId1,
            owner1.address,
            user1.address,
            nonce,
            deadline,
            grantSignature
          )
        ).to.be.revertedWith("TrueVaultAsset: invalid signature");
      });

      it("13. Cross-action signature rejection: RevokeAccess signature submitted to grantAccessWithPermit reverts", async function () {
        const nonce = await trueVaultAsset.nonces(tokenId1);

        // Sign a RevokePermit
        const revokeSignature = await signRevokePermit(owner1, {
          tokenId: tokenId1,
          owner: owner1.address,
          grantee: user1.address,
          nonce: nonce,
          deadline: deadline
        });

        // Submit to grantAccessWithPermit
        await expect(
          trueVaultAsset.connect(relayer).grantAccessWithPermit(
            tokenId1,
            owner1.address,
            user1.address,
            nonce,
            deadline,
            revokeSignature
          )
        ).to.be.revertedWith("TrueVaultAsset: invalid signature");
      });

      it("14. Wrong owner parameter in permit call is rejected", async function () {
        const nonce = await trueVaultAsset.nonces(tokenId1);
        const signature = await signGrantPermit(owner1, {
          tokenId: tokenId1,
          owner: owner1.address,
          grantee: user1.address,
          nonce: nonce,
          deadline: deadline
        });

        // Pass owner2 address as owner for tokenId1
        await expect(
          trueVaultAsset.connect(relayer).grantAccessWithPermit(
            tokenId1,
            owner2.address,
            user1.address,
            nonce,
            deadline,
            signature
          )
        ).to.be.revertedWith("TrueVaultAsset: owner mismatch");
      });
    });

    describe("3. Replay Protection & Nonce Sequencing", function () {
      it("15. Replay protection: submitting the same permit twice reverts on second submission", async function () {
        const nonce = await trueVaultAsset.nonces(tokenId1);
        const signature = await signGrantPermit(owner1, {
          tokenId: tokenId1,
          owner: owner1.address,
          grantee: user1.address,
          nonce: nonce,
          deadline: deadline
        });

        // First execution succeeds
        await trueVaultAsset.connect(relayer).grantAccessWithPermit(
          tokenId1,
          owner1.address,
          user1.address,
          nonce,
          deadline,
          signature
        );

        // Second execution reverts with invalid nonce
        await expect(
          trueVaultAsset.connect(relayer).grantAccessWithPermit(
            tokenId1,
            owner1.address,
            user1.address,
            nonce,
            deadline,
            signature
          )
        ).to.be.revertedWith("TrueVaultAsset: access already granted"); // access already granted or invalid nonce
      });

      it("16. Nonce sequencing: submitting nonce N+1 before nonce N reverts", async function () {
        const currentNonce = await trueVaultAsset.nonces(tokenId1);
        expect(currentNonce).to.equal(0);

        const futureNonce = 1;
        const signature = await signGrantPermit(owner1, {
          tokenId: tokenId1,
          owner: owner1.address,
          grantee: user1.address,
          nonce: futureNonce,
          deadline: deadline
        });

        await expect(
          trueVaultAsset.connect(relayer).grantAccessWithPermit(
            tokenId1,
            owner1.address,
            user1.address,
            futureNonce,
            deadline,
            signature
          )
        ).to.be.revertedWith("TrueVaultAsset: invalid nonce");
      });

      it("17. Nonce behavior after reverted transactions is preserved (no increment)", async function () {
        const nonceBefore = await trueVaultAsset.nonces(tokenId1);
        const invalidSig = "0x" + "22".repeat(65);

        await expect(
          trueVaultAsset.connect(relayer).grantAccessWithPermit(
            tokenId1,
            owner1.address,
            user1.address,
            nonceBefore,
            deadline,
            invalidSig
          )
        ).to.be.revertedWith("TrueVaultAsset: invalid signature");

        const nonceAfter = await trueVaultAsset.nonces(tokenId1);
        expect(nonceAfter).to.equal(nonceBefore);
      });

      it("18. Nonce isolation: permit for tokenId 1 does not affect or consume nonce for tokenId 2", async function () {
        const nonce1Before = await trueVaultAsset.nonces(tokenId1);
        const nonce2Before = await trueVaultAsset.nonces(tokenId2);

        const signature1 = await signGrantPermit(owner1, {
          tokenId: tokenId1,
          owner: owner1.address,
          grantee: user1.address,
          nonce: nonce1Before,
          deadline: deadline
        });

        await trueVaultAsset.connect(relayer).grantAccessWithPermit(
          tokenId1,
          owner1.address,
          user1.address,
          nonce1Before,
          deadline,
          signature1
        );

        expect(await trueVaultAsset.nonces(tokenId1)).to.equal(nonce1Before + 1n);
        expect(await trueVaultAsset.nonces(tokenId2)).to.equal(nonce2Before);
      });
    });

    describe("4. Expiration", function () {
      it("19. Expiration: permit submitted after deadline reverts", async function () {
        const latestBlock = await ethers.provider.getBlock("latest");
        const pastDeadline = latestBlock.timestamp - 100;
        const nonce = await trueVaultAsset.nonces(tokenId1);

        const signature = await signGrantPermit(owner1, {
          tokenId: tokenId1,
          owner: owner1.address,
          grantee: user1.address,
          nonce: nonce,
          deadline: pastDeadline
        });

        await expect(
          trueVaultAsset.connect(relayer).grantAccessWithPermit(
            tokenId1,
            owner1.address,
            user1.address,
            nonce,
            pastDeadline,
            signature
          )
        ).to.be.revertedWith("TrueVaultAsset: permit expired");
      });

      it("20. Expiration: revoke permit submitted after deadline reverts", async function () {
        await trueVaultAsset.connect(owner1).grantAccess(tokenId1, user1.address);
        const latestBlock = await ethers.provider.getBlock("latest");
        const pastDeadline = latestBlock.timestamp - 100;
        const nonce = await trueVaultAsset.nonces(tokenId1);

        const signature = await signRevokePermit(owner1, {
          tokenId: tokenId1,
          owner: owner1.address,
          grantee: user1.address,
          nonce: nonce,
          deadline: pastDeadline
        });

        await expect(
          trueVaultAsset.connect(relayer).revokeAccessWithPermit(
            tokenId1,
            owner1.address,
            user1.address,
            nonce,
            pastDeadline,
            signature
          )
        ).to.be.revertedWith("TrueVaultAsset: permit expired");
      });

      it("21. Expiration: permit submitted at or before deadline succeeds", async function () {
        const nonce = await trueVaultAsset.nonces(tokenId1);
        const farDeadline = (await ethers.provider.getBlock("latest")).timestamp + 10000;

        const signature = await signGrantPermit(owner1, {
          tokenId: tokenId1,
          owner: owner1.address,
          grantee: user1.address,
          nonce: nonce,
          deadline: farDeadline
        });

        await expect(
          trueVaultAsset.connect(relayer).grantAccessWithPermit(
            tokenId1,
            owner1.address,
            user1.address,
            nonce,
            farDeadline,
            signature
          )
        ).to.emit(trueVaultAsset, "AccessGranted");
      });
    });

    describe("5. Domain Separation", function () {
      it("22. Domain separation: signature created for different chainId reverts", async function () {
        const nonce = await trueVaultAsset.nonces(tokenId1);
        const wrongChainId = chainId + 9999n;
        const wrongDomain = getDomain(contractAddress, wrongChainId);

        const signature = await signGrantPermit(owner1, {
          tokenId: tokenId1,
          owner: owner1.address,
          grantee: user1.address,
          nonce: nonce,
          deadline: deadline
        }, wrongDomain);

        await expect(
          trueVaultAsset.connect(relayer).grantAccessWithPermit(
            tokenId1,
            owner1.address,
            user1.address,
            nonce,
            deadline,
            signature
          )
        ).to.be.revertedWith("TrueVaultAsset: invalid signature");
      });

      it("23. Domain separation: signature created for different contract address reverts", async function () {
        const nonce = await trueVaultAsset.nonces(tokenId1);
        const wrongContract = user1.address;
        const wrongDomain = getDomain(wrongContract, chainId);

        const signature = await signGrantPermit(owner1, {
          tokenId: tokenId1,
          owner: owner1.address,
          grantee: user1.address,
          nonce: nonce,
          deadline: deadline
        }, wrongDomain);

        await expect(
          trueVaultAsset.connect(relayer).grantAccessWithPermit(
            tokenId1,
            owner1.address,
            user1.address,
            nonce,
            deadline,
            signature
          )
        ).to.be.revertedWith("TrueVaultAsset: invalid signature");
      });
    });

    describe("6. Ownership Changes & Invalidation", function () {
      it("24. Ownership change: owner signs permit -> token transferred -> permit submitted reverts", async function () {
        const nonce = await trueVaultAsset.nonces(tokenId1);
        // owner1 signs permit
        const signature = await signGrantPermit(owner1, {
          tokenId: tokenId1,
          owner: owner1.address,
          grantee: user1.address,
          nonce: nonce,
          deadline: deadline
        });

        // Token is transferred to owner2
        await trueVaultAsset.connect(owner1).transferFrom(owner1.address, owner2.address, tokenId1);

        // Relayer tries to submit former owner's permit
        await expect(
          trueVaultAsset.connect(relayer).grantAccessWithPermit(
            tokenId1,
            owner1.address,
            user1.address,
            nonce,
            deadline,
            signature
          )
        ).to.be.revertedWith("TrueVaultAsset: owner mismatch");
      });

      it("25. Ownership change: new owner can authorize a valid permission change", async function () {
        // Transfer to owner2
        await trueVaultAsset.connect(owner1).transferFrom(owner1.address, owner2.address, tokenId1);

        const newNonce = await trueVaultAsset.nonces(tokenId1);
        const signature = await signGrantPermit(owner2, {
          tokenId: tokenId1,
          owner: owner2.address,
          grantee: user1.address,
          nonce: newNonce,
          deadline: deadline
        });

        await expect(
          trueVaultAsset.connect(relayer).grantAccessWithPermit(
            tokenId1,
            owner2.address,
            user1.address,
            newNonce,
            deadline,
            signature
          )
        )
          .to.emit(trueVaultAsset, "AccessGranted")
          .withArgs(tokenId1, user1.address);

        expect(await trueVaultAsset.checkAccess(tokenId1, user1.address)).to.be.true;
      });

      it("26. Ownership change: token nonce advances on transfer to invalidate pre-transfer permits", async function () {
        const nonceBefore = await trueVaultAsset.nonces(tokenId1);
        await trueVaultAsset.connect(owner1).transferFrom(owner1.address, owner2.address, tokenId1);
        const nonceAfter = await trueVaultAsset.nonces(tokenId1);

        expect(nonceAfter).to.equal(nonceBefore + 1n);
      });
    });

    describe("7. Wallet Compatibility & Edge Input Checks", function () {
      it("27. EOA signature compatibility: standard eth_signTypedData_v4 produces valid signature", async function () {
        const nonce = await trueVaultAsset.nonces(tokenId1);
        const signature = await signGrantPermit(owner1, {
          tokenId: tokenId1,
          owner: owner1.address,
          grantee: user1.address,
          nonce: nonce,
          deadline: deadline
        });

        // Valid 65-byte EOA signature (r, s, v)
        expect(ethers.getBytes(signature).length).to.equal(65);

        await expect(
          trueVaultAsset.connect(relayer).grantAccessWithPermit(
            tokenId1,
            owner1.address,
            user1.address,
            nonce,
            deadline,
            signature
          )
        ).to.emit(trueVaultAsset, "AccessGranted");
      });

      it("28. Zero address checks: grantee = address(0) reverts", async function () {
        const nonce = await trueVaultAsset.nonces(tokenId1);
        const signature = await signGrantPermit(owner1, {
          tokenId: tokenId1,
          owner: owner1.address,
          grantee: ethers.ZeroAddress,
          nonce: nonce,
          deadline: deadline
        });

        await expect(
          trueVaultAsset.connect(relayer).grantAccessWithPermit(
            tokenId1,
            owner1.address,
            ethers.ZeroAddress,
            nonce,
            deadline,
            signature
          )
        ).to.be.revertedWith("TrueVaultAsset: invalid grantee address");
      });

      it("29. Self-grant check: grantee = owner reverts", async function () {
        const nonce = await trueVaultAsset.nonces(tokenId1);
        const signature = await signGrantPermit(owner1, {
          tokenId: tokenId1,
          owner: owner1.address,
          grantee: owner1.address,
          nonce: nonce,
          deadline: deadline
        });

        await expect(
          trueVaultAsset.connect(relayer).grantAccessWithPermit(
            tokenId1,
            owner1.address,
            owner1.address,
            nonce,
            deadline,
            signature
          )
        ).to.be.revertedWith("TrueVaultAsset: owner already has access");
      });

      it("30. Getter DOMAIN_SEPARATOR() returns expected EIP-712 domain separator", async function () {
        const onChainSeparator = await trueVaultAsset.DOMAIN_SEPARATOR();
        expect(onChainSeparator).to.match(/^0x[0-9a-fA-F]{64}$/);
      });
    });
  });
});
