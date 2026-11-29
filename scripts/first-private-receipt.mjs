// Mint the first real private receipt on mainnet, end to end:
//   1. the FACILITATOR settles the payment: transferFrom(payer -> agent) — the
//      gate requires tx.from to be an approved facilitator (x402 settlement)
//   2. wait MIN_CONFIRMATIONS (the gate requires 30 blocks before it will look)
//   3. payer signs the private-feedback domain — the opt-in
//   4. POST /tally/private — the gate verifies, quorum signs, commitment lands
//   5. the preimage (commitment + salt + fields) is the portable receipt — saved locally
//
//   node scripts/first-private-receipt.mjs [amountUnits] [rating]
//   amountUnits: USDG base units (6 decimals). Default 2000 (= 0.002 USDG).
try { process.loadEnvFile(); } catch {}
import { createPublicClient, createWalletClient, http, parseAbi, getAddress, defineChain } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import fs from "node:fs";

const RPC = "https://rpc.mainnet.chain.robinhood.com";
const GATE = "https://www.tgentic.xyz";
const USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
const AGENT = "0x85DB450017B448439dc63a7c566dD9b9E933D2be"; // bonded agent in deployments/4663.json
const AMOUNT = BigInt(process.argv[2] ?? 2000);
const RATING = Number(process.argv[3] ?? 5);
const CONFIRMATIONS = 30n;
const OUT = "deployments/first-private-receipt.json";

const privateFeedbackMessage = ({ chainId, agent, txHash, rating }) =>
  `TGENTIC private feedback\nchain: ${chainId}\nagent: ${getAddress(agent)}\ntx: ${txHash.toLowerCase()}\nrating: ${rating}`;

const chain = defineChain({ id: 4663, name: "robinhood-4663", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const payer = privateKeyToAccount(process.env.PAYER_PRIVATE_KEY.startsWith("0x") ? process.env.PAYER_PRIVATE_KEY : `0x${process.env.PAYER_PRIVATE_KEY}`);
const facilitator = privateKeyToAccount(process.env.FACILITATOR_PRIVATE_KEY.startsWith("0x") ? process.env.FACILITATOR_PRIVATE_KEY : `0x${process.env.FACILITATOR_PRIVATE_KEY}`);
const pub = createPublicClient({ chain, transport: http(RPC) });
const wal = createWalletClient({ chain, transport: http(RPC), account: payer });
const facilWal = createWalletClient({ chain, transport: http(RPC), account: facilitator });
const erc20 = parseAbi(["function transferFrom(address from, address to, uint256 amount) returns (bool)", "function balanceOf(address) view returns (uint256)", "function allowance(address owner, address spender) view returns (uint256)"]);

const [bal, allow] = await Promise.all([
  pub.readContract({ address: USDG, abi: erc20, functionName: "balanceOf", args: [payer.address] }),
  pub.readContract({ address: USDG, abi: erc20, functionName: "allowance", args: [payer.address, facilitator.address] }),
]);
if (bal < AMOUNT) { console.error(`payer balance ${bal} < amount ${AMOUNT}`); process.exit(1); }
if (allow < AMOUNT) { console.error(`payer allowance to facilitator ${allow} < amount ${AMOUNT} — approve first`); process.exit(1); }

console.log(`facilitator ${facilitator.address} settling ${AMOUNT} USDG units: ${payer.address} -> ${AGENT}`);
const txHash = await facilWal.writeContract({ address: USDG, abi: erc20, functionName: "transferFrom", args: [payer.address, AGENT, AMOUNT] });
const rcpt = await pub.waitForTransactionReceipt({ hash: txHash });
console.log(`payment ${txHash} in block ${rcpt.blockNumber} — waiting ${CONFIRMATIONS} confirmations`);
await pub.waitForTransactionReceipt({ hash: txHash, confirmations: Number(CONFIRMATIONS) });

const signature = await wal.signMessage({ message: privateFeedbackMessage({ chainId: 4663, agent: AGENT, txHash, rating: RATING }) });
console.log("opt-in signed — posting to the gate");
const res = await fetch(`${GATE}/tally/private`, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ agent: AGENT, txHash, rating: RATING, signature }),
});
const body = await res.json().catch(() => null);
if (!res.ok) { console.error(`gate ${res.status}:`, body); process.exit(1); }

const record = {
  mintedAt: new Date().toISOString(), agent: AGENT, paymentTx: txHash,
  response: body,
  // The preimage is the carried half of the receipt — needed to prove it later.
  preimage: { payer: payer.address, agent: AGENT, amount: AMOUNT.toString(), rating: RATING, salt: body.salt, commitment: body.commitment },
};
fs.writeFileSync(OUT, JSON.stringify(record, null, 2));
console.log(`minted: tallyTx ${body.tallyTx}`);
console.log(`commitment ${body.commitment}`);
console.log(`preimage saved to ${OUT} — the salt never touches the chain`);
