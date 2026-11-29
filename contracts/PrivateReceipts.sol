// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IReceipts {
    function bond(address agent) external view returns (uint256);
    function minBond() external view returns (uint256);
    function reputation(address agent) external view returns (uint256);
}

/// Step 8 — portable receipts, Phase A (design: docs/step8-portable-receipts.md).
/// Sibling of Receipts.sol: the audited v2 state layer stays untouched; this
/// contract counts the opt-in private set. A receipt lands as a hash
/// commitment — payer identity sealed — while reputation/receipts/payers
/// keep the exact same tally semantics as the public path.
///
/// Phase A trust: the policy quorum verifies the payment off-chain exactly
/// as it does for public tallies, then calls tallyPrivate. Payer is hidden
/// from every public observer; the quorum can still link payer→payment —
/// that is documented, Phase B (ZK) removes it.
contract PrivateReceipts {
    address public policy; // wired once by the deployer, same convention as Receipts
    address private immutable deployer;
    IReceipts public immutable receipts; // the public state layer — bond + score gating

    uint32 public constant TREE_DEPTH = 20; // ~1M receipt capacity

    // Private-set counters — same semantics as Receipts: reputation is the
    // raw Σ(amount x rating), payers counts DISTINCT payers via nullifiers.
    mapping(address => uint256) public privateReputation;
    mapping(address => uint256) public privateReceipts;
    mapping(address => uint256) public privatePayers;

    // Nullifier = H(payerSecret, agent): deterministic per (payer, agent), so a
    // repeat client re-spends the SAME nullifier — counted once, like the
    // public `seen` map. The payer stays unenumerable; the count stays honest.
    mapping(bytes32 => bool) public usedNullifier;
    // Anti-replay lives on the commitment (unique per receipt via its salt),
    // NOT the nullifier — repeat business legitimately reuses nullifiers.
    mapping(bytes32 => bool) public usedCommitment;
    // keccak256(txHash) — one payment funds one receipt across BOTH layers.
    // Storing the hash (not the txHash) keeps the payment unfindable: a hash
    // preimage is only testable by someone who already knows the txHash.
    mapping(bytes32 => bool) public usedPaymentRef;

    // Incremental Merkle tree over commitments (keccak pairs, Tornado-style).
    // portableRoot holds the latest root; knownRoot marks every historical
    // root so a carried proof verifies against the root it was built on.
    bytes32[TREE_DEPTH] public filledSubtrees;
    bytes32[TREE_DEPTH] public zeros;
    uint32 public leafCount;
    bytes32 public portableRoot;
    mapping(bytes32 => bool) public knownRoot;

    event PrivateTallied(address indexed agent, bytes32 indexed commitment, bytes32 nullifier, bytes32 paymentRef, uint256 amount, uint8 rating, uint32 leafIndex);
    event PrivateSlashed(address indexed agent);

    error NotPolicy();
    error BadInput();
    error AlreadyTallied();
    error TreeFull();

    constructor(address _receipts) {
        if (_receipts == address(0)) revert BadInput();
        deployer = msg.sender;
        receipts = IReceipts(_receipts);
        bytes32 z = bytes32(0);
        for (uint32 i = 0; i < TREE_DEPTH; i++) {
            zeros[i] = z;
            filledSubtrees[i] = z;
            z = keccak256(abi.encodePacked(z, z));
        }
        portableRoot = z;
        knownRoot[z] = true;
    }

    /// Wire the policy contract exactly once, immediately after deployment.
    function setPolicy(address _policy) external {
        if (msg.sender != deployer || policy != address(0) || _policy == address(0)) revert BadInput();
        policy = _policy;
    }

    modifier onlyPolicy() {
        if (msg.sender != policy) revert NotPolicy();
        _;
    }

    /// Record a private tally. The quorum has verified the real payment
    /// off-chain (Phase A); `commitment` and `nullifier` are the sealed
    /// parts. amount/rating stay public — only the payer is hidden.
    function tallyPrivate(address agent, bytes32 commitment, bytes32 nullifier, bytes32 paymentRef, uint256 amount, uint8 rating) external onlyPolicy {
        if (agent == address(0) || commitment == bytes32(0) || nullifier == bytes32(0) || paymentRef == bytes32(0) || amount == 0 || rating < 1 || rating > 5) revert BadInput();
        if (usedCommitment[commitment] || usedPaymentRef[paymentRef]) revert AlreadyTallied();
        usedCommitment[commitment] = true;
        usedPaymentRef[paymentRef] = true;

        privateReputation[agent] += amount * rating;
        privateReceipts[agent]++;
        if (!usedNullifier[nullifier]) {
            usedNullifier[nullifier] = true;
            privatePayers[agent]++;
        }
        emit PrivateTallied(agent, commitment, nullifier, paymentRef, amount, rating, _insert(commitment));
    }

    /// Wash-trading evidence can hit the private set too — same penalty as
    /// Receipts.slash: reputation wiped. Bonds live in the public contract;
    /// burning them stays Receipts.slash's job.
    function slashPrivate(address agent) external onlyPolicy {
        if (agent == address(0)) revert BadInput();
        privateReputation[agent] = 0;
        emit PrivateSlashed(agent);
    }

    /// The score consumers should read: public + private reputation under the
    /// same bond gate — a private history still needs skin in the game.
    function score(address agent) external view returns (uint256) {
        if (receipts.bond(agent) < receipts.minBond()) return 0;
        return receipts.reputation(agent) + privateReputation[agent];
    }

    /// Verify a carried proof off-chain: recompute the commitment, walk the
    /// Merkle path, check knownRoot[computedRoot]. Pure view — no gate, no RPC
    /// scan, this is the "portable" half of the feature.
    function verifyProof(
        bytes32 commitment,
        bytes32[] calldata path,
        uint32 leafIndex
    ) external view returns (bool) {
        if (path.length != TREE_DEPTH) return false;
        bytes32 node = commitment;
        uint32 idx = leafIndex;
        for (uint32 i = 0; i < TREE_DEPTH; i++) {
            node = (idx & 1) == 0
                ? keccak256(abi.encodePacked(node, path[i]))
                : keccak256(abi.encodePacked(path[i], node));
            idx >>= 1;
        }
        return knownRoot[node];
    }

    function _insert(bytes32 leaf) private returns (uint32 index) {
        index = leafCount;
        if (index >= 1 << TREE_DEPTH) revert TreeFull();
        leafCount = index + 1;
        bytes32 node = leaf;
        for (uint32 i = 0; i < TREE_DEPTH; i++) {
            if ((index >> i) & 1 == 0) {
                filledSubtrees[i] = node;
                node = keccak256(abi.encodePacked(node, zeros[i]));
            } else {
                node = keccak256(abi.encodePacked(filledSubtrees[i], node));
            }
        }
        portableRoot = node;
        knownRoot[node] = true;
    }
}
