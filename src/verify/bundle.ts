import type { VotesBundle } from "../schema/votes.js";
import type { Criteria } from "../schema/criteria.js";
import type { RuleRegistry, RuleResult } from "../rules/types.js";
import type { ChainClient, BucketMath, NameResolver } from "../chain/types.js";
import type { RuleCache } from "../rules/cache.js";
import { dedupeLeaves, evaluateGate, gateBlame, gatePenalize, gateReason, resolveGate } from "../rules/gate.js";
import { verifyBundleSignature } from "./signature.js";
import { checkBundleConstraints } from "./constraints.js";
import {
    canResolveName,
    makeNameResolverLogs,
    nameSpellingProblem,
    resolveNameThroughCache,
    type NameResolutionCache,
    type NameResolverHealth,
    type NameResolverLogs
} from "./name-resolution-cache.js";
import type { BundleVerifier, BundleVerdict } from "./types.js";

/**
 * The full validity pipeline for one bundle — the work the gossip forward-gate runs before
 * re-forwarding (see DESIGN.md "Transport"). Cheap-to-expensive with early exit so the
 * costly network/chain steps only run for genuinely-new, signature-valid bundles:
 *
 *   1. signature   (local, µs): recover the EIP-712 signer, must equal `bundle.address`.
 *   2. constraints (local, µs): `votes.length <= maxVotesPerAddress`, each vote in range.
 *   3. gate        (chain):     the `rule` must return `success: true`, at whichever block the
 *                               rule itself reads (rules/types.ts). A failure -> not admitted ->
 *                               drop, as a `reject` when the rule blames the sender for it and an
 *                               `ignore` when it does not, carrying the rule's own `error` text
 *                               as the verdict reason so the voter is told what actually failed.
 *   4. name        (network):   each vote's `community.name` (if any) must resolve to the
 *                               claimed `publicKey`; a squatted/absent name drops the bundle.
 *
 * Every step only ever SUBTRACTS trust (a bundle is valid or dropped), which is what lets the
 * gate reject without forwarding. Weight *magnitude* is not computed here — it is a ranking
 * concern the tally derives lazily, not a validity concern (see DESIGN.md "Tally").
 *
 * Expiry is deliberately out of scope here: it depends on the current bucket (a clock), so it
 * is enforced by the CRDT's read-time filter (`current` drops decayed votes given the
 * current bucket; `prune` bounds memory), not by this time-independent verifier.
 */

/** Everything the verifier needs, resolved once per contest. */
export interface BundleVerifierDeps {
    criteria: Criteria;
    /** The criteria document's CID bytes (`(await criteriaCid(criteria)).bytes`) — signature binding. */
    criteriaCid: Uint8Array;
    /** The contest's numeric chainId (`criteria.bucketChainId`, bound in the ballot domain). */
    chainId: number;
    /** Resolved rule registry (built-ins + host overrides). */
    registry: RuleRegistry;
    /** The contest's one chain client — every rule reads it (DESIGN.md "One clock"). */
    chain: ChainClient;
    /** Bucket math for `criteria.blocksPerBucket`. */
    bucketMath: BucketMath;
    /** Host-injected community-name resolvers (`PubsubVoterOptions.nameResolvers`). */
    nameResolvers: NameResolver[];
    /**
     * This verifier's current head, handed to the rule as `ctx.head`. A rule scoring pinned
     * historical state never calls it, so a pinned-only deployment does no head read at all.
     * Defaults to a direct `getBlockNumber()` on the rule's own client; the voter injects its
     * coalesced reader instead, so a directory-wide burst shares one read per chain (see
     * client/voter.ts `makeHeadReader`).
     */
    readHead?: (args: { chain: ChainClient }) => Promise<{ block: number }>;
    /**
     * One memo per gate leaf (see rules/cache.ts), in `gateLeaves` order, handed to each rule as
     * its `ctx.cache`. This is what keeps a wallet's gate read from repeating per bundle — an
     * ineligible wallet minting fresh-signed bundles, or an eligible one cycling choices, costs
     * one read per key per rule epoch rather than one per bundle. Each leaf gets its OWN
     * namespace, so two leaves of the same rule `type` on different options can never read each
     * other's answers. Defaults to private in-memory caches (unit tests); the voter injects the
     * persistent, contest-shared ones.
     */
    ruleCaches?: readonly RuleCache[];
    /**
     * Optional persistent cache of name resolutions (the pkc-js rule — see
     * verify/name-resolution-cache.ts). When present, a carried name is resolved live at most
     * once per {@link NAME_RESOLUTION_MAX_AGE_SECONDS} per resolver. Omitted ⇒ every verify
     * resolves live (prior behaviour; unit tests).
     */
    nameResolutionCache?: NameResolutionCache;
    /**
     * The per-resolver loggers handed to `resolve` (see `makeNameResolverLogs`). The voter
     * injects the ones under its own logger; omitted ⇒ a private root (unit tests).
     */
    nameResolverLogs?: NameResolverLogs;
    /** The voter's memory of which resolvers recently threw (tried last); omitted ⇒ configured order. */
    nameResolverHealth?: NameResolverHealth;
}

export function makeBundleVerifier(deps: BundleVerifierDeps): BundleVerifier {
    const { criteria, criteriaCid, chainId, registry, chain, bucketMath, nameResolvers, nameResolutionCache } = deps;
    const nameResolverLogs = deps.nameResolverLogs ?? makeNameResolverLogs();

    // Resolve every gate leaf — rule, options, memo — once: they are fixed by the criteria, so
    // none of it is recomputed per bundle. Same for which leaves ask the same question.
    const readHead = deps.readHead ?? (async ({ chain: client }: { chain: ChainClient }) => ({ block: Number(await client.getBlockNumber()) }));
    const leaves = resolveGate({ criteria, registry, chain, readHead, caches: deps.ruleCaches });
    const { ofLeaf } = dedupeLeaves(leaves);

    /**
     * Score one leaf for one wallet, sharing one answer between leaves that ask the same question
     * (`dedupeLeaves`). The per-wallet map is what makes the sharing real: the fold evaluates
     * leaves concurrently, so two positions of one rule would otherwise both miss its memo before
     * either wrote to it.
     */
    const scoreLeaf = (wallet: { address: string; sampleBlock: number }) => {
        const asked = new Map<number, Promise<RuleResult>>();
        return (leaf: number) => {
            const question = ofLeaf[leaf]!;
            const already = asked.get(question);
            if (already) return already;
            const { rule, options, ctx } = leaves[leaf]!;
            const answer = rule.evaluate({ options, wallet, ctx });
            asked.set(question, answer);
            return answer;
        };
    };

    // Stage 1, shared by `verify` and `verifyOffline`: signature + constraints, local and µs.
    const verifyOffline = async (bundle: VotesBundle) => {
        // 1. Signature (free) — a forged/tampered bundle drops before any chain/network read.
        const signature = await verifyBundleSignature({ bundle, criteriaCid, chainId });
        if (!signature.valid) return signature;

        // 2. Criteria constraints (free) — cap + vote range.
        return checkBundleConstraints(bundle, criteria);
    };

    return {
        verifyOffline,
        // The gate step on its own, against the SAME leaves/options/ctxs `verify` uses below —
        // which is the entire value of exposing it: a caller asking "would this wallet's vote
        // count?" can never drift from what the gate actually does. Every leaf is scored here
        // (`collectAll`), because naming each failure is what this call is for.
        async checkGates({ address, sampleBlock }) {
            // A leaf whose read FAILED is not a leaf that said no. Under an `any`, refusing the
            // whole check because one rule's RPC timed out would tell a wallet that qualifies
            // through another branch that it is ineligible — over an outage it cannot act on. So
            // a failed read is folded as unknown, and only if the tree cannot be decided without
            // it does the original error surface (never a verdict invented from a missing read).
            let firstError: unknown;
            let failed = false;
            const gate = await evaluateGate({
                node: criteria.gate,
                evaluate: scoreLeaf({ address, sampleBlock }),
                collectAll: true,
                tolerateLeafErrors: true,
                onLeafError: (_leaf, error) => {
                    if (!failed) [failed, firstError] = [true, error];
                }
            });
            if (gate.satisfied === undefined) throw firstError;
            return gate;
        },
        async verify(bundle: VotesBundle): Promise<BundleVerdict> {
            const offline = await verifyOffline(bundle);
            if (!offline.valid) return offline;

            // 3. Gate (chain) — each leaf rule scores this wallet, reading and memoizing however
            //    it sees fit, and `all`/`any` fold the answers (rules/gate.ts). The bundle's
            //    bucketized sample block is handed over as the pinned block the ballot names; a
            //    rule scoring current state ignores it for `ctx.head`. Lazy on this path: a
            //    determined tree stops, so a composite gate costs only the leaves it needed.
            const sampleBlock = bucketMath.sampleBlockForBucket(bucketMath.bucketForBlock(bundle.blockNumber));
            const gate = await evaluateGate({
                node: criteria.gate,
                evaluate: scoreLeaf({ address: bundle.address, sampleBlock })
            });
            if (gate.satisfied !== true) {
                // Disposition comes from the rule's own answer, never from the rule's identity.
                // A failure the rule stands behind is identical on every honest verifier, so it is
                // a `reject`: the sender is penalized and the verdict cached as terminal. One it
                // will not blame anyone for — the rule read this verifier's head, where my view
                // and yours legitimately differ — drops the bundle just the same but stays
                // `ignore`-class: no penalty for a relayer that saw a fresher chain, and
                // uncached, so it is re-judged rather than frozen (the same treatment community
                // name resolution has always had, step 4 below).
                //
                // The reason is the RULES' wording, verbatim: only they know whether this wallet
                // holds too few, holds none, or faces a contract that gates nothing, and those
                // sentences are what reach the voter through `VoteEvictedError` — narrowed to the
                // failures that actually explain the refusal (`gateBlame`), so a wallet is never
                // told to go acquire something a satisfied `any` branch never needed.
                return {
                    valid: false,
                    disposition: gatePenalize(gate) ? "reject" : "ignore",
                    reason: `not admitted: ${gateReason(gate)}`,
                    failures: gateBlame(gate).map((leaf) => ({ type: leaves[leaf.leaf]!.ref.type, error: leaf.error ?? "" }))
                };
            }

            // 4. Community-name resolution (network) — a carried name is a claim, verified against
            //    the registry. A name that has no resolver, is not in its resolvers' normalized
            //    spelling (checked offline, before resolving — issue #81), does not resolve, or resolves to a
            //    different publicKey than the vote claims drops the whole bundle. These failures
            //    are `ignore`, not `reject`: v1 resolves at head, so they are view-/clock-dependent
            //    (a missing resolver differs per verifier; a re-point produces a transient window
            //    where honest peers disagree — see DESIGN.md "Tally"/"Open questions"). Penalizing
            //    the sender for that would punish honest relayers; the drop still stops propagation.
            //    (Once pinned-block resolution lands, a steady-state mismatch becomes provable
            //    `reject`.) The gossip gate therefore does NOT cache these verdicts. Successful
            //    resolutions DO go through the shared name-resolution cache (the pkc-js rule,
            //    1-hour max-age) — bounding the RPC cost, while a re-point is still honored
            //    within the hour and a failed resolution is never negatively cached.
            const resolvedNames: Record<string, string> = {};
            for (const v of bundle.votes) {
                const name = v.community.name;
                if (!name) continue;
                if (!canResolveName(nameResolvers, name)) {
                    return { valid: false, disposition: "ignore", reason: `no resolver handles community name "${name}"` };
                }
                const misspelled = nameSpellingProblem({ resolvers: nameResolvers, name });
                if (misspelled) return { valid: false, disposition: "ignore", reason: misspelled };
                const record = await resolveNameThroughCache({
                    resolvers: nameResolvers,
                    name,
                    cache: nameResolutionCache,
                    logs: nameResolverLogs,
                    health: deps.nameResolverHealth
                });
                if (!record) return { valid: false, disposition: "ignore", reason: `community name "${name}" does not resolve` };
                if (record.publicKey !== v.community.publicKey) {
                    return {
                        valid: false,
                        disposition: "ignore",
                        reason: `community name "${name}" resolves to ${record.publicKey}, not the claimed ${v.community.publicKey}`
                    };
                }
                resolvedNames[name] = record.publicKey;
            }

            return { valid: true, resolvedNames };
        }
    };
}
