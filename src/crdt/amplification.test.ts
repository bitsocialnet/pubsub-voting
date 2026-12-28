import { describe, it, expect } from "vitest";
import { scoreOrZero } from "../rules/result.js";
import { makeVoteCrdt } from "./crdt.js";
import { makeMemoryBundleStore } from "./store.js";
import { makeBucketMath } from "../chain/bucket.js";
import { erc721MinBalance } from "../rules/erc721-min-balance.js";
import { erc5192MinBalance } from "../rules/erc5192-min-balance.js";
import { erc20Balance } from "../rules/erc20-balance.js";
import type { ChainClient } from "../chain/types.js";
import type { ChainReadContext } from "../rules/types.js";
import { makeMemoryRuleCache } from "../rules/cache.js";
import type { Vote, VotesBundle } from "../schema/votes.js";

/**
 * **The amplification the two unregistered rules permit** — the test vector behind issues #27
 * and #28, and the reason `builtinRegistry` ships only `erc5192-min-balance` + `constant`.
 *
 * Three properties compose into it, each individually correct:
 *
 *   1. every bundle is verified at its OWN pinned `blockNumber` (a bucket boundary), because the
 *      heartbeat/expiry model re-proves each live vote at a recent block;
 *   2. a bundle stays live for `voteExpiryBuckets` measured from its own bucket (`isExpired`);
 *   3. the winner set is LWW-keyed per **wallet** (`winnersByWallet`).
 *
 * So one *transferable* gating asset walked through N wallets inside a single expiry window backs
 * N concurrent live votes: every gate read is true at its own pinned block, and LWW never
 * collapses them because the wallets differ. No forgery, no back-dating, no invalid ballot —
 * which is exactly why nothing in the verify pipeline can catch it. The ceiling is the number of
 * transfers inside one expiry window, not the number of assets.
 *
 * The fix is a property of the ASSET, asserted by the gate rule: `erc5192-min-balance` refuses a
 * contract that does not declare its tokens locked (#27). For a fungible balance that fix does
 * not exist — a balance cannot be soulbound and has no token id to key LWW by — so
 * `erc20-balance` stays unregistered until a hold-duration guard ships (#28); the last test here
 * shows why sampling only the endpoints is insufficient.
 *
 * These vectors describe behaviour that is CORRECT for the CRDT (it is trust-neutral storage,
 * and each bundle is valid). They exist so that registering a transferable gate breaks a test
 * that says why, rather than shipping quietly.
 */

// The live 5chan manifest's bounds: 1800 blocks/bucket × 720 buckets ≈ 30 days of expiry.
const BLOCKS_PER_BUCKET = 1800;
const VOTE_EXPIRY_BUCKETS = 720;
const bucketMath = makeBucketMath(BLOCKS_PER_BUCKET);
const sampleBlock = (bucket: number): number => bucketMath.sampleBlockForBucket(bucket);

const WALLET_A = "0x1111111111111111111111111111111111111111";
const WALLET_B = "0x2222222222222222222222222222222222222222";
const WALLET_C = "0x3333333333333333333333333333333333333333";
const TARGET = "12D3KooWEyoppNCUx8Yx66oV9fVnrJmG92pTuY6zbLDaz8T5XCiL";
const CONTRACT = "0x00000000000000000000000000000000000000fa";

/** One upvote for the same community from `address`, stamped at `bucket`'s boundary block. */
function ballot(address: string, bucket: number): VotesBundle {
    const votes: Vote[] = [{ community: { publicKey: TARGET }, vote: 1 }];
    return { address, votes, blockNumber: sampleBlock(bucket), signature: { signature: `0x${"11".repeat(65)}`, type: "eip712" } };
}

/**
 * A chain where ONE asset moves: `holderAt(block)` names the single wallet holding it. Answers
 * `balanceOf` from that, and `supportsInterface` from `declaresErc5192` — a contract that permits
 * these transfers by construction does NOT declare its tokens locked, which is the whole point.
 */
function movingAssetChain(holderAt: (block: number) => string, options: { amount?: bigint; declaresErc5192?: boolean } = {}): ChainClient {
    return {
        readContract: async ({ functionName, args, blockNumber }: { functionName: string; args: readonly unknown[]; blockNumber: bigint }) => {
            if (functionName === "supportsInterface") return options.declaresErc5192 ?? false;
            const wallet = String(args[0]).toLowerCase();
            return holderAt(Number(blockNumber)).toLowerCase() === wallet ? (options.amount ?? 1n) : 0n;
        }
    } as unknown as ChainClient;
}

/**
 * The transfer schedule: A holds everything up to and including bucket `FIRST`, B holds bucket
 * `FIRST + 1`, C from `FIRST + 2` on. `FIRST` sits well past one expiry window so a read a full
 * window before it is real history, not a clamp at block 0.
 */
const FIRST = 1000;
function holderAt(block: number): string {
    const bucket = bucketMath.bucketForBlock(block);
    if (bucket <= FIRST) return WALLET_A;
    if (bucket === FIRST + 1) return WALLET_B;
    return WALLET_C;
}

/**
 * "Now" for these tests: the last bucket of the transfer chain, where C holds the asset. The
 * gate rules are handed this as `ctx.head`; `erc721-min-balance` never reads it (it scores the
 * pinned block a ballot names), while `erc5192-min-balance` reads it first and falls back to the
 * pinned block — which is what the last assertion below exercises.
 */
const HEAD = sampleBlock(FIRST + 2);

/** A rule context over `chain`, with a private memo so one test's reads never seed another's. */
function ctxAt(chain: ChainClient): ChainReadContext {
    return { chain, head: async () => ({ block: HEAD }), cache: makeMemoryRuleCache() };
}

/** One wallet as the rules take it: an address plus the pinned block its ballot names. */
const at = (address: string, bucket: number) => ({ address, sampleBlock: sampleBlock(bucket) });

/** A CRDT with the live manifest's expiry window. */
function crdt() {
    return makeVoteCrdt({ store: makeMemoryBundleStore(), bucketMath, voteExpiryBuckets: VOTE_EXPIRY_BUCKETS });
}

describe("Sybil amplification: one transferable asset, N concurrent votes (#27)", () => {
    const options = { type: "erc721-min-balance" as const, chain: "base", contract: CONTRACT, min: 1 };
    const chain = movingAssetChain(holderAt);
    const chain5192 = movingAssetChain(holderAt, { declaresErc5192: true });

    it("admits each holder in the transfer chain at its OWN pinned block (every ballot is valid)", async () => {
        for (const [bucket, wallet] of [
            [FIRST, WALLET_A],
            [FIRST + 1, WALLET_B],
            [FIRST + 2, WALLET_C]
        ] as const) {
            const score = scoreOrZero(await erc721MinBalance.evaluate({ options, wallet: at(wallet, bucket), ctx: ctxAt(chain) }));
            expect(score).toBe(1n); // the gate is satisfied — the wallet really did hold the token then
        }
        // ...and each is a stranger at the others' blocks, so nothing about the sequence looks odd.
        const score = scoreOrZero(await erc721MinBalance.evaluate({ options, wallet: at(WALLET_A, FIRST + 2), ctx: ctxAt(chain) }));
        expect(score).toBe(0n);
    });

    it("THE HAZARD: one token walked A → B → C inside one expiry window = three live winner-set entries", async () => {
        const c = crdt();
        await c.add(ballot(WALLET_A, FIRST));
        await c.add(ballot(WALLET_B, FIRST + 1));
        await c.add(ballot(WALLET_C, FIRST + 2));

        // Read the set at the last bucket where even the OLDEST of the three is still live.
        const live = c.current(FIRST + VOTE_EXPIRY_BUCKETS);
        expect(live).toHaveLength(3); // ONE token, THREE concurrent votes for the same community
        expect(new Set(live.map((b) => b.address))).toEqual(new Set([WALLET_A, WALLET_B, WALLET_C]));
        // Not back-dating: every ballot is stamped at the bucket that was current when it was cast.
        expect(live.map((b) => b.blockNumber).sort((x, y) => x - y)).toEqual([sampleBlock(FIRST), sampleBlock(FIRST + 1), sampleBlock(FIRST + 2)]);
    });

    it("the ex-holder's vote is what keeps it alive: it only decays on its own expiry clock", async () => {
        const c = crdt();
        await c.add(ballot(WALLET_A, FIRST));
        await c.add(ballot(WALLET_C, FIRST + 2));
        // A's vote survives long past the transfer — expiry counts from A's OWN bucket.
        expect(c.current(FIRST + VOTE_EXPIRY_BUCKETS)).toHaveLength(2);
        expect(c.current(FIRST + VOTE_EXPIRY_BUCKETS + 1).map((b) => b.address)).toEqual([WALLET_C]);
    });

    it("THE FIX: the v1 gate admits nobody on a contract that does not declare its tokens locked", async () => {
        const gate = { type: "erc5192-min-balance" as const, chain: "base", contract: CONTRACT, min: 1 };
        const scores = await Promise.all(
            [
                [FIRST, WALLET_A],
                [FIRST + 1, WALLET_B],
                [FIRST + 2, WALLET_C]
            ].map(([bucket, wallet]) =>
                erc5192MinBalance.evaluate({ options: gate, wallet: at(String(wallet), Number(bucket)), ctx: ctxAt(chain) })
            )
        );
        expect(scores.map(scoreOrZero)).toEqual([0n, 0n, 0n]);
        // The assertion is about the CONTRACT, not the wallet: declare the lock and the same
        // holders are admitted again (a locked contract cannot produce the transfers above).
        // A no longer holds at the head, so this also exercises the rule's pinned fallback: the
        // holding it had at its own ballot's block is what admits it (see erc5192-min-balance.ts,
        // `evaluateMany`). Admitting "held then OR holds now" is exactly v1's pinned admission
        // widened by the head leg, so it opens no amplification the ERC-5192 assertion above does
        // not already refuse.
        const score = scoreOrZero(await erc5192MinBalance.evaluate({ options: gate, wallet: at(WALLET_A, FIRST), ctx: ctxAt(chain5192) }));
        expect(score).toBe(1n);
    });
});

describe("Sybil amplification: one fungible balance, N concurrent votes (#28)", () => {
    // A gate on 100 tokens; the same 100 tokens walk A → B → C, one wallet per bucket.
    const options = { type: "erc20-balance" as const, chain: "base", contract: CONTRACT, decimals: 18, min: 100 };
    const chain = movingAssetChain(holderAt, { amount: 100n * 10n ** 18n });

    it("THE HAZARD: one balance walked through three wallets inside one expiry window = three live votes", async () => {
        const wallets = [
            [FIRST, WALLET_A],
            [FIRST + 1, WALLET_B],
            [FIRST + 2, WALLET_C]
        ] as const;
        for (const [bucket, wallet] of wallets) {
            const score = scoreOrZero(await erc20Balance.evaluate({ options, wallet: at(wallet, bucket), ctx: ctxAt(chain) }));
            expect(score).toBeGreaterThan(0n); // each read is true at its own pinned block
        }

        const c = crdt();
        for (const [bucket, wallet] of wallets) await c.add(ballot(wallet, bucket));
        expect(c.current(FIRST + VOTE_EXPIRY_BUCKETS)).toHaveLength(3);
    });

    // The proposed shortcut samples the minimum at the two ends of one expiry window.
    const meetsEndpointChecks = async (history: ChainClient, wallet: string, bucket: number): Promise<boolean> => {
        const ctx = ctxAt(history);
        const now = await erc20Balance.evaluate({ options, wallet: at(wallet, bucket), ctx });
        const then = await erc20Balance.evaluate({ options, wallet: at(wallet, bucket - VOTE_EXPIRY_BUCKETS), ctx });
        return scoreOrZero(now) > 0n && scoreOrZero(then) > 0n;
    };

    it("a one-way transfer fails the new holder's earlier balance check", async () => {
        expect(await meetsEndpointChecks(chain, WALLET_A, FIRST)).toBe(true);
        expect(await meetsEndpointChecks(chain, WALLET_B, FIRST + 1)).toBe(false);
        expect(await meetsEndpointChecks(chain, WALLET_C, FIRST + 2)).toBe(false);
    });

    it("a repeated transfer passes both endpoint checks for two simultaneous voters", async () => {
        // Only one wallet holds the balance at a time. A holds it at 280 and 1000, B at
        // 281 and 1001. Both pairs of reads are a full expiry window apart.
        const history = movingAssetChain(
            (block) => {
                const bucket = bucketMath.bucketForBlock(block);
                return bucket <= FIRST - VOTE_EXPIRY_BUCKETS || bucket === FIRST ? WALLET_A : WALLET_B;
            },
            { amount: 100n * 10n ** 18n }
        );
        const c = crdt();
        for (const [wallet, bucket] of [[WALLET_A, FIRST], [WALLET_B, FIRST + 1]] as const) {
            if (await meetsEndpointChecks(history, wallet, bucket)) await c.add(ballot(wallet, bucket));
        }
        expect(c.current(FIRST + 1)).toHaveLength(2);
    });
});
