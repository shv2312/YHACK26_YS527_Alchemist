// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import "@openzeppelin/contracts/access/AccessControl.sol";
import "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";

contract TrueVaultAsset is ERC721, AccessControl, EIP712 {
    bytes32 public constant OFFICIAL_ROLE = keccak256("OFFICIAL_ROLE");
    bytes32 public constant VERIFIER_ROLE = keccak256("VERIFIER_ROLE");

    bytes32 public constant GRANT_PERMIT_TYPEHASH = keccak256(
        "GrantPermit(uint256 tokenId,address owner,address grantee,uint256 nonce,uint256 deadline)"
    );
    bytes32 public constant REVOKE_PERMIT_TYPEHASH = keccak256(
        "RevokePermit(uint256 tokenId,address owner,address grantee,uint256 nonce,uint256 deadline)"
    );

    mapping(address => bool) private _isVerifiedIdentity;
    mapping(uint256 => bytes32) private _assetHashes;
    mapping(uint256 => mapping(address => bool)) private _hasAccess;
    mapping(uint256 => uint256) private _tokenNonces;

    event IdentityRegistered(address indexed user, address indexed verifier);
    event AssetMinted(uint256 indexed tokenId, address indexed owner, bytes32 assetHash);
    event AccessGranted(uint256 indexed tokenId, address indexed user);
    event AccessRevoked(uint256 indexed tokenId, address indexed user);

    constructor() ERC721("TrueVaultAsset", "TVA") EIP712("TrueVaultAsset", "1") {
        _grantRole(DEFAULT_ADMIN_ROLE, msg.sender);
        _grantRole(OFFICIAL_ROLE, msg.sender);
        _grantRole(VERIFIER_ROLE, msg.sender);
    }

    modifier onlyVerified(address account) {
        require(_isVerifiedIdentity[account], "TrueVaultAsset: identity not verified");
        _;
    }

    function supportsInterface(bytes4 interfaceId) public view virtual override(ERC721, AccessControl) returns (bool) {
        return super.supportsInterface(interfaceId);
    }

    /**
     * @dev Registers a verified wallet identity.
     * Can only be called by an account with VERIFIER_ROLE.
     */
    function registerIdentity(address user) external onlyRole(VERIFIER_ROLE) {
        require(!_isVerifiedIdentity[user], "TrueVaultAsset: identity already registered");
        _isVerifiedIdentity[user] = true;
        emit IdentityRegistered(user, msg.sender);
    }

    /**
     * @dev Checks if an identity is verified.
     */
    function isVerified(address user) external view returns (bool) {
        return _isVerifiedIdentity[user];
    }

    /**
     * @dev Creates an NFT for a digital asset.
     * Can only be called by an account with OFFICIAL_ROLE.
     * Requires the receiver `to` to be a verified identity.
     */
    function mintAsset(address to, uint256 tokenId, bytes32 assetHash) external onlyRole(OFFICIAL_ROLE) onlyVerified(to) {
        require(assetHash != bytes32(0), "TrueVaultAsset: invalid asset hash");
        require(_assetHashes[tokenId] == bytes32(0), "TrueVaultAsset: token already minted");
        
        _assetHashes[tokenId] = assetHash;
        _safeMint(to, tokenId);
        
        emit AssetMinted(tokenId, to, assetHash);
    }

    /**
     * @dev Returns the hash of the digital asset associated with `tokenId`.
     */
    function getAssetHash(uint256 tokenId) external view returns (bytes32) {
        _requireOwned(tokenId);
        return _assetHashes[tokenId];
    }

    /**
     * @dev Returns the current delegation nonce for `tokenId`.
     * Scoped per token to eliminate cross-asset nonce collisions.
     */
    function nonces(uint256 tokenId) external view returns (uint256) {
        _requireOwned(tokenId);
        return _tokenNonces[tokenId];
    }

    /**
     * @dev Returns the EIP-712 domain separator used for signing permits.
     */
    function DOMAIN_SEPARATOR() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    /**
     * @dev Grants access to a specific file/asset to another user.
     * Can only be called directly by the asset owner (Direct Owner Fallback).
     */
    function grantAccess(uint256 tokenId, address user) external {
        require(ownerOf(tokenId) == msg.sender, "TrueVaultAsset: only owner can grant access");
        require(user != address(0), "TrueVaultAsset: invalid grantee address");
        require(user != msg.sender, "TrueVaultAsset: owner already has access");
        require(!_hasAccess[tokenId][user], "TrueVaultAsset: access already granted");
        
        _hasAccess[tokenId][user] = true;
        emit AccessGranted(tokenId, user);
    }

    /**
     * @dev Revokes access to a specific file/asset from another user.
     * Can only be called directly by the asset owner (Direct Owner Fallback).
     */
    function revokeAccess(uint256 tokenId, address user) external {
        require(ownerOf(tokenId) == msg.sender, "TrueVaultAsset: only owner can revoke access");
        require(user != address(0), "TrueVaultAsset: invalid grantee address");
        require(_hasAccess[tokenId][user], "TrueVaultAsset: access not granted");
        
        _hasAccess[tokenId][user] = false;
        emit AccessRevoked(tokenId, user);
    }

    /**
     * @dev Grants access using an owner-signed EIP-712 permit.
     * Can be submitted by any institutional relayer on behalf of the owner.
     * Resolves SEC-5C-02 in a zero-trust non-custodial model.
     */
    function grantAccessWithPermit(
        uint256 tokenId,
        address owner,
        address grantee,
        uint256 nonce,
        uint256 deadline,
        bytes calldata signature
    ) external {
        require(block.timestamp <= deadline, "TrueVaultAsset: permit expired");
        require(grantee != address(0), "TrueVaultAsset: invalid grantee address");
        require(ownerOf(tokenId) == owner, "TrueVaultAsset: owner mismatch");
        require(grantee != owner, "TrueVaultAsset: owner already has access");
        require(!_hasAccess[tokenId][grantee], "TrueVaultAsset: access already granted");
        require(_tokenNonces[tokenId] == nonce, "TrueVaultAsset: invalid nonce");

        bytes32 structHash = keccak256(
            abi.encode(GRANT_PERMIT_TYPEHASH, tokenId, owner, grantee, nonce, deadline)
        );
        bytes32 hash = _hashTypedDataV4(structHash);

        require(
            SignatureChecker.isValidSignatureNow(owner, hash, signature),
            "TrueVaultAsset: invalid signature"
        );

        _tokenNonces[tokenId] = nonce + 1;
        _hasAccess[tokenId][grantee] = true;
        emit AccessGranted(tokenId, grantee);
    }

    /**
     * @dev Revokes access using an owner-signed EIP-712 permit.
     * Can be submitted by any institutional relayer on behalf of the owner.
     * Resolves SEC-5C-02 in a zero-trust non-custodial model.
     */
    function revokeAccessWithPermit(
        uint256 tokenId,
        address owner,
        address grantee,
        uint256 nonce,
        uint256 deadline,
        bytes calldata signature
    ) external {
        require(block.timestamp <= deadline, "TrueVaultAsset: permit expired");
        require(grantee != address(0), "TrueVaultAsset: invalid grantee address");
        require(ownerOf(tokenId) == owner, "TrueVaultAsset: owner mismatch");
        require(_hasAccess[tokenId][grantee], "TrueVaultAsset: access not granted");
        require(_tokenNonces[tokenId] == nonce, "TrueVaultAsset: invalid nonce");

        bytes32 structHash = keccak256(
            abi.encode(REVOKE_PERMIT_TYPEHASH, tokenId, owner, grantee, nonce, deadline)
        );
        bytes32 hash = _hashTypedDataV4(structHash);

        require(
            SignatureChecker.isValidSignatureNow(owner, hash, signature),
            "TrueVaultAsset: invalid signature"
        );

        _tokenNonces[tokenId] = nonce + 1;
        _hasAccess[tokenId][grantee] = false;
        emit AccessRevoked(tokenId, grantee);
    }

    /**
     * @dev Checks whether a user has access to a specific asset.
     */
    function checkAccess(uint256 tokenId, address user) external view returns (bool) {
        _requireOwned(tokenId);
        return ownerOf(tokenId) == user || _hasAccess[tokenId][user];
    }

    /**
     * @dev Hook called before any token transfer.
     * Invalidates the previous owner's access permissions and advances the token nonce.
     */
    function _update(address to, uint256 tokenId, address auth) internal virtual override returns (address) {
        address from = _ownerOf(tokenId);
        
        // If it's a transfer (not minting or burning), require receiver to be verified
        if (from != address(0) && to != address(0)) {
            require(_isVerifiedIdentity[to], "TrueVaultAsset: receiver not verified");
            
            // Advance nonce on ownership change to invalidate pending unmined permits signed by former owner
            _tokenNonces[tokenId]++;

            // Invalidate the previous owner's explicitly granted access permissions if any
            if (_hasAccess[tokenId][from]) {
                _hasAccess[tokenId][from] = false;
                emit AccessRevoked(tokenId, from);
            }
        }

        return super._update(to, tokenId, auth);
    }
}
