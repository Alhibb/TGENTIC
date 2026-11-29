// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./Receipts.sol";

/// Step 8 private set — sibling state layer (contracts/PrivateReceipts.sol).
interface IPrivateReceipts {
    function tallyPrivate(address agent, bytes32 commitment, bytes32 nullifier, bytes32 paymentRef, uint256 amount, uint8 rating) external;
    function slashPrivate(address agent) external;
}

/// Minimal ECDSA recovery over EIP-191 signed message hashes, with the
/// standard guards (length, v, s-malleability). No dependencies.
library LibECDSA {
    error BadSignature();

    /// Recover the signer of `digest` (as signed by ethers/viem `signMessage`).
    function recoverSigned(bytes32 digest, bytes calldata sig) internal pure returns (address) {
        if (sig.length != 65) revert BadSignature();
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := calldataload(sig.offset)
            s := calldataload(add(sig.offset, 32))
            v := shr(248, calldataload(add(sig.offset, 64)))
        }
        if (v < 27) v += 27; // accept 0/1 and 27/28 encodings
        if (v != 27 && v != 28) revert BadSignature();
        if (uint256(s) > 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0) revert BadSignature();
        bytes32 signed = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", digest));
        address signer = ecrecover(signed, v, r, s);
        if (signer == address(0)) revert BadSignature();
        return signer;
    }
}

/// Policy layer: who may count (roadmap Step 2). An m-of-n verifier set
/// approves tally, slash and rotation actions with signatures; anyone may
/// submit an approved action (the signatures carry the authority, the
/// submitter only pays gas). The set can rotate without touching state.
contract Policy {
    bytes32 private constant DOMAIN = keccak256("TGENTIC-Policy-v2");

    uint256 public constant DISPUTE_WINDOW = 72 hours; // Step 9: a slash is contestable for this long

    Receipts public immutable receipts;
    IPrivateReceipts public privateReceipts; // optional sibling — wired once below
    address private immutable deployer; // only for the one-time privateReceipts wiring
    uint256 public threshold; // m
    address[] public verifiers; // n
    mapping(address => bool) public isVerifier;
    uint256 public rotationNonce; // replay guard for rotations
    uint256 public slashNonce; // replay guard for slashes and proposals — every signed decision is single-use

    /// Step 9: a slash the accused can contest. Pending = inside the evidence
    /// window; Disputed = the agent opened a defense; Resolved = the quorum
    /// upheld it and it may be finalized immediately; Cancelled = thrown out;
    /// Executed = the slash landed.
    enum SlashState { Pending, Disputed, Resolved, Cancelled, Executed }
    struct SlashProposal {
        address agent;
        uint256 amount;
        bytes32 reasonHash;    // keccak256(bytes(reason)) — what the quorum signed
        bytes32 evidenceHash;  // the accusation's evidence
        bytes32 disputeEvidence; // the accused's defense, set by openDispute
        uint64 proposedAt;
        SlashState state;
    }
    SlashProposal[] public proposals;

    event TallySubmitted(address indexed agent, address indexed payer, bytes32 indexed txHash, uint256 amount, uint8 rating, address submitter);
    event PrivateTallySubmitted(address indexed agent, bytes32 indexed commitment, bytes32 nullifier, uint256 amount, uint8 rating, address submitter);
    event SlashProposed(uint256 indexed proposalId, address indexed agent, uint256 amount, bytes32 evidenceHash, uint64 executeAfter);
    event DisputeOpened(uint256 indexed proposalId, bytes32 indexed disputeEvidence);
    event DisputeResolved(uint256 indexed proposalId, bool upheld, bytes32 indexed rationaleHash);
    event SlashSubmitted(address indexed agent, uint256 amount, bytes32 indexed evidenceHash, string reason, address submitter);
    event Rotated(address[] verifiers, uint256 threshold, uint256 indexed nonce);

    error BadInput();
    error BadProposalState();
    error NotAgent();
    error NotEnoughSigners(uint256 have, uint256 need);
    error DuplicateSigner();
    error NotVerifier(address signer);

    constructor(Receipts _receipts, address[] memory _verifiers, uint256 _threshold) {
        if (address(_receipts) == address(0)) revert BadInput();
        deployer = msg.sender;
        receipts = _receipts;
        _setVerifiers(_verifiers, _threshold);
    }

    /// Wire the private-set sibling exactly once — same convention as
    /// Receipts.setPolicy. Written at deployment of the private layer.
    function setPrivateReceipts(address _privateReceipts) external {
        if (msg.sender != deployer || address(privateReceipts) != address(0) || _privateReceipts == address(0)) revert BadInput();
        privateReceipts = IPrivateReceipts(_privateReceipts);
    }

    // ---------------- actions (anyone may submit, m signatures decide) ----------------

    function submitTally(address agent, address payer, bytes32 txHash, uint256 amount, uint8 rating, bytes[] calldata sigs) external {
        _check(tallyDigest(agent, payer, txHash, amount, rating), sigs);
        receipts.tally(agent, payer, txHash, amount, rating);
        emit TallySubmitted(agent, payer, txHash, amount, rating, msg.sender);
    }

    /// Step 8 Phase A: the same quorum signs a private tally — the payment was
    /// verified off-chain identically; only the on-chain record is sealed.
    /// paymentRef = keccak256(txHash) — prevents a payment funding both a
    /// public and a private receipt without revealing which tx it was.
    function submitPrivateTally(address agent, bytes32 commitment, bytes32 nullifier, bytes32 paymentRef, uint256 amount, uint8 rating, bytes[] calldata sigs) external {
        if (address(privateReceipts) == address(0)) revert BadInput();
        _check(privateTallyDigest(agent, commitment, nullifier, paymentRef, amount, rating), sigs);
        privateReceipts.tallyPrivate(agent, commitment, nullifier, paymentRef, amount, rating);
        emit PrivateTallySubmitted(agent, commitment, nullifier, amount, rating, msg.sender);
    }

    /// A slash requires the hash of the published evidence (tx hashes, pattern
    /// description) AND the reason string — both are in the signed digest, so
    /// verifiers sign exactly what lands on-chain and nobody can re-reason an
    /// approved slash. slashNonce makes each signed decision single-use:
    /// replaying the same signatures after a submit builds a different digest.
    /// The private layer is wiped too — a slashed agent must not keep a sealed
    /// history in the composed score.
    function submitSlash(address agent, uint256 amount, string calldata reason, bytes32 evidenceHash, bytes[] calldata sigs) external {
        _check(slashDigest(agent, amount, keccak256(bytes(reason)), evidenceHash), sigs);
        slashNonce++;
        receipts.slash(agent, amount, reason);
        if (address(privateReceipts) != address(0)) privateReceipts.slashPrivate(agent);
        emit SlashSubmitted(agent, amount, evidenceHash, reason, msg.sender);
    }

    /// Step 9 due process: propose a slash instead of executing it. The
    /// proposal records everything the quorum signed; execution is gated
    /// behind the evidence window rather than undone afterwards — a burned
    /// bond cannot un-burn. slashNonce makes each signed proposal single-use.
    function proposeSlash(address agent, uint256 amount, string calldata reason, bytes32 evidenceHash, bytes[] calldata sigs) external returns (uint256 proposalId) {
        _check(proposalDigest(agent, amount, keccak256(bytes(reason)), evidenceHash), sigs);
        slashNonce++;
        proposalId = proposals.length;
        proposals.push(SlashProposal({
            agent: agent,
            amount: amount,
            reasonHash: keccak256(bytes(reason)),
            evidenceHash: evidenceHash,
            disputeEvidence: bytes32(0),
            proposedAt: uint64(block.timestamp),
            state: SlashState.Pending
        }));
        emit SlashProposed(proposalId, agent, amount, evidenceHash, uint64(block.timestamp) + uint64(DISPUTE_WINDOW));
    }

    /// The accused opens a dispute — msg.sender must be the agent itself; a
    /// defense signed by the accused is the point. Once the window closes the
    /// proposal can no longer be contested.
    function openDispute(uint256 proposalId, bytes32 disputeEvidence) external {
        SlashProposal storage p = proposals[proposalId];
        if (msg.sender != p.agent) revert NotAgent();
        if (p.state != SlashState.Pending || block.timestamp >= p.proposedAt + DISPUTE_WINDOW) revert BadProposalState();
        p.disputeEvidence = disputeEvidence;
        p.state = SlashState.Disputed;
        emit DisputeOpened(proposalId, disputeEvidence);
    }

    /// The quorum reviews the defense and rules. The decision digest binds the
    /// proposal, the verdict and the published rationale — no re-verdicts.
    /// Replay is impossible: the proposal leaves Disputed exactly once.
    function resolveDispute(uint256 proposalId, bool uphold, bytes32 rationaleHash, bytes[] calldata sigs) external {
        _check(resolutionDigest(proposalId, uphold, rationaleHash), sigs);
        SlashProposal storage p = proposals[proposalId];
        if (p.state != SlashState.Disputed) revert BadProposalState();
        p.state = uphold ? SlashState.Resolved : SlashState.Cancelled;
        emit DisputeResolved(proposalId, uphold, rationaleHash);
    }

    /// Permissionless execution once the proposal is uncontested and past the
    /// window, or upheld after a dispute. `reason` must hash to what the
    /// quorum signed — the recorded accusation is the one that lands.
    function finalizeSlash(uint256 proposalId, string calldata reason) external {
        SlashProposal storage p = proposals[proposalId];
        if (keccak256(bytes(reason)) != p.reasonHash) revert BadInput();
        bool windowClosed = block.timestamp >= p.proposedAt + DISPUTE_WINDOW;
        if (p.state == SlashState.Pending && !windowClosed) revert BadProposalState();
        if (p.state != SlashState.Pending && p.state != SlashState.Resolved) revert BadProposalState();
        p.state = SlashState.Executed;
        receipts.slash(p.agent, p.amount, reason);
        if (address(privateReceipts) != address(0)) privateReceipts.slashPrivate(p.agent);
        emit SlashSubmitted(p.agent, p.amount, p.evidenceHash, reason, msg.sender);
    }

    function rotate(address[] calldata newVerifiers, uint256 newThreshold, bytes[] calldata sigs) external {
        _check(rotationDigest(newVerifiers, newThreshold), sigs);
        rotationNonce++;
        _setVerifiers(newVerifiers, newThreshold);
        emit Rotated(newVerifiers, newThreshold, rotationNonce);
    }

    // ---------------- digests (what a verifier signs) ----------------

    function tallyDigest(address agent, address payer, bytes32 txHash, uint256 amount, uint8 rating) public view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN, "tally", block.chainid, address(this), agent, payer, txHash, amount, rating));
    }

    function privateTallyDigest(address agent, bytes32 commitment, bytes32 nullifier, bytes32 paymentRef, uint256 amount, uint8 rating) public view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN, "privateTally", block.chainid, address(this), agent, commitment, nullifier, paymentRef, amount, rating));
    }

    function slashDigest(address agent, uint256 amount, bytes32 reasonHash, bytes32 evidenceHash) public view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN, "slash", block.chainid, address(this), slashNonce, agent, amount, reasonHash, evidenceHash));
    }

    function proposalDigest(address agent, uint256 amount, bytes32 reasonHash, bytes32 evidenceHash) public view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN, "slashProposal", block.chainid, address(this), slashNonce, agent, amount, reasonHash, evidenceHash));
    }

    function resolutionDigest(uint256 proposalId, bool uphold, bytes32 rationaleHash) public view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN, "resolveDispute", block.chainid, address(this), proposalId, uphold, rationaleHash));
    }

    function rotationDigest(address[] calldata newVerifiers, uint256 newThreshold) public view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN, "rotate", block.chainid, address(this), keccak256(abi.encode(newVerifiers)), newThreshold, rotationNonce));
    }

    // ---------------- internals ----------------

    /// Signatures must be sorted ascending by signer, which proves the first
    /// `threshold` of them are distinct verifiers.
    function _check(bytes32 digest, bytes[] calldata sigs) internal view {
        if (sigs.length < threshold) revert NotEnoughSigners(sigs.length, threshold);
        address prev;
        for (uint256 i = 0; i < threshold; i++) {
            address signer = LibECDSA.recoverSigned(digest, sigs[i]);
            if (!isVerifier[signer]) revert NotVerifier(signer);
            if (i > 0 && signer <= prev) revert DuplicateSigner();
            prev = signer;
        }
    }

    function _setVerifiers(address[] memory list, uint256 m) private {
        if (m == 0 || list.length == 0 || m > list.length) revert BadInput();
        for (uint256 i = 0; i < verifiers.length; i++) isVerifier[verifiers[i]] = false;
        verifiers = list;
        for (uint256 i = 0; i < list.length; i++) {
            if (list[i] == address(0) || isVerifier[list[i]]) revert BadInput();
            isVerifier[list[i]] = true;
        }
        threshold = m;
    }
}
