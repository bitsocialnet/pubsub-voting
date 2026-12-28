import pLimit from "p-limit";
import { createLogger, type Logger } from "@pkcprotocol/pkc-logger";
import { CriteriaSchema, type Criteria, type RuleRef } from "../schema/criteria.js";
import { VotesBundleSchema, type Vote, type VotesBundle } from "../schema/votes.js";
import type { ChainClient, ChainClientFactory, NameResolver } from "../chain/types.js";
import { coalescingChainFactory } from "../chain/coalescer.js";
import { makeBucketMath } from "../chain/bucket.js";
import type {
    BlockstoreLike,
    FetchServiceLike,
    HeliaInstance,
    PubsubService,
    SubscriptionChangeListener,
    VoteTransport
} from "../transport/types.js";
import { requireHeliaServices } from "../transport/helia.js";
import { makeBlockstoreBundleStore } from "../transport/bundle-store.js";
import { makeRateLimiter } from "../transport/rate-limit.js";
import { makeGossipGate } from "../transport/gossip-validator.js";
import { makeVoteTransport } from "../transport/transport.js";
import {
    decodeVoteMessage,
    decodeRootRecord,
    encodeRootRecord,
    maxBundleMessageBytes,
    rootFetchKey,
    decodeBulkRootRecords,
    encodeBulkRootRecords,
    BULK_ROOTS_FETCH_KEY,
    BULK_ROOTS_MAX_RECORDS,
    BULK_ROOTS_MAX_INLINE_BYTES,
    MAX_ROOT_MESSAGE_BYTES,
    ROOT_FETCH_KEY_SUFFIX,
    ROOT_RECORD_VERSION,
    type RootRecord,
    type FetchRootRecord,
    type BulkRootRecords
} from "../transport/messages.js";
import { makeRootChaser, toChaseSession, type RootChaser } from "../transport/chase.js";
import { encodeBundle, decodeBundle, bundleCidForBytes } from "../crdt/codec.js";
import type { RuleRegistry } from "../rules/types.js";
import { resolveRegistry, validateCriteriaRules } from "../rules/registry.js";
import { makeVoteCrdt } from "../crdt/crdt.js";
import { makePersistentRuleCache } from "../rules/cache.js";
import { gateBlame, gateLeaves, gateReason, gateScore, type GateResult } from "../rules/gate.js";
import { makeBundleVerifier } from "../verify/bundle.js";
import { makeVerdictCache } from "../verify/cache.js";
import {
    LOG_NAMESPACE,
    makeNameResolutionCache,
    makeNameResolverHealth,
    makeNameResolverLogs,
    type NameResolutionCache,
    type NameResolverHealth,
    type NameResolverLogs
} from "../verify/name-resolution-cache.js";
import { makeStorage } from "../storage/node.js";
import type { LruStorage, SnapshotStorage } from "../storage/types.js";
import { makeAnnouncer } from "../transport/announce/node.js";
import type { Announcer } from "../transport/announce/types.js";
import { encode as encodeDagCbor, code as dagCborCode } from "@ipld/dag-cbor";
import { sha256 } from "viem";
import { makeBackgroundVerifier, type BackgroundChainVerifier, type PendingBundle } from "../verify/background.js";
import type { BundleChecks, VerifyFail } from "../verify/types.js";
import { preflightCommunityNames } from "../verify/name-preflight.js";
import { makeAcceptedDedup } from "../transport/accepted-dedup.js";
import { blockForBytes, decodeCheckpoint, encodeCheckpoint, type CheckpointBlock } from "../checkpoint/codec.js";
import { decodeSnapshot, encodeSnapshot } from "../checkpoint/snapshot.js";
import { CID } from "multiformats/cid";
import type { PeerId } from "@libp2p/interface";
import { makeTally } from "../tally/tally.js";
import type { ContestTally } from "../tally/types.js";
import type { VoteSigner } from "../signer/types.js";
import { ballotTypedData } from "../signer/eip712.js";
import { criteriaCid, TOPIC_PREFIX } from "../topic.js";
import {
    InvalidCommunityNameError,
    MissingChainClientError,
    SnapshotError,
    UnknownRuleError,
    VoteEvictedError,
    VoterDestroyedError
} from "../errors.js";

/**
 * The recommended cadence, in buckets, at which a client should re-publish a live vote to keep
 * it alive: half its expiry window, rounded up. A bundle is valid for `voteExpiryBuckets` after
 * its `blockNumber` (see DESIGN.md "Passive expiry"), so re-signing at the halfway point leaves
 * one full missed cycle of slack before the vote decays. Derived per-contest from the criteria —
 * there is no global interval.
 *
 * This library does NOT re-publish on its own: deciding when (or whether) to refresh a vote is
 * the consuming client's job (see DESIGN.md "Republishing is the client's job"). This helper, the
 * `blockNumber` on a published `VotesBundle`, and `criteria.voteExpiryBuckets` /
 * `criteria.blocksPerBucket` are what a client uses to schedule its own refreshes: a vote sampled
 * at bucket `b` expires once the current bucket exceeds `b + voteExpiryBuckets`; refresh by
 * calling `createContestVote({ criteria, votes, signer }).publish()` again before then.
 */
export function republishIntervalBuckets(criteria: Criteria): number {
    return Math.ceil(criteria.voteExpiryBuckets / 2);
}

/**
 * Public facade — three objects, mirroring pkc-js:
 *   - {@link PubsubVoter} (`VoteClient`): the factory. Holds the host-injected dependencies once
 *     and owns one engine per contest, keyed by topic. A contest is addressed by its full criteria
 *     document — `createContest({ criteria })` validates it and derives the topic — so a directory
 *     host like 5chan authors its 63 documents however it likes (e.g. merged from a local
 *     manifest) and creates each contest, without wiring dependencies 63 times.
 *   - {@link Contest} (`createContest`): one contest's reactive **read** view. `update()` starts
 *     syncing and emits `update` (carrying a fresh `tally`) / `error`, like `community.update()`.
 *   - {@link ContestVote} (`createContestVote`): one publishable **ballot**. `publish()` signs and
 *     broadcasts it once, emitting `publishingstatechange` / `error`, like a pkc publication.
 *
 * The injected seams (helia, chains, signer, nameResolvers) are the ONLY host contact surface, so
 * the same core runs under pkc-js, plebbit, or a raw node. The host passes its running Helia node
 * directly — no adapter — and the library drives that node's gossipsub service and blockstore
 * itself. A voter built without a `signer` is read-only (tallies readable, publishing disabled).
 *
 * Republishing a live vote so it does not decay is deliberately NOT this library's job — it
 * publishes each vote once and the client decides when to refresh (see
 * {@link republishIntervalBuckets} and DESIGN.md "Republishing is the client's job").
 */

/**
 * A vote publication's lifecycle, walked by {@link ContestVote.publish}, then continued by the
 * deferred checks that settle after it resolves. Three states describe a bundle that is on the
 * wire, and they are deliberately not synonyms:
 *
 *   - `"published"` — signed, admitted to our OWN local set, and broadcast. It says what we did,
 *     and nothing about anyone else: gossipsub gives a publisher no acceptance feedback, so an
 *     ineligible wallet reaches this state exactly like an eligible one. (This state was called
 *     `"succeeded"` before 0.6.0, a name borrowed from pkc-js — where a publish really is
 *     acknowledged, by the challenge exchange. Nothing acknowledges a vote here.)
 *   - `"verified-locally"` — OUR deferred checks came back clean for this bundle: the gate rule
 *     scored the wallet `> 0n` at its bucket block, and every carried `community.name` resolved
 *     to the key it claimed. Still our own verdict — but every honest peer runs byte-identical
 *     checks, so it is the strongest inference a publisher can draw without hearing from anyone.
 *   - `"verified-by-peer"` — a peer advertised a checkpoint that contained this bundle. Since a
 *     node serves only fully verified bundles in its own checkpoint, an honest peer including it
 *     implies that peer verified it too; what we OBSERVE is that somebody other than us kept the
 *     vote. See {@link Contest.checkpointPeersFor} for who, and its caveats.
 *
 * `"failed"` is the counterpart of `"verified-locally"`: if the deferred checks EVICT the bundle
 * the vote emits a `VoteEvictedError` and fails post hoc (see DESIGN.md "Background chain
 * verification", publisher feedback). The two verified states are reached in order and neither is
 * reached after `"failed"` — an evicted bundle is gone from the set that checkpoints are cut from.
 */
export type PublishingState =
    | "stopped"
    | "signing"
    | "publishing"
    | "published"
    | "verified-locally"
    | "verified-by-peer"
    | "failed";

/** What {@link ContestVote.publish} resolves: the signed bundle plus a peer-reach hint. */
export interface PublishOutcome {
    /** The signed bundle; its `blockNumber` drives the client's own refresh schedule. */
    readonly bundle: VotesBundle;
    /**
     * The bundle's CID — the key its deferred-check state and peer attribution are tracked
     * under. Worth persisting alongside a stored vote: after a reload the `ContestVote` that
     * published it is gone, and this is what {@link Contest.checksFor} /
     * {@link Contest.checkpointPeersFor} are asked with.
     */
    readonly cid: CID;
    /**
     * How many peers gossipsub sent this vote *directly* to — first-hop fan-out, not total network
     * reach and not an acceptance confirmation (each recipient still runs the forward-gate before
     * re-forwarding). Handy as a coarse "did this reach anyone?" signal: `0` means the message went
     * nowhere. Note gossipsub instead *rejects* the publish with `NoPeersSubscribedToTopic` when it
     * would reach zero peers, unless the host enables `allowPublishToZeroTopicPeers` — so a
     * resolved `recipientCount === 0` only happens under that host setting.
     */
    readonly recipientCount: number;
}

/**
 * One rule's answer about one wallet, as {@link Contest.checkEligibility} reports it.
 * Shaped like {@link RuleResult} on purpose — it is that result, surfaced — so a failure always
 * carries a sentence a client can display.
 */
export interface EligibilityCheck {
    /**
     * This leaf's position in the gate, depth-first in document order — the render key, and the
     * only field guaranteed unique within one result. `type` is not (a gate may name one rule
     * twice on different options) and neither is `ruleId` (a gate may name the SAME rule in two
     * branches, which is how "any two of these three" is written).
     */
    readonly leaf: number;
    /**
     * Stable identity of this rule INSTANCE — the hash of its canonical criteria reference plus
     * the id of the chain it reads, which is also the namespace of its memo. Equal ids mean one
     * question, so they are what to compare ACROSS results: two contests of a 63-board directory
     * gated on one Pass share this id, and share every chain read behind it. Within one gate two
     * leaves may share it; use {@link leaf} to tell them apart.
     */
    readonly ruleId: string;
    /** The rule `type` this leaf names, for grouping and labelling. */
    readonly type: string;
    /**
     * `undefined` when this rule has no answer: its chain read failed and the gate was decided
     * without it. Render it as unknown, never as a failure — nothing was learned about the wallet.
     */
    readonly satisfied: boolean | undefined;
    /** This rule's score for the wallet; `0n` unless it passed. */
    readonly score: bigint;
    /** The rule's own explanation, written for the voter. Render it verbatim. */
    readonly error?: string;
}

/**
 * The gate tree with each node's verdict — the same shape as `criteria.gate`, so a client can
 * render the real requirement ("the Pass AND not banned", "the Pass OR moderator") instead of a
 * flat list that cannot express it.
 */
export type EligibilityNode =
    | ({ kind: "leaf" } & EligibilityCheck)
    | { kind: "all" | "any"; satisfied: boolean | undefined; children: EligibilityNode[] };

/**
 * What {@link Contest.checkEligibility} found.
 *
 * `checks` is every rule in the gate, in document order. `failures` is the subset that EXPLAINS a
 * refusal, which is not the same thing: a rule that failed inside a satisfied `any` branch cost
 * the wallet nothing, and telling someone to go acquire an asset they do not need is worse than
 * saying nothing. Render `failures`; use `gate` when the shape of the requirement matters.
 */
export type EligibilityResult =
    | {
          eligible: true;
          /** The gate's folded score (min across an `all`, max across an `any`), always `> 0n`. */
          score: bigint;
          readonly checks: readonly EligibilityCheck[];
          readonly gate: EligibilityNode;
      }
    | {
          eligible: false;
          /** The blame set's reasons joined — the one-string form, for a caller that wants one. */
          error: string;
          /** The rules whose failure explains the refusal. Never empty on this branch. */
          readonly failures: readonly EligibilityCheck[];
          readonly checks: readonly EligibilityCheck[];
          readonly gate: EligibilityNode;
      };

export interface Contest {
    /** The criteria document this contest runs (already validated). */
    readonly criteria: Criteria;
    /** The gossipsub topic = "bitsocial-votes/" + CID(dag-cbor(criteria)). */
    readonly topic: string;
    /**
     * The last computed tally, refreshed before each `update` event; `undefined` until the first
     * compute (i.e. before `update()` resolves). For a forced fresh read use {@link getTally}.
     */
    readonly tally: ContestTally | undefined;

    /**
     * Join the topic behind the validate-before-forward gate, pull the cold-start checkpoint, and
     * begin emitting `update` events as incoming votes change the state. Resolves once the initial
     * tally is computed (so {@link tally} is populated). Idempotent.
     */
    update(): Promise<void>;
    /** Stop syncing and leave the topic. Does not stop the host node. Idempotent. */
    stop(): Promise<void>;

    /** Compute the current contest ranking fresh, bypassing the cache. */
    getTally(): Promise<ContestTally>;

    /**
     * Would this contest's gate admit `address` right now? Ask before signing, to tell a voter
     * whether their ballot will count — and, when it will not, exactly which rules refused.
     *
     * This runs the contest's REAL gate rules through the same context the forward-gate and the
     * background verifier use: the same chain clients, the same coalesced head reader, the same
     * memos. So it reads at whatever block each rule reads at, applies whatever thresholds they
     * apply, and returns their own {@link RuleResult.error} wording verbatim. A client renders
     * those sentences and needs to know nothing about blocks, buckets or thresholds — which is
     * the point: re-deriving any of that outside the rule is how a UI ends up confidently
     * telling voters to wait for a window that no longer gates anything.
     *
     * Every leaf is evaluated, even once the outcome is settled, because naming each failure is
     * what this call is for (the forward gate, which only needs the verdict, stops early instead).
     * A rule whose chain read fails comes back `satisfied: undefined` rather than sinking the
     * whole answer — a wallet admitted by a branch that did answer is still told so. It throws
     * only when the gate cannot be decided without the rule that failed.
     *
     * It is a courtesy check, not a promise. Eligibility is a fact about the chain and can change
     * between this call and the publish, and each peer verifies against its own view — so a
     * `true` here can still be followed by a `VoteEvictedError` (which carries the same kind of
     * reason). `publish()` deliberately does NOT call this: the gate is the network's decision,
     * and refusing locally would only hide a vote the rest of the topic would have accepted.
     *
     * Costs one evaluation per gate rule, usually served from the shared memos — the same reads
     * the verifier would do anyway, not extra ones.
     */
    checkEligibility(args: { address: string }): Promise<EligibilityResult>;

    /**
     * The deferred-check state of one bundle by CID, or `undefined` if this contest is not
     * holding that bundle (never admitted, evicted, or expired — the three are not
     * distinguishable here, and none of them means "counted").
     *
     * The publisher's question after a reload. A `ContestVote` reports its own bundle's progress
     * through `publishingstatechange`, but that object dies with the page, while a vote lives for
     * `voteExpiryBuckets` — so a tab that restored a vote from its own storage asks here instead,
     * with the CID from {@link PublishOutcome.cid}.
     *
     * `{ chainVerified: true, nameResolved: true | undefined }` is the fully settled state (the
     * same condition that drives `"verified-locally"`). `chainVerified: false` means NOT YET
     * READ, never "failed" — a failed gate evicts the bundle, and this returns `undefined`.
     */
    checksFor(cid: CID): BundleChecks | undefined;

    /**
     * The peers seen advertising a checkpoint that contained `cid` — for THIS wallet's own
     * published bundles only (see DESIGN.md "Checkpoints"). Empty for anything else, including
     * other wallets' bundles, which this node deliberately does not index.
     *
     * What it proves, exactly: a node serves only fully verified bundles in its own checkpoint,
     * so an honest peer including ours implies that peer verified it too — but honesty is not
     * provable, and a peer may serve whatever it likes. So read this as evidence of RETENTION
     * and propagation ("somebody other than us is keeping this vote"), and only inferentially of
     * verification. It is also a lower bound in a second way: it counts peers whose checkpoints
     * we happened to chase, not every peer holding the vote.
     */
    checkpointPeersFor(cid: CID): string[];

    /**
     * Declare that `cid` is one of THIS client's own published bundles, so peer-checkpoint
     * attribution starts tracking it. Only needed after a restart: within one session
     * `publish()` registers its own bundle, but the engine cannot recognise a bundle it did not
     * sign — the signer belongs to the publication, not to the contest, and a restored bundle
     * arrives through the snapshot like any other wallet's.
     *
     * So a client that persisted {@link PublishOutcome.cid} calls this after `update()` to
     * re-arm {@link checkpointPeersFor}. Attribution runs from the call forward, not backwards:
     * the first peer credited is the next one seen advertising a checkpoint that holds the
     * bundle — at most one heartbeat interval away on a live topic. Idempotent.
     */
    trackOwnBundle(cid: CID): void;

    /**
     * Fired when incoming votes change the state; `tally` carries the freshly recomputed
     * ranking. Background check settlements fire it too: a cold join emits a first tally with
     * `chainVerified: false` rows immediately, then re-emits as the batched gate reads and name
     * resolutions land (see DESIGN.md "Background chain verification").
     */
    on(event: "update", cb: () => void): void;
    /**
     * Fired on a contest-level failure: the tally's chain read throws, the background chain
     * verifier hits an infra-class failure (RPC/resolver down — its bundles stay pending and
     * retry, but the degradation is surfaced here instead of silently stalling), or a deferred
     * check evicts THIS wallet's own published vote (`VoteEvictedError` — the same error the
     * publishing `ContestVote` emits; here so a long-lived view hears it too).
     */
    on(event: "error", cb: (error: unknown) => void): void;
}

/** One publishable ballot for a contest. Create it, then `publish()`. */
export interface ContestVote {
    /** The `contestId` this ballot targets. */
    readonly contestId: string;
    /** The gossipsub topic the bundle publishes to. */
    readonly topic: string;
    /** The votes this ballot will sign and broadcast (empty array = a withdrawal). */
    readonly votes: readonly Vote[];
    /**
     * The wallet that signs this ballot. Identity is per-ballot, not per-voter: one
     * `PubsubVoter` on the host's shared node publishes for as many wallets as the host holds
     * keys for, and the address recovered from the signature is the only voter identity there
     * is (see DESIGN.md "Identity: the voting wallet, nothing else").
     */
    readonly signer: VoteSigner;
    /** Where in the publish lifecycle this ballot is. */
    readonly publishingState: PublishingState;
    /** The signed bundle, once `publish()` has produced it (`undefined` before then). */
    readonly bundle: VotesBundle | undefined;
    /**
     * This ballot's deferred-check state — which of the two network checks have settled — or
     * `undefined` before it is signed, and once the bundle has left the working set (evicted or
     * expired). The detail behind `"verified-locally"`, for a UI that wants to say WHICH check is
     * still outstanding rather than just "pending".
     */
    readonly checks: BundleChecks | undefined;

    /**
     * Sign the votes into a bundle for the current bucket, add it to the local CRDT, and broadcast
     * it once as a live delta. Joins the topic first if needed. Resolves a {@link PublishOutcome}:
     * the `VotesBundle` (whose `blockNumber` the client uses to schedule its own refresh — see
     * {@link republishIntervalBuckets}) plus `recipientCount`, the number of peers gossipsub sent
     * the vote directly to. Emits `publishingstatechange` as it goes; throws (and emits `error`) on
     * failure: `InvalidCommunityNameError` when a vote's carried `community.name` definitively does
     * not resolve to its claimed `publicKey` (checked BEFORE signing or joining — every verifier
     * drops such a bundle silently, so it is refused here instead of published into a network-wide
     * silent drop; a resolver outage does not block the publish). A failure after signing (the
     * broadcast threw, or a `stop()`/`destroy()` left the topic while the wallet was signing) also
     * takes the vote back out of the local tally: nothing reached the network. This library does not re-publish: to keep the vote alive, call `publish()`
     * again before it expires.
     */
    publish(): Promise<PublishOutcome>;

    /** Fired on each `publishingState` transition. */
    on(event: "publishingstatechange", cb: (state: PublishingState) => void): void;
    /**
     * Fired if publishing fails — including POST HOC, after `publish()` resolved: gossipsub
     * peers reject a bad bundle silently, but this node runs the same deferred checks (gate
     * chain read, name resolution) on its own publish, and if they evict it a `VoteEvictedError`
     * fires here (and `publishingState` flips to `"failed"`) carrying the exact verdict every
     * honest verifier would produce. See DESIGN.md "Background chain verification".
     */
    on(event: "error", cb: (error: unknown) => void): void;
}

/** The factory: one set of injected dependencies, many contests. */
export interface VoteClient {
    /**
     * Create the reactive read view for one contest from its full criteria document. The document
     * is strictly validated (`CriteriaSchema` + the rule registry — an unimplemented rule throws
     * `UnknownRuleError`) and its topic derived (`topic = CID(dag-cbor(criteria))`). Returns the
     * stable per-topic object (one CRDT/engine per topic per node), so repeated calls with
     * byte-identical criteria return the same `Contest`.
     */
    createContest(args: { criteria: Criteria }): Promise<Contest>;
    /**
     * Create a publishable ballot for one contest, validated and addressed exactly like
     * `createContest`. Each call returns a fresh `ContestVote` over the shared per-topic engine;
     * pass `votes: []` to build a withdrawal.
     *
     * The `signer` is per-ballot, and required. Identity belongs to the vote rather than to the
     * client, so one voter on the host's shared node can publish for several wallets; and a
     * ballot that cannot be signed has nothing to show (every other field on it is
     * publish-derived), so reading a contest is `createContest`'s job, not this one's.
     */
    createContestVote(args: { criteria: Criteria; votes: Vote[]; signer: VoteSigner }): Promise<ContestVote>;
    /**
     * Leave every topic this client joined, resetting each read view so it can `update()` again.
     * The checkpoint fetch responder unregisters itself once the last topic is left (see
     * `PubsubVoter`'s lazy responder lifecycle). The client stays fully reusable — call
     * `createContest` / `update()` after.
     */
    stop(): Promise<void>;
    /**
     * Synchronous GC retention check for joined contests: admitted bundles (including
     * pending verification and fallback winners) and the last encoded checkpoint.
     * Compares multihashes, since filesystem stores may enumerate another CID codec.
     * Recheck immediately before deletion under the host's blockstore lock; protect
     * in-flight reads/writes, other users of a shared store, and a grace period for
     * superseded checkpoints. No I/O and no permission to delete a shared store's data.
     */
    retainsBlock(cid: CID): boolean;
    /**
     * Terminal teardown (mirrors pkc-js `destroy`): leave every topic, unregister the fetch
     * responder, and mark the voter and all its contests destroyed. Unlike `stop`, this is NOT
     * reusable — every subsequent `createContest` / `createContestVote`, and any pre-existing
     * `Contest.update()` / `ContestVote.publish()`, throws `VoterDestroyedError`. Construct a new
     * `PubsubVoter` to participate again. There is no store to dispose (republishing / persistence
     * is the client's concern).
     */
    destroy(): Promise<void>;
}

/** Construction options for {@link PubsubVoter}. */
export interface PubsubVoterOptions {
    /**
     * The host's running Helia node (the value `createHelia` returns; for pkc-js it is
     * `pkc.clients.libp2pJsClients[key].heliaNode`). The only host-node seam, passed
     * directly with no adapter. It MUST carry a gossipsub service at
     * `libp2p.services.pubsub`, a usable `blockstore`, and a libp2p fetch service at
     * `libp2p.services.fetch`; the constructor throws `MissingPubsubError` /
     * `MissingBlockstoreError` / `MissingFetchError` otherwise (a plain Helia node has
     * no pubsub). The library never starts or stops this node.
     */
    helia: HeliaInstance;
    /**
     * Resolves the chain a contest counts in (`criteria.bucketChainId`) to a viem
     * `PublicClient`. Which RPC gateway to use is THIS client's setting — RPC URLs
     * are deliberately not part of the criteria document, so this factory is where the host
     * maps chain ids to the endpoints it trusts. Return one shared client per chain (memoized),
     * and `undefined` for a chain with no RPC configured — `createContest` /
     * `createContestVote` then throws `MissingChainClientError` (recuse, don't miscount).
     * See `ChainClientFactory` (src/chain/types.ts) for the full contract.
     */
    chains: ChainClientFactory;
    /** Rule overrides that shadow built-ins by `type` (a flat `type -> rule` map). */
    rules?: RuleRegistry;
    /**
     * Community-name resolvers, same instances a host gives pkc-js (e.g.
     * `@bitsocial/bso-resolver` for `name.bso`). The tally resolves each vote's
     * `community.name` claim through the resolvers whose `canResolve` matches and drops
     * bundles whose name does not resolve to the claimed `publicKey`. Several resolvers
     * for one TLD (one `BsoResolver` per RPC URL, say) are a REDUNDANT set: they are asked
     * one at a time in this order, the first to ANSWER is final (a record or "no record"),
     * and only a throw moves on to the next — one that threw is tried last for a minute.
     * When all of them throw, the background verifier keeps the bundle pending and the
     * contest emits one `AllNameResolversFailedError` per retry round (a LIVE gossip vote
     * is `ignore`d by the forward-gate instead: nothing retained, no error) (`details.resolverErrors` holds what
     * each one threw, keyed by the resolver's `key`). Omit only
     * if no contest's votes carry names — with no resolver for a carried name's TLD,
     * the claim cannot be verified and the bundle is dropped (never counted unchecked).
     * `BsoResolver` >= 0.2.0 handles `.bso` only (the BSIP-13 registry; ENS is gone).
     */
    nameResolvers?: NameResolver[];
    /**
     * Where the voter logs, the same shape as pkc-js's `logger` option. Pass `instance` to log
     * into a logger the host already owns — `logger: { instance: pkc.logger }` puts the voter's
     * lines in the same buffer as pkc-js's. Omitted ⇒ the voter creates its own root with
     * `createLogger({ buffer })`. Either way the root is readable as {@link PubsubVoter.logger},
     * and every line sits under the `pubsub-voting` namespace.
     *
     * Today the library logs nothing of its own: the logger exists to be handed to the
     * injected `nameResolvers`, whose API requires one (each gets the child
     * `pubsub-voting:name-resolver:<key>`).
     */
    logger?: {
        /** An existing `@pkcprotocol/pkc-logger` logger to log into. */
        instance?: Logger;
        /** Buffer bound for the root the voter creates; ignored when `instance` is given. */
        buffer?: { maxBytes: number };
    };
    /**
     * Delegated Routing V1 router base URLs to ANNOUNCE provider records to (signed
     * `PUT /routing/v1/providers/` requests of at most 100 CIDs, across all joined contests:
     * each contest's criteria CID + current checkpoint root + chunk CIDs — hourly, debounced
     * on checkpoint/root changes, and on `self:peer:update` address changes). Absent or empty
     * means never announce — the default, correct for plain clients: only a publicly dialable
     * node (a seeder) should set this, and the browser build never announces regardless (the
     * announcer is a Node-only module, stubbed inert by the package.json `browser` remap).
     * QUERYING needs no URLs here — `#discoverProviders` rides the injected node's
     * `libp2p.contentRouting`, which the host wires its routers into; this option exists only
     * because the host's content router may have no working announce path (upstream's `provide()` is
     * a noop). See
     * DESIGN.md "Deferred pkc-js work", provider-record announces.
     */
    httpRouterUrls?: string[];
    /**
     * Directory for the voter's persistent state, the pkc-js `dataPath` equivalent: the
     * gate-result and name-resolution caches, plus each joined contest's **checkpoint
     * snapshot** — the node's own last fully-verified winner-set, written debounced on
     * changes and reloaded at join, so a seeder restarting with no other peer online does
     * not lose the tally. On Node this is better-sqlite3 databases under
     * `{dataPath}/lru-storage/` plus `{dataPath}/checkpoints.db`; in the browser the path
     * is ignored and everything lives in IndexedDB (via localforage) either way. Defaults
     * to `{cwd}/.bitsocial-pubsub-voting` on Node. Pass `false` for in-memory-only (no
     * disk, no IndexedDB — the pkc-js `noData` equivalent): nothing survives the process,
     * but nothing is written either. A seeder should ALWAYS set a stable path.
     */
    dataPath?: string | false;
}

interface ResolvedDeps {
    helia: HeliaInstance;
    /** The node's gossipsub service, validated once at construction. */
    pubsub: PubsubService;
    /** The node's blockstore, validated once at construction. */
    blockstore: BlockstoreLike;
    /** The node's libp2p fetch service (root-record pull), validated once at construction. */
    fetch: FetchServiceLike;
    chains: ChainClientFactory;
    /** Built-ins with any host overrides merged in (overrides shadow by `type`). */
    registry: RuleRegistry;
    /** Community-name resolvers for verifying `community.name` claims at tally time. */
    nameResolvers: NameResolver[];
    /** The per-resolver loggers handed to every `resolve` call (verify/name-resolution-cache.ts). */
    nameResolverLogs: NameResolverLogs;
    nameResolverHealth: NameResolverHealth;
    /**
     * Engine → voter notifications, fired exactly once per real topic join / leave transition.
     * They drive the voter's lazy fetch-responder lifecycle: the responder is registered while
     * at least one engine is joined, so a node serves root records for exactly the contests it
     * participates in, for exactly as long as it participates.
     */
    onTopicJoined: () => void;
    onTopicLeft: () => void;
    /**
     * Engine → voter notification that the checkpoint winner-set changed (any merge, publish,
     * chase admit, or background settlement — the same transitions that dirty the on-demand
     * encode cache). Drives the provider-record announcer's debounced re-announce, so router
     * records track the current root without polling. A cheap no-op when no announcer is
     * configured.
     */
    onCheckpointChanged: () => void;
    /**
     * Voter-wide per-peer budget for cold-start root fetches: runs `task` once fewer than
     * {@link COLD_START_PEER_FETCH_LIMIT} fetches to `peerId` are in flight across ALL engines,
     * so a directory-wide join never trips a peer's per-protocol inbound-stream cap by itself.
     * Lives on the voter (not the engine) because the cap it protects is per peer, not per topic.
     */
    fetchBudget: <T>(peerId: string, task: () => Promise<T>) => Promise<T>;
    /**
     * Fetch one contest's root record from a peer, batched voter-wide: concurrent pulls against the
     * same peer collapse into a single bulk request (see {@link makeRootPuller}). Engines call this
     * instead of the fetch service directly, so a directory-wide cold start costs one round trip per
     * peer rather than one per contest. Returns the encoded record, or `undefined`/`null` when the
     * peer has none for that topic.
     */
    pullRoot: (peer: PeerId, topic: string) => Promise<Uint8Array | undefined | null>;
    /**
     * Read one chain's current head block number, coalescing concurrent callers onto a single
     * in-flight `getBlockNumber` (keyed on the shared client instance). A directory-wide burst of
     * tally recomputes — every one of which refreshes its expiry bucket (see
     * {@link ContestEngine#refreshBucket}) — shares one head read per chain instead of each firing
     * its own, without ever serving a stale head to a later read. See {@link makeHeadReader}.
     */
    requestHead: ReturnType<typeof makeHeadRequests>;
    /**
     * The voter's persisted gate results, shared across ALL contests (keys carry each
     * contest's rule hash, so two contests over one gate — a 5chan-style directory — share
     * each other's reads; different rules cannot collide). See rules/cache.ts.
     */
    gateStore: LruStorage;
    /** The voter's persisted name resolutions, shared across all contests (pkc-js rule). */
    nameResolutionCache: NameResolutionCache;
    /**
     * The voter's persisted checkpoint snapshots, one blob per topic: each engine's own last
     * fully-verified checkpoint, written debounced on winner-set changes and reloaded at
     * `join()`, so a seeder restarting with no other peer online does not lose the tally
     * (see DESIGN.md "Persistent caches", checkpoint snapshots).
     */
    snapshots: SnapshotStorage;
}

/**
 * LRU bound for the voter's persisted gate results (all contests share the store; entries are a
 * short key + a decimal score, so this is single-digit MB at worst). Deliberately far above the
 * name cache's pkc-js-parity 5000: one directory join can write `boards × wallets` entries in a
 * bucket, and the deterministic sample-block purge (not this bound) is the intended eviction.
 */
const GATE_RESULTS_MAX_ITEMS = 50_000;
/** LRU bound for persisted name resolutions — pkc-js's `CACHE_MAX_ITEMS` for the same cache. */
const NAME_RESOLUTIONS_MAX_ITEMS = 5_000;
/** Hard per-message validation deadline (ms): the 10s budget for the verify pipeline in the gate. */
const GATE_TIMEOUT_MS = 10_000;
/** Concurrent in-flight verifications across the gate (chain reads + name resolution are RPC). */
const GATE_CONCURRENCY = 8;
/** Per-peer rate window for bundle-kind messages: how many one peer may make us validate per interval. */
const GATE_RATE = { limit: 256, intervalMs: 10_000 };
/**
 * Per-peer rate window for root-kind messages. An honest heartbeat is ~1 per 10 minutes (plus a
 * divergence response), so 4/min is ≫ any honest rate while flattening a root spray.
 */
const GATE_ROOT_RATE = { limit: 4, intervalMs: 60_000 };
/** Cold-join fan-out: how many peers (per discovery source) we ask for their root record on start. */
const COLD_START_PEERS = 4;
/**
 * Deadline (ms) for the cold-join HTTP content-router lookup. `findProviders` over a delegated
 * router is a network call that can stall; on expiry the abort ends it and cold-start falls back to
 * whatever the gossipsub-subscriber source and live gossip provide.
 */
const COLD_START_ROUTER_TIMEOUT_MS = 10_000;
/**
 * Per-provider dial deadline (ms) for cold-join discovery source 2. Each provider dial shares the
 * router-lookup {@link COLD_START_ROUTER_TIMEOUT_MS} signal, but is ALSO bounded on its own by this
 * shorter timeout — because a browser WSS dial can HANG (neither resolve nor reject) indefinitely,
 * and since the root-record `pull` only runs after the dial await settles, a hung dial otherwise
 * gates the pull for the full 10s router timeout even when a connection to that peer opens by other
 * means in the meantime. Measured in production browser traces: 4 of 32 recent cold-start rounds hit
 * the hang, turning ~6s loads into 8.7–22s totals. Bounding the dial at 3s lets the catch swallow the
 * timeout and fire `pull` at ≤3s instead of ≤10s; only the dial is cut, never the pull.
 */
const COLD_START_DIAL_TIMEOUT_MS = 3_000;
/**
 * Root-record heartbeat interval (ms): 10 minutes — the IPNS-over-pubsub rebroadcast default
 * (`go-libp2p-pubsub-router`) — jittered ±25% per firing, with suppression on top (skip when a
 * matching root was heard this interval) so a converged topic stays near-silent. See DESIGN.md
 * "Checkpoints" and "Transport constants (v1)".
 */
const HEARTBEAT_INTERVAL_MS = 600_000;
/**
 * Cold-join fetch retry. A shared seeder registers `@libp2p/fetch` with libp2p's default per-protocol
 * `maxInboundStreams` (32 in libp2p 3.3.4), so when a cold peer joins a whole directory at once — one
 * root-record fetch per contest, fired concurrently — the node serves the first 32 and *resets* the
 * rest, and libp2p surfaces the reset as a thrown fetch. Without a retry those boards silently never
 * pull their checkpoint (measured: a naive 63-board join converges only 32/63).
 *
 * The cap is not just briefly exceeded — while more boards want to fetch than the node has slots, it
 * stays *saturated*: every freed slot is instantly retaken, so a fixed handful of retries can lose the
 * race and still strand a board (measured: 5 attempts → 53/63). So we retry a THROWN fetch until a
 * **deadline**, with full-jittered exponential backoff: the jitter spreads retries across the freeing
 * slots and the deadline guarantees a board keeps trying until it wins one, while still bounding a
 * genuinely unreachable peer (cold-start is best-effort — live gossip and the heartbeat converge it
 * regardless). Only a throw retries; a value or a definitive `undefined`/`null` ("no record") is
 * returned as-is. See DESIGN.md "Deferred pkc-js work".
 */
const COLD_START_FETCH_DEADLINE_MS = 30_000;
const COLD_START_FETCH_BACKOFF_MS = 400;
const COLD_START_FETCH_BACKOFF_CAP_MS = 4_000;
/**
 * Per-peer budget for concurrent cold-start root fetches, shared across ALL contests on one
 * voter (see {@link ResolvedDeps.fetchBudget}). The retry above rides out a saturated responder,
 * but a directory-wide join should not be the one saturating it: this budget caps how many fetch
 * streams *we* hold open to any single peer, under libp2p's default per-protocol caps (32 inbound
 * on the responder, 64 outbound on us — both enforced PER CONNECTION per direction, so one
 * connection's budget is exactly the scope of the remote cap; other users of a shared seeder
 * arrive on their own connections and do not eat these slots). 24 rather than the full 32
 * because running at the cliff still resets: our slot frees when the response lands, but the
 * responder only decrements its count when it sees the stream *close*, so back-to-back reuse
 * races that bookkeeping — and the same connection can carry fetch streams this budget cannot
 * see (the host's own IPNS-over-pubsub record fetches ride the same protocol; so would a second
 * voter on the shared node). The retry covers those residuals. Excess contests queue per peer
 * instead of getting reset — and because cold-start also shuffles which peers it asks (see the
 * shuffle in `#coldStart`), a multi-peer topic spreads a directory join across serving peers
 * instead of funnelling every contest through the same first-listed peer's cap while the
 * others idle.
 */
const COLD_START_PEER_FETCH_LIMIT = 24;
/**
 * How long after `join()` the cold-start pull stays armed on gossipsub's `subscription-change`
 * (see `#armSubscriptionRepull`). One heartbeat interval: the window exists to close the
 * join-races-subscription-gossip gap (issue #15), and past the first heartbeat the passive
 * root-record heartbeat covers divergence detection anyway — an unbounded listener would
 * instead pay one root fetch per churning subscriber for the node's whole lifetime.
 */
const COLD_START_REPULL_WINDOW_MS = HEARTBEAT_INTERVAL_MS;
/**
 * Debounce (ms) for persisting the checkpoint snapshot after a winner-set change, mirroring the
 * announcer's cadence on the same transition: a gossip burst costs one write per window, and
 * `leave()` flushes whatever is still pending so a clean shutdown never loses the tail.
 */
const SNAPSHOT_DEBOUNCE_MS = 10_000;
/**
 * How long to wait before re-attempting the bundles a snapshot restore could not admit for a
 * TRANSIENT reason — an RPC outage during a seeder's boot burst, or a gating-chain head that has
 * not yet reached a bundle's sample bucket (see {@link ContestEngine.#restoreSnapshot}). Backs off
 * exponentially to {@link RESTORE_RETRY_CAP_MS} and keeps retrying while joined: giving up would
 * mean either abandoning those votes or suppressing this topic's snapshot writes forever, and a
 * retry costs one head read against a memoized bucket, so the patient option is also the cheap one.
 */
const RESTORE_RETRY_MS = 30_000;
const RESTORE_RETRY_CAP_MS = 600_000;
/**
 * Snapshot write attempts (one per debounce window) before leaving it to the next winner-set
 * change. A store that fails every write must not spin, but a topic quiet enough to never change
 * again must not keep a stale snapshot forever because ONE write failed (issue #45).
 */
const SNAPSHOT_WRITE_ATTEMPTS = 3;
/**
 * Retry delay after a failed tally recompute (a head or tie-break block read that threw), doubling
 * per consecutive failure up to {@link TALLY_RETRY_CAP_MS} — the background verifier's backoff. The
 * recompute is otherwise only re-run by the next state change, which a quiet topic may not see for
 * hours, so without a retry one RPC error left `Contest.tally` stale that long.
 */
const TALLY_RETRY_MS = 2_000;
const TALLY_RETRY_CAP_MS = 60_000;
/** Per-root chase deadline (ms): a multi-block directed-bitswap pull, coarser than one message. */
const CHASE_TIMEOUT_MS = 30_000;
/** Concurrent root chases; a spray of divergent roots queues, never floods. */
const CHASE_CONCURRENCY = 2;
/**
 * Chase-session provider slots above the advertiser seeds: the headroom keeps the session's
 * background provider discovery running, so the HTTP routers are queried ONCE per chased root —
 * in parallel with the seeded wants, instead of once per block — and a provider found there
 * (a seeder announcing root/chunk records need not be a topic subscriber) joins the pull if the
 * advertiser drops mid-chase. See DESIGN.md "Block pull".
 */
const CHASE_SESSION_PROVIDER_HEADROOM = 1;
/**
 * Bound on the per-contest peer→last-advertised-root map that seeds chase sessions (insertion-
 * refreshed, oldest evicted): enough for any real topic mesh, small enough that a peer-id spray
 * cannot grow memory.
 */
const PEER_ROOTS_MAX = 256;
/**
 * How many distinct chased roots we remember the contents of, for peer-checkpoint attribution
 * ({@link ContestEngine.checkpointPeersFor}). Bounded for the same reason as {@link PEER_ROOTS_MAX}:
 * a busy topic mints a new root on every admitted vote, so an unbounded index would grow with
 * traffic forever. Forgetting a root only costs attribution for peers still advertising it — the
 * next chase of a newer root re-establishes it.
 */
const DECODED_ROOTS_MAX = 64;
/**
 * How long a gating-chain head read stays fresh (ms) for the gate's freshness guard. Steady-
 * state votes cost no read (they resolve against the cached bucket); only a look-ahead bundle
 * consults the head, and this TTL caps that to ≤1 `getBlockNumber` per window under a flood of
 * future-dated bundles.
 */
const HEAD_BUCKET_TTL_MS = 1_000;

/**
 * The {@link ResolvedDeps.fetchBudget} factory: one `pLimit(limitPerPeer)` per peer id, created on
 * first use and dropped once its queue drains, so a long-lived voter does not accumulate limiters
 * for every peer it ever cold-started against.
 */
function makePerPeerBudget(limitPerPeer: number): <T>(peerId: string, task: () => Promise<T>) => Promise<T> {
    const limiters = new Map<string, ReturnType<typeof pLimit>>();
    return async (peerId, task) => {
        let limiter = limiters.get(peerId);
        if (limiter === undefined) {
            limiter = pLimit(limitPerPeer);
            limiters.set(peerId, limiter);
        }
        try {
            return await limiter(task);
        } finally {
            if (limiter.activeCount === 0 && limiter.pendingCount === 0) limiters.delete(peerId);
        }
    };
}

/**
 * The {@link ResolvedDeps.requestHead} factory: coalesce CONCURRENT `getBlockNumber` calls to one chain
 * onto a single in-flight read, keyed on the client instance (a `WeakMap`, so a chain the voter stops
 * using is collected). It deliberately does NOT cache across time — the moment a read settles its
 * slot clears, so the next caller reads a fresh head. Only callers that arrive WHILE a read is in
 * flight share it.
 *
 * In-flight sharing curbs the cold-start `getBlockNumber` storm. Every tally recompute refreshes its
 * expiry bucket off the gating chain's head, and a directory join drives ~4 recomputes per contest (a
 * chased-bundle admit plus two deferred-check settlements) across dozens of contests that all share
 * ONE gating-chain client — so the reads land in overlapping bursts. Measured on the production 5chan
 * cold start (63 contests, Chromium): 252 `readHead` calls collapse to 66 actual `getBlockNumber`
 * posts (−74%), a real cut in redundant RPC to the shared endpoint (which the read coalescer's own
 * notes show throttles concurrent posts) and in main-thread promise churn.
 *
 * It is NOT a first-tally latency win, and the commit is careful not to claim one: the first contest
 * to admit still awaits its own (uncoalesced) head read on the critical path, and the measured
 * bulk→first-tally wall is unchanged within noise — that window is network- and scheduling-bound, not
 * head-read-bound (the 82s of `getBlockNumber` "wall" a naive probe attributes here is an async-overlap
 * artifact: the true per-read CPU is negligible). This is a load/tidiness fix, banked because the
 * redundancy is real and the change is cheap and safe.
 *
 * Coalescing is correct here without any staleness: `getBlockNumber` is a pure current-head read, so
 * two callers overlapping in time genuinely want the same answer. A settled result is never reused, so
 * a later recompute after the head has moved still sees the move (the expiry tests pin this), and a
 * REJECTED read clears its slot too, so a transient RPC failure is retried on the next call rather than
 * shared by latecomers to the same failed read.
 */
export function makeHeadReader(): HeadReader {
    const request = makeHeadRequests();
    return (chain, opts) => request(chain, opts).head;
}

interface HeadReadOptions {
    maxAgeMs?: number;
    signal?: AbortSignal;
}

export type HeadReader = (chain: ChainClient, opts?: HeadReadOptions) => Promise<bigint>;

interface HeadRequest {
    order: number;
    head: Promise<bigint>;
}

/** Coalesced callers and bounded-age cache hits keep the original provider request's order. */
function makeHeadRequests() {
    let order = 0;
    const inFlight = new WeakMap<ChainClient, HeadRequest>();
    const lastSettled = new WeakMap<ChainClient, { request: HeadRequest; at: number }>();
    return (chain: ChainClient, opts?: HeadReadOptions & { direct?: boolean }): HeadRequest => {
        // Signing needs its own fresh sample and does not populate the shared cache.
        if (opts?.direct) return { order: ++order, head: chain.getBlockNumber() };
        if (opts?.maxAgeMs !== undefined) {
            const sample = lastSettled.get(chain);
            if (sample !== undefined && Date.now() - sample.at <= opts.maxAgeMs) return sample.request;
        }
        let request = inFlight.get(chain);
        if (request === undefined) {
            const started = { order: ++order, head: chain.getBlockNumber() };
            request = started;
            inFlight.set(chain, started);
            // A stopped join can retire its request before it settles. A late result
            // owns neither the next request's slot nor the heartbeat's last sample.
            started.head.then(
                () => {
                    if (inFlight.get(chain) !== started) return;
                    lastSettled.set(chain, { request: started, at: Date.now() });
                    inFlight.delete(chain);
                },
                () => {
                    if (inFlight.get(chain) === started) inFlight.delete(chain);
                }
            );
        }
        const signal = opts?.signal;
        if (!signal) return request;
        // Retire only this slot. A sibling still waits for the original answer,
        // even if the host reuses its promise for another request.
        const pending = request;
        const head = new Promise<bigint>((resolve, reject) => {
            const cancel = (): void => {
                if (inFlight.get(chain) === pending) inFlight.delete(chain);
                reject(signal.reason);
            };
            pending.head.then(resolve, reject).then(() => signal.removeEventListener("abort", cancel));
            // For a join already queued when stop ran, preserve an immediate RPC failure.
            if (signal.aborted) queueMicrotask(cancel);
            else signal.addEventListener("abort", cancel, { once: true });
        });
        return { order: pending.order, head };
    };
}

/**
 * How long the root-record batcher holds a peer's first request open, waiting for its siblings.
 * A directory join fans out in one tick, so this only has to survive the microtask queue and the
 * engines' pre-fetch awaits; it is latency added to every cold start, so it stays small.
 */
const BULK_ROOTS_COALESCE_MS = 50;
/**
 * How long a decoded (non-empty) bulk answer stays reusable for later pulls against the same peer.
 * A directory cold start does NOT arrive in one batch: each contest's pull fires when its own
 * router lookup returns, and lookups straggle over seconds — measured against production, a
 * 63-contest cold start coalesced into 3 batches, the last two refetching the byte-identical
 * answer (and the first tally waited on batch 3, not batch 1). Within this window a straggler is
 * served from the previous answer without touching the wire. Staleness is bounded and harmless:
 * a root is an unverifiable hint wherever it comes from, a re-pull that chases an already-chased
 * root dedups in the chaser, and real divergence is what the 10-minute heartbeat exists for.
 * Empty answers are never cached ("I serve nothing yet" expires in seconds on a booting seeder).
 */
const BULK_ROOTS_CACHE_MS = 10_000;
/** Bound on cached bulk answers (one per peer): cold start touches a handful of peers, not 32. */
const BULK_ROOTS_CACHE_MAX_PEERS = 32;

/**
 * A fetch-protocol ERROR response — the peer received the request and refused the key — as opposed
 * to a transport-level failure (a stream reset, a dial failure, a timeout). `@libp2p/fetch` answers
 * the ERROR status (not NOT_FOUND) whenever it has NO lookup function registered for the requested
 * key's prefix at all, and surfaces it to the caller as a thrown `ProtocolError` (from
 * `@libp2p/interface`). Detected by `name` rather than `instanceof` so a duplicated
 * `@libp2p/interface` copy in the dependency tree cannot defeat the check (libp2p sets these names
 * exactly so cross-package callers can match them). See {@link makeRootPuller}'s `flush`: a bulk
 * fetch that hits this is a peer serving its root records under a narrower/foreign prefix (or under
 * no bitsocial prefix yet), and must fall back to the per-topic key instead of being retried to the
 * cold-start deadline as if it were unreachable.
 */
function isFetchProtocolError(error: unknown): boolean {
    return error instanceof Error && error.name === "ProtocolError";
}

/** The seams a bulk answer feeds beyond its own waiters (both optional; see {@link makeRootPuller}). */
interface RootPullerHooks {
    /**
     * Store one hash-verified inlined chunk block (see `BulkFetchRootRecord.chunkBlocks`). Wired to
     * the host blockstore so the subsequent chase resolves every chunk locally instead of over
     * bitswap. Blocks are verified against their CID BEFORE this is called.
     */
    putBlock?: (cid: CID, bytes: Uint8Array) => Promise<void>;
    /**
     * Hand a record to a contest that did NOT ask for it. A bulk answer names every contest the
     * peer serves — not just the batch that happened to ask — and a directory cold start straggles
     * (each contest pulls only after its own discovery returns), so without this the contests whose
     * router lookup drew a slow path sit idle next to an answer that already covers them. `encoded`
     * is the same re-encoded record bytes a waiter would have received.
     */
    onRecord?: (peer: PeerId, topic: string, encoded: Uint8Array) => void;
}

/**
 * The {@link ResolvedDeps.pullRoot} factory: turn N per-contest root fetches against one peer into
 * ONE bulk fetch (see {@link BULK_ROOTS_FETCH_KEY}), transparently to the engines.
 *
 * Requests to the same peer that arrive within {@link BULK_ROOTS_COALESCE_MS} share one bulk
 * request. Its answer is authoritative for what it contains: a topic PRESENT resolves to that
 * record, and a topic ABSENT from a non-empty answer resolves to "no record" — the peer told us it
 * does not serve that contest, and re-asking individually would rebuild the very fan-out this
 * exists to remove.
 *
 * The one case that does fall back is a peer that answers the bulk key with NOTHING. Those waiters
 * re-issue per-topic fetches — and that verdict is deliberately NOT remembered.
 *
 * Not remembering looks wasteful and is the important part. "Nothing" does not only mean "old
 * peer": the responder registers lazily on the first topic join, so a node that has not joined
 * anything yet has no handler for this prefix at all and answers nothing for a reason that expires
 * in seconds. Caching that verdict would strand a browser that happened to probe a seeder mid
 * startup on the per-contest path for its whole session, long after the seeder began serving the
 * whole directory in one reply. Re-probing per batch costs one wasted round trip per batch against
 * a genuinely old peer (measured: ~3 batches in a cold start) and self-heals against a young one,
 * which is the better trade in both directions.
 *
 * Throws propagate to every waiter in the batch: the engines' own retry loop
 * (`#fetchRootWithRetry`) treats a throw as transient and backs off, which is the correct response
 * to a saturated or resetting peer whether one contest asked or sixty-three did.
 *
 * On top of the batching, one answered request is squeezed for everything it is worth, because a
 * directory cold start does NOT arrive as one tidy batch — each contest pulls only when its own
 * router lookup returns, and lookups straggle over seconds (measured: 3 batches, the last two
 * refetching the byte-identical answer while the first tally waited on them):
 *
 *   - a fresh non-empty answer is CACHED ({@link BULK_ROOTS_CACHE_MS}), so a straggler's pull is
 *     served without touching the wire;
 *   - a pull arriving while a bulk request is already in flight JOINS it;
 *   - topics present in the answer that nobody in the batch asked about fan out to their engines
 *     through {@link RootPullerHooks.onRecord}, so the slowest lookup no longer gates the last
 *     contest's chase;
 *   - inlined checkpoint chunk blocks are hash-verified and stored through
 *     {@link RootPullerHooks.putBlock} BEFORE any waiter resolves, so the chases the answer
 *     triggers find their blocks locally instead of over bitswap.
 */
function makeRootPuller(fetch: FetchServiceLike, hooks: RootPullerHooks = {}): (peer: PeerId, topic: string) => Promise<Uint8Array | undefined | null> {
    type Waiter = { topic: string; resolve: (value: Uint8Array | undefined | null) => void; reject: (error: unknown) => void };
    /** A decoded answer with inline blocks already stripped (verified + stored via `putBlock`). */
    type StrippedRecords = Record<string, FetchRootRecord>;
    const batches = new Map<string, { waiters: Waiter[]; timer: ReturnType<typeof setTimeout> }>();
    /** Non-empty answers kept for {@link BULK_ROOTS_CACHE_MS} so stragglers skip the wire. */
    const cached = new Map<string, { at: number; records: StrippedRecords }>();
    /** In-flight bulk requests: a pull arriving mid-request joins it instead of starting another. */
    const inflight = new Map<string, Promise<StrippedRecords | null>>();

    const fetchOne = async (peer: PeerId, topic: string) => await fetch.fetch(peer, rootFetchKey(topic));

    const serve = (waiter: Waiter, records: StrippedRecords): void => {
        const record = records[waiter.topic];
        // Re-encode rather than thread a decoded record through: the engines' pull path decodes
        // what it receives, so handing back bytes keeps the bulk and per-topic paths identical
        // (and re-validates the entry through the same schema on the way out). A topic ABSENT
        // from a non-empty answer is a definitive "no record" — the peer just told us what it
        // serves, and re-asking individually would rebuild the fan-out this exists to remove.
        if (record === undefined) {
            waiter.resolve(undefined);
            return;
        }
        try {
            waiter.resolve(encodeRootRecord(record));
        } catch (error) {
            waiter.reject(error);
        }
    };

    /**
     * Strip, verify and distribute one decoded bulk answer: inlined chunk blocks are re-hashed and
     * (only when the hash matches their record's chunk CID) stored via `putBlock` — content
     * addressing is the verification, so a lying block simply falls back to the chase — then the
     * answer is cached for stragglers and every topic nobody in this batch asked about is fanned
     * out through `onRecord`. Returns the stripped records the waiters are served from.
     */
    const accept = async (peer: PeerId, id: string, decoded: BulkRootRecords, askedTopics: Set<string>): Promise<StrippedRecords> => {
        const records: StrippedRecords = {};
        const puts: Promise<void>[] = [];
        for (const [topic, entry] of Object.entries(decoded)) {
            const { chunkBlocks, ...record } = entry;
            records[topic] = record;
            // All-or-nothing per record (mirrors the responder): a partial set cannot skip the
            // chase anyway, and a length mismatch means the answer is not what the encoder sends.
            if (chunkBlocks === undefined || hooks.putBlock === undefined || chunkBlocks.length !== record.chunks.length) continue;
            for (let i = 0; i < chunkBlocks.length; i++) {
                const bytes = chunkBlocks[i]!;
                const expected = record.chunks[i]!;
                puts.push(
                    (async () => {
                        try {
                            const block = await blockForBytes(bytes);
                            if (block.cid.equals(expected)) await hooks.putBlock!(block.cid, block.bytes);
                        } catch {
                            // A bad inline block contributes nothing; the chase fetches it instead.
                        }
                    })()
                );
            }
        }
        // Blocks land BEFORE any waiter resolves or record fans out, so the chases they trigger
        // find every verified chunk already local.
        await Promise.all(puts);
        if (Object.keys(records).length > 0) {
            if (cached.size >= BULK_ROOTS_CACHE_MAX_PEERS && !cached.has(id)) {
                const oldest = cached.keys().next().value;
                if (oldest !== undefined) cached.delete(oldest);
            }
            cached.set(id, { at: Date.now(), records });
        }
        if (hooks.onRecord !== undefined) {
            for (const [topic, record] of Object.entries(records)) {
                if (askedTopics.has(topic)) continue;
                try {
                    hooks.onRecord(peer, topic, encodeRootRecord(record));
                } catch {
                    // One unservable record must not stop the fan-out (mirrors `serve`).
                }
            }
        }
        return records;
    };

    const flush = async (peer: PeerId, id: string): Promise<void> => {
        const batch = batches.get(id);
        if (batch === undefined) return;
        batches.delete(id);
        const { waiters } = batch;
        const run = (async (): Promise<StrippedRecords | null> => {
            let answer: Uint8Array | undefined | null;
            try {
                answer = await fetch.fetch(peer, BULK_ROOTS_FETCH_KEY);
            } catch (error) {
                // A peer that speaks the fetch protocol but has NO lookup registered for the bulk
                // key's prefix answers with a protocol ERROR status, which `@libp2p/fetch` surfaces
                // as a thrown `ProtocolError` — NOT the `undefined` a registered-but-empty responder
                // returns for NOT_FOUND. Both mean the same thing to us ("this peer will not serve me
                // over the bulk key"), so treat the ERROR exactly like the empty answer: return null
                // and fall through to the per-topic path every root-serving peer answers. A
                // transport failure (a stream reset from a saturated inbound cap, a dial failure, a
                // timeout) is a DIFFERENT throw — never a `ProtocolError` — and must stay transient so
                // the retry loop backs off, rather than permanently downgrading a live seeder that was
                // only briefly over its stream cap to the per-topic fan-out this batching exists to
                // remove. (See isFetchProtocolError; the integration harness's per-topic-prefix seeder
                // is exactly the ERROR-answering peer this handles.)
                if (!isFetchProtocolError(error)) throw error;
                return null;
            }
            if (answer === undefined || answer === null) return null;
            // A malformed bulk answer throws here — this peer's problem, not a reason to re-ask
            // it 63 times: the throw rejects every waiter and the engines' retry loop backs off.
            return await accept(peer, id, decodeBulkRootRecords(answer), new Set(waiters.map((waiter) => waiter.topic)));
        })();
        // Registered synchronously (before any await), so a pull landing after this batch closed
        // but before the answer joins THIS request instead of opening a redundant second one.
        inflight.set(id, run);
        let records: StrippedRecords | null;
        try {
            records = await run;
        } catch (error) {
            for (const waiter of waiters) waiter.reject(error);
            return;
        } finally {
            inflight.delete(id);
        }
        if (records === null) {
            // Either a pre-bulk peer or one whose responder is not registered yet (it has joined
            // nothing so far). Indistinguishable here, and deliberately not cached as a verdict —
            // see this factory's note. Serve this batch per-topic; the next batch re-probes.
            for (const waiter of waiters) {
                fetchOne(peer, waiter.topic).then(waiter.resolve, waiter.reject);
            }
            return;
        }
        for (const waiter of waiters) serve(waiter, records);
    };

    return async (peer, topic) => {
        const id = peer.toString();
        // Freshness first: a straggler whose discovery returned after an earlier batch answered is
        // served from that answer without touching the wire (see BULK_ROOTS_CACHE_MS). Deliberately
        // asymmetric with `serve`: only a topic PRESENT in the cached answer is served from it. The
        // "absent = definitive no record" contract holds within one answer, but a cached answer
        // predates contests joined after it was taken — a fresh batch (one coalesced round trip)
        // re-asks for those instead of handing a late-created contest a stale "no" that would
        // strand it until the heartbeat.
        const fresh = cached.get(id);
        if (fresh !== undefined) {
            if (Date.now() - fresh.at <= BULK_ROOTS_CACHE_MS) {
                const record = fresh.records[topic];
                if (record !== undefined) {
                    return await new Promise<Uint8Array | undefined | null>((resolve, reject) => serve({ topic, resolve, reject }, fresh.records));
                }
            } else {
                cached.delete(id);
            }
        }
        const running = inflight.get(id);
        if (running !== undefined) {
            const records = await running; // a throw propagates: same failure the batch saw
            if (records !== null) {
                return await new Promise<Uint8Array | undefined | null>((resolve, reject) => serve({ topic, resolve, reject }, records));
            }
            return await fetchOne(peer, topic); // the in-flight probe said "no bulk" — go per-topic
        }
        return await new Promise<Uint8Array | undefined | null>((resolve, reject) => {
            const existing = batches.get(id);
            if (existing !== undefined) {
                existing.waiters.push({ topic, resolve, reject });
                return;
            }
            const timer = setTimeout(() => void flush(peer, id), BULK_ROOTS_COALESCE_MS);
            // Don't hold a Node process open for a coalesce window; no-op in the browser.
            (timer as { unref?: () => void }).unref?.();
            batches.set(id, { waiters: [{ topic, resolve, reject }], timer });
        });
    };
}

/** Fisher–Yates copy-shuffle (cold-start peer selection; see `#coldStart`). */
function shuffled<T>(items: readonly T[]): T[] {
    const out = [...items];
    for (let i = out.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        const swap = out[i]!;
        out[i] = out[j]!;
        out[j] = swap;
    }
    return out;
}

/** Lowercase `0x`-hex to bytes (for the bucket boundary block hash). */
function hexToBytes(hex: string): Uint8Array {
    const body = hex.startsWith("0x") ? hex.slice(2) : hex;
    const out = new Uint8Array(body.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(body.slice(i * 2, i * 2 + 2), 16);
    return out;
}

/**
 * One checkpoint encode: the root record, the bucket it was encoded at, its blocks, and the CIDs
 * of the bundles it holds, which is what a peer advertising the same root demonstrably holds.
 */
interface CheckpointEncode {
    record: FetchRootRecord;
    bucket: number;
    blocks: CheckpointBlock[];
    cids: ReadonlySet<string>;
}

/** One publication's callbacks. Different ballots can sign the very same bundle. */
interface PublishCallbacks {
    owner: ContestVote;
    onEvicted: (error: VoteEvictedError) => void;
    onVerified: () => void;
    onCheckpointedByPeer: () => void;
}

interface PendingPublication {
    bundle: VotesBundle;
    callbacks: PublishCallbacks;
}

/**
 * One contest's engine: joins the topic behind the validate-before-forward gate, keeps the CRDT in
 * sync (live gossip + cold-start + chase + heartbeat), computes the tally, and signs/broadcasts this
 * wallet's ballots. Internal — the public {@link Contest} and {@link ContestVote} are thin views
 * over one shared engine per topic. It does NOT keep votes alive: publishing is one-shot and the
 * client decides when to refresh (see DESIGN.md "Republishing is the client's job").
 */
class ContestEngine {
    readonly criteria: Criteria;
    readonly topic: string;

    readonly #deps: ResolvedDeps;
    readonly #criteriaCid: Uint8Array;
    /** The contest's chain id (`criteria.bucketChainId`), bound into every ballot signature. */
    readonly #chainId: number;
    /** The contest's one chain client, also the seed chain for the tally's tie-break block hash. */
    readonly #ruleChain: ChainClient;
    readonly #bucketMath: ReturnType<typeof makeBucketMath>;
    readonly #crdt: ReturnType<typeof makeVoteCrdt>;
    readonly #tally: ReturnType<typeof makeTally>;
    /** Live once joined; the gate + gossip wiring for this topic. */
    #transport: VoteTransport | undefined;
    /** True between `join()` and `leave()`; makes both idempotent so views and ballots compose. */
    #joined = false;
    /**
     * The tail of the join/leave queue: each transition starts only once the previous one settled.
     * Both bodies read {@link #joined} at entry and change shared state across awaits, so two of
     * them interleaving produced states no call order can: a leave resuming after a re-join wiped
     * the new transport (joined, nothing to publish through), or a join finding `#joined` still
     * true mid-leave returned early and the leave then unsubscribed the view that just joined.
     */
    #transition: Promise<void> = Promise.resolve();
    // Rotate at leave *request* time. Every join ahead of that leave sees the old
    // signal, and an update queued immediately afterwards sees the new one.
    #joins = new AbortController();
    /** The current transport keeps its original signal until its leave finishes. */
    #activeJoin = this.#joins.signal;
    /** The transport subscribes before the restore and head read have finished. */
    #joinReady = false;
    /**
     * True while a leave runs. It keeps {@link #transport} (and `#joined`) until its snapshot flush
     * and the unsubscribe are done, so {@link #broadcastBundle} reads this to refuse a vote whose
     * wallet answered after a `stop()`/`destroy()` had already begun taking the topic down, and
     * {@link #scheduleSnapshotWrite} to arm no write that would fire after the leave.
     */
    #leaving = false;
    /**
     * True once the owning voter was `destroy()`ed. Terminal: {@link join} then throws, so no view
     * or publication over this engine can go live again (see DESIGN.md / `VoterDestroyedError`).
     */
    #destroyed = false;

    /** Subscribers to state changes; a Contest view registers one of each. Tally recompute is gated on these. */
    readonly #updateListeners: Array<() => void> = [];
    readonly #errorListeners: Array<(error: unknown) => void> = [];
    /** The last computed tally, exposed as `Contest.tally`. */
    #cachedTally: ContestTally | undefined;
    /** Coalescing flags for the background tally recompute (one recompute per gossip burst). */
    #tallyDirty = true;
    #tallyRefreshing = false;
    /**
     * Start order of tally computes, and the newest one whose result is in {@link #cachedTally}.
     * `update()`'s initial compute runs beside the refresh loop, so two can be in flight: the one
     * that started first may finish last with an older winner set, and must not overwrite the newer.
     */
    #tallyStarted = 0;
    #tallyApplied = 0;
    /** Start order of the newest compute that failed: only a success started after it settles the retry. */
    #tallyFailed = 0;
    /**
     * The armed retry after a failed recompute; cleared by `leave()` and by a successful compute that
     * started after every failed one (an older compute finishing late predates the failure's state).
     */
    #tallyRetryTimer: ReturnType<typeof setTimeout> | undefined;
    #tallyRetryAttempts = 0;

    /**
     * Last-known current bucket on the gating chain, refreshed by {@link #refreshBucket} on
     * every chain read the engine already does (join, publish, tally). The CRDT's read-time
     * expiry filter (`current`) reads it, so decayed votes drop without a per-read chain call.
     */
    #currentBucketCache = 0;
    // A sibling leaving can retire the shared head request without cancelling our wait.
    // Order successful reads by request, not block height (the chain can move back).
    #bucketReadApplied = 0;
    /**
     * The on-demand checkpoint cache: the last encoded root record, the bucket it was encoded
     * at, and the encoded blocks themselves (also in the blockstore; kept here so the snapshot
     * writer never has to read them back through a seam that can fall back to a network want).
     * Invalidated by {@link #markStateChanged} (any merge/publish/chase admit) and by a bucket
     * advance (expiry changes the winner set without any message). See DESIGN.md "Checkpoints".
     */
    #rootRecordCache: CheckpointEncode | undefined = undefined;
    /** True when the winner-set changed since the last encode; the next `rootRecord()` re-encodes. */
    #checkpointDirty = true;
    /**
     * Encodes started so far, and which one made {@link #rootRecordCache}. Encodes overlap (each
     * awaits its block writes), and an older one that finishes last must not replace a newer cache.
     */
    #encodesStarted = 0;
    #cachedEncode = 0;
    /** Live once joined; chases advertised roots that differ from our own. */
    #chaser: RootChaser | undefined;
    /**
     * Peer id → last root that peer advertised (heartbeat, divergence response, or cold-start
     * pull), bounded by {@link PEER_ROOTS_MAX}. Chasing root R seeds its bitswap session with
     * every still-connected peer whose entry is R — the subscribers who provably converged on
     * the state being pulled — not just the hint's sender. See DESIGN.md "Block pull".
     */
    #peerRoots = new Map<string, string>();
    /** The armed heartbeat timer (jittered; see {@link #armHeartbeat}), cleared by `leave()`. */
    #heartbeatTimer: ReturnType<typeof setTimeout> | undefined;
    /** A cancelled timer, interrupted refresh or change during the drain owes leave a snapshot. */
    #snapshotDue = false;
    /** The armed (debounced) snapshot-write timer; flushed by `leave()`. See {@link #writeSnapshot}. */
    #snapshotTimer: ReturnType<typeof setTimeout> | undefined;
    /**
     * The writes that timer started, until each lands (the encode awaits chain and blockstore I/O).
     * Once the timer has fired there is nothing armed for `leave()` to flush, so `leave()` waits
     * for these instead: `PubsubVoter.destroy()` closes the store right after it returns. A set,
     * not one slot: an encode can outlast the debounce, so the next timer's write can start (and
     * even finish first) while an earlier one is still in flight.
     */
    readonly #snapshotWrites = new Set<Promise<void>>();
    /** Consecutive failed snapshot writes in the current run (see {@link SNAPSHOT_WRITE_ATTEMPTS}). */
    #snapshotWriteFailures = 0;
    /**
     * Bundles a restore decoded but could not admit for a TRANSIENT reason, awaiting
     * {@link #restoreTimer}. Non-empty means the restore is INCOMPLETE, which suppresses the
     * snapshot write: our view is missing votes the blob holds, and persisting it would overwrite
     * the good blob with the partial one — the loss the retry exists to prevent (issue #45).
     */
    #restoreBacklog: readonly VotesBundle[] = [];
    /** The initial restore is still discovering which bundles need a retry. */
    #restoringSnapshot = false;
    /** The armed restore-retry timer; cleared by `leave()`. */
    #restoreTimer: ReturnType<typeof setTimeout> | undefined;
    /** Consecutive restore retries, driving the backoff (reset by a complete restore). */
    #restoreAttempts = 0;
    /**
     * Tears down the per-join `subscription-change` re-pull (listener + window timer); set by
     * {@link #armSubscriptionRepull}, cleared by `leave()` or by the window expiring.
     */
    #subscriptionRepullDisarm: (() => void) | undefined;
    /** True when a heartbeat matching our own root was heard this interval (suppression). */
    #heardMatchingRoot = false;
    /** True once we published our record this interval (heartbeat OR divergence response). */
    #publishedRootThisInterval = false;

    constructor(criteria: Criteria, topic: string, criteriaCidBytes: Uint8Array, deps: ResolvedDeps) {
        this.criteria = criteria;
        this.topic = topic;
        this.#deps = deps;
        this.#criteriaCid = criteriaCidBytes;
        // The contest's ONE chain (`bucketChainId`): it fixes the ballot's chainId, the blocks the
        // buckets count, the block every rule is handed, and the tie-break seed. Resolved eagerly,
        // so a client with no RPC configured for it finds out at the create seam (and recuses)
        // rather than on its first verify.
        this.#chainId = criteria.bucketChainId;
        const chain = deps.chains({ chainId: this.#chainId });
        if (chain === undefined) throw new MissingChainClientError(this.#chainId);
        this.#ruleChain = chain;
        const gateRefs = gateLeaves(criteria.gate);

        this.#bucketMath = makeBucketMath(criteria.blocksPerBucket);
        const store = makeBlockstoreBundleStore(deps.blockstore);
        // The CRDT keeps a superseded bundle alive while its superseder's deferred checks are
        // pending — the fallback winner if the background verifier evicts the newer bundle — and
        // while its superseder is an own publish not yet broadcast, which a failed broadcast
        // retracts (see #unsent): the superseded vote went out earlier and is the wallet's again.
        this.#crdt = makeVoteCrdt({
            store,
            bucketMath: this.#bucketMath,
            voteExpiryBuckets: criteria.voteExpiryBuckets,
            // An add or merge can expose a winner to a concurrent prune before its caller
            // records the checks. That gap must still protect the verified predecessor.
            isProvisional: (cid) => !this.#isFullyVerified(cid) || this.#unsent.has(cid.toString())
        });

        // One memo per gate leaf (rules/cache.ts), each shared between the inline forward-gate
        // verifier and the background chain verifier so neither re-reads what the other settled —
        // layered over the voter's persistent store and namespaced by the hash of that leaf's
        // canonical rule reference + chainId. That hash is exactly the sharing boundary: two
        // contests over one gate rule (a directory of boards on the same Pass) share each other's
        // reads, while different rules, or one rule on different options, can never collide. What
        // is stored under it, and for how long, is the rule's business, not the engine's. The same
        // hash is each leaf's public `ruleId` in `checkEligibility` — NOT unique within one gate,
        // because a rule may be named in two branches, and two positions of one question SHOULD
        // share a keyspace (see `dedupeLeaves`).
        this.#gateRefs = gateRefs;
        this.#ruleIds = gateRefs.map((ref) => sha256(encodeDagCbor({ chainId: this.#chainId, rule: ref })));
        const gateCaches = this.#ruleIds.map((namespace) => makePersistentRuleCache({ store: deps.gateStore, namespace }));
        // The weight rule gets its own namespace on the same terms: its canonical reference plus
        // this contest's chain id. It reads the same chain as everything else here — a weight rule
        // on a second chain is the same open question as a gate leaf on one.
        const weight = deps.registry[criteria.weight.type];
        if (!weight) throw new UnknownRuleError("weight", criteria.weight.type);
        const weightCache = makePersistentRuleCache({
            store: deps.gateStore,
            namespace: sha256(encodeDagCbor({ chainId: this.#chainId, rule: criteria.weight }))
        });
        const verifier = makeBundleVerifier({
            criteria,
            criteriaCid: criteriaCidBytes,
            chainId: this.#chainId,
            registry: deps.registry,
            chain: this.#ruleChain,
            bucketMath: this.#bucketMath,
            nameResolvers: deps.nameResolvers,
            nameResolverLogs: deps.nameResolverLogs,
            nameResolverHealth: deps.nameResolverHealth,
            ruleCaches: gateCaches,
            nameResolutionCache: deps.nameResolutionCache,
            readHead: ({ chain }) => this.#readHead({ chain })
        });
        // The gate/transport are (re)built on join(); the crdt, caches, verifier, and background
        // verifier are stable per contest, so they survive re-joins of the topic.
        this.#cache = makeVerdictCache();
        this.#acceptedDedup = makeAcceptedDedup(this.#bucketMath);
        this.#verifier = verifier;
        this.#background = makeBackgroundVerifier({
            criteria,
            registry: deps.registry,
            chain: this.#ruleChain,
            bucketMath: this.#bucketMath,
            nameResolvers: deps.nameResolvers,
            nameResolverLogs: deps.nameResolverLogs,
            nameResolverHealth: deps.nameResolverHealth,
            ruleCaches: gateCaches,
            nameResolutionCache: deps.nameResolutionCache,
            readHead: ({ chain }) => this.#readHead({ chain }),
            cache: this.#cache,
            onGateVerified: (cid) => this.#settleCheck(cid, "chainVerified"),
            onNameResolved: (cid) => this.#settleCheck(cid, "nameResolved"),
            onEvict: (cid, verdict) => this.#evictBundle(cid, verdict),
            onError: (error) => this.#emitError(error),
            // Same admission map as the chase's `isAdmitted`: dropped on evict and on prune, so a
            // bundle whose read keeps failing leaves the queue once it expires or is superseded.
            isAdmitted: (cid) => this.#checks.has(cid.toString()),
            limit: (fn) => this.#backgroundLimit(fn),
            limitConcurrency: GATE_CONCURRENCY
        });

        this.#tally = makeTally({
            criteria,
            registry: deps.registry,
            chain: this.#ruleChain,
            bucketMath: this.#bucketMath,
            readHead: ({ chain }) => this.#readHead({ chain }),
            ruleCache: weightCache,
            current: () =>
                this.#crdt
                    .currentEntries(this.#currentBucketCache)
                    .map(({ cid, bundle }) => ({ bundle, checks: this.#checksFor(cid, bundle) })),
            bucketBlockHash: () => this.#bucketBlockHash()
        });
    }

    /** Per gate leaf: hash of its canonical rule ref + chainId — its keyspace in the shared gate store. */
    readonly #ruleIds: string[];
    /** The gate's leaf refs in document order, aligned with {@link #ruleIds}. */
    readonly #gateRefs: RuleRef[];
    readonly #cache: ReturnType<typeof makeVerdictCache>;
    readonly #acceptedDedup: ReturnType<typeof makeAcceptedDedup>;
    readonly #verifier: ReturnType<typeof makeBundleVerifier>;
    /** Deferred network checks for provisionally admitted bundles (see verify/background.ts). */
    readonly #background: BackgroundChainVerifier;
    /** Bounds the background verifier's un-batched RPC fallbacks (per-wallet reads, name lookups). */
    readonly #backgroundLimit = pLimit(GATE_CONCURRENCY);
    /**
     * Per-bundle deferred-check state, keyed by bundle CID string. Written at every admit
     * (settled for a gate-verified live bundle or a cached-verdict hit; pending for a chased
     * checkpoint bundle or this wallet's own publish), flipped by the background verifier's
     * settlements, dropped on evict/prune. The tally folds it into each row's
     * `chainVerified` / `nameResolved`, and the checkpoint encoder serves only fully
     * settled bundles (never re-serve what we have not verified).
     */
    readonly #checks = new Map<string, BundleChecks>();
    /**
     * Each ballot awaiting a verdict for this CID. A re-publish on one object replaces
     * its earlier callbacks, but a second ballot with identical bytes has its own state.
     * Peer evidence can arrive before or after the local verdict, so the two groups of
     * listeners retire independently. Eviction and pruning clear both.
     */
    readonly #ownPublishes = new Map<string, { bundle: VotesBundle; ballots: Map<ContestVote, PendingPublication> }>();
    readonly #ownCheckpointCbs = new Map<string, Map<ContestVote, () => void>>();
    /**
     * Every bundle CID this wallet published that is still in the working set. Unlike
     * {@link #ownPublishes} — which exists only to report an eviction and is dropped the moment
     * the checks settle — this outlives verification, because peer-checkpoint attribution keeps
     * mattering afterwards: a bundle stays live for `voteExpiryBuckets` and peers go on
     * re-serving it, so "who else kept my vote" is a longer-lived question than "is it valid".
     * Dropped on eviction and on expiry prune.
     */
    readonly #ownCids = new Set<string>();
    /**
     * Own bundles {@link signVote} newly admitted whose broadcast has not gone out yet, CID → the
     * publishes in flight with those bytes, each identified by the encoded bytes its signVote
     * call returned. If every one of their broadcasts fails, the last {@link retractUnsent} takes
     * the bundle back out: nothing reached the wire, so it must be neither counted here nor
     * served to peers, and until one goes out {@link rootRecord} leaves it out of the checkpoint
     * even once its checks settled. Any broadcast that goes out drops the entry, so no failure can
     * retract bytes that are on the wire. A bundle that was ALREADY admitted when signed, with no publish
     * of it in flight (an earlier publish of the byte-identical ballot reached the wire, or a
     * peer served it back), never enters: it is not a failed publish's to retract.
     */
    readonly #unsent = new Map<string, Set<Uint8Array>>();
    /**
     * Roots we decoded → which of OUR CIDs that checkpoint contained. Kept so a peer that
     * advertises an ALREADY-decoded root is attributed without re-chasing it (the common case:
     * many peers converge on one root). Bounded by {@link DECODED_ROOTS_MAX}, oldest evicted first.
     */
    readonly #decodedRoots = new Map<string, Set<string>>();
    /**
     * Own CID → the peers seen advertising a checkpoint that contained it. Bounded twice over:
     * one entry per own bundle (one per wallet per contest), and the peers can only ever come
     * from {@link #peerRoots}, itself capped at {@link PEER_ROOTS_MAX}.
     */
    readonly #ownCheckpointPeers = new Map<string, Set<string>>();
    /**
     * Cap on {@link #ownCids}. A wallet holds one live bundle per contest and a re-publish
     * supersedes it, so real use sits far below this; the cap exists because
     * {@link ContestEngine.trackOwnBundle} lets a caller add CIDs, and no public entry point
     * should be able to grow a map without bound.
     */
    static readonly #OWN_CIDS_MAX = 64;

    /** Does any vote in the bundle carry a `community.name` claim (needing resolution)? */
    #carriesName(bundle: VotesBundle): boolean {
        return bundle.votes.some((v) => v.community.name !== undefined);
    }

    /**
     * Record a bundle's deferred-check state at admit: fully settled, pending both checks, or —
     * for an own publish whose name preflight already resolved every carried name — pending the
     * gate read only (`nameSettled`).
     */
    #recordChecks(cid: CID, bundle: VotesBundle, settled: boolean, nameSettled = settled): void {
        this.#checks.set(
            cid.toString(),
            this.#carriesName(bundle) ? { chainVerified: settled, nameResolved: nameSettled } : { chainVerified: settled }
        );
    }

    /** The bundle's check state, pessimistic (all pending) if somehow unrecorded. */
    #checksFor(cid: CID, bundle: VotesBundle): BundleChecks {
        return (
            this.#checks.get(cid.toString()) ??
            (this.#carriesName(bundle) ? { chainVerified: false, nameResolved: false } : { chainVerified: false })
        );
    }

    /** Every deferred check settled — the bundle may be served in our checkpoint. */
    #isFullyVerified(cid: CID): boolean {
        const checks = this.#checks.get(cid.toString());
        return checks !== undefined && checks.chainVerified && checks.nameResolved !== false;
    }

    /** Report a synchronous host exception without interrupting sibling listeners or settlement. */
    notifyListener(notify: () => void): void {
        try {
            notify();
        } catch (error) {
            this.#emitError(error);
        }
    }

    /** A background check confirmed: flip the flag, re-encode the checkpoint, recount the tally. */
    #settleCheck(cid: CID, key: "chainVerified" | "nameResolved"): void {
        const checks = this.#checks.get(cid.toString());
        if (!checks) return; // evicted or pruned while its check was in flight
        checks[key] = true;
        // Retire the local callbacks before notifying each ballot of the shared verdict.
        if (this.#isFullyVerified(cid)) {
            const key = cid.toString();
            const pending = this.#ownPublishes.get(key);
            this.#ownPublishes.delete(key);
            if (pending) {
                for (const { callbacks } of pending.ballots.values()) callbacks.onVerified();
            }
        }
        this.#onStateChanged();
    }

    /**
     * A deferred check failed: drop the bundle (its verified predecessor, if any, wins again).
     * Evicting this wallet's OWN publish is the one rejection a publisher can ever hear about —
     * gossipsub peers drop a bad bundle silently, but this node runs the same checks (see
     * DESIGN.md "Background chain verification") — so it is reported as a `VoteEvictedError`
     * through the publishing `ContestVote` and the contest `error` event instead of silent.
     */
    #evictBundle(cid: CID, verdict: VerifyFail): void {
        this.#crdt.remove(cid);
        const key = cid.toString();
        this.#checks.delete(key);
        const pending = this.#ownPublishes.get(key);
        this.#forgetOwnBundle(key);
        // Each publication's error names its own bundle. The contest observes one eviction.
        if (pending) {
            // A failed same-ballot retry can detach the last listener while the original
            // send remains live. The contest still needs the original bundle's eviction.
            const error = new VoteEvictedError(pending.bundle, verdict);
            for (const { bundle, callbacks } of pending.ballots.values()) {
                callbacks.onEvicted(bundle === pending.bundle ? error : new VoteEvictedError(bundle, verdict));
            }
            this.#emitError(error);
        }
        this.#onStateChanged();
    }

    /**
     * Forget an own bundle entirely — its verdict-reporting entries AND its peer-checkpoint
     * attribution. Only for a bundle that has LEFT the working set (evicted or expired):
     * settlement alone must not reach this, because attribution goes on accruing for a bundle
     * that is verified and live (see {@link #ownCids}).
     */
    #forgetOwnBundle(key: string): void {
        this.#ownPublishes.delete(key);
        this.#ownCheckpointCbs.delete(key);
        this.#ownCids.delete(key);
        this.#ownCheckpointPeers.delete(key);
    }

    #emitError(error: unknown): void {
        for (const cb of [...this.#errorListeners]) cb(error);
    }

    /** Surface a voter-level failure (e.g. a provider announce) through this contest's error event. */
    emitError(error: unknown): void {
        this.#emitError(error);
    }

    /**
     * Read the gating-chain head and update {@link #currentBucketCache}; returns the bucket.
     *
     * The head read goes through the voter-wide {@link ResolvedDeps.requestHead} coalescer, NOT the raw
     * client, because the tally recompute calls this on EVERY state change: a cold directory join
     * admits ~one chased bundle per contest and then settles two deferred checks per bundle, so a
     * 63-contest join drives ~4 recomputes per contest ≈ 250 tally computes in a couple of seconds,
     * each of which — before this — fired its own `eth_blockNumber`. The gating chain is shared by
     * every contest (one `ruleChain` per chain across the directory), so those reads land in
     * overlapping bursts; coalescing collapses concurrent callers to a single in-flight read (see
     * {@link makeHeadReader}) without ever serving a stale head. The signing path ({@link signVote})
     * and the tie-break block-hash read ({@link #bucketBlockHash}) still read the client directly.
     * Measured on the production 5chan cold start: 252 head-read requests → 66 actual `getBlockNumber`
     * (−74%). This is an RPC-load / churn reduction, not a first-tally latency win (see the commit).
     */
    async #refreshBucket(opts?: HeadReadOptions): Promise<number> {
        const request = this.#deps.requestHead(this.#ruleChain, opts);
        const head = await request.head;
        opts?.signal?.throwIfAborted();
        if (request.order < this.#bucketReadApplied) return this.#currentBucketCache;
        this.#bucketReadApplied = request.order;
        this.#currentBucketCache = this.#bucketMath.bucketForBlock(Number(head));
        // A bounded-age sample may be minutes old; only a genuine read renews the 1 s memo.
        if (opts?.maxAgeMs === undefined) this.#headReadMs = Date.now();
        return this.#currentBucketCache;
    }

    /**
     * The current head on `chain`, handed to every rule as `ctx.head` (verify/bundle.ts,
     * verify/background.ts, tally/tally.ts all take this seam). It goes through the voter-wide
     * {@link ResolvedDeps.requestHead} coalescer for the same reason {@link #refreshBucket} does:
     * a rule that scores current state puts this on the verify path, so a directory-wide gossip
     * burst would otherwise fire one `eth_blockNumber` per contest per message instead of
     * sharing one in-flight read per chain.
     */
    async #readHead(args: { chain: ChainClient }): Promise<{ block: number }> {
        return { block: Number(await this.#deps.requestHead(args.chain).head) };
    }

    /**
     * PURGE REMOVED — kept as a note because the old behaviour was load-bearing and its
     * replacement lives elsewhere. Persisted gate entries used to be purged here, at the oldest
     * admissible bucket sample block, because the engine knew every entry was keyed by one. It
     * no longer knows: a rule chooses its own keys and epochs (rules/cache.ts), so only the rule
     * can say what is dead — `erc5192-min-balance` purges its head-keyed entries as the head
     * window rolls, and its pinned entries stay valid until the store's LRU bound reclaims them.
     */
    /** `Date.now()` of the last gating-chain head read, memoizing {@link #nowBucket}. */
    #headReadMs = 0;

    /** The current gating-chain head bucket, memoized for {@link HEAD_BUCKET_TTL_MS}. */
    async #nowBucket(signal?: AbortSignal): Promise<number> {
        if (this.#headReadMs !== 0 && Date.now() - this.#headReadMs < HEAD_BUCKET_TTL_MS) {
            return this.#currentBucketCache;
        }
        return this.#refreshBucket(signal ? { signal } : undefined);
    }

    /**
     * Is this bundle's bucket sample block already reachable from our gating-chain head? A
     * bundle dated to a future bucket (the voter's head ahead of ours, clock skew, or an absurd
     * `blockNumber`) is transiently not-yet-evaluable, so the gate `ignore`s it (no penalty,
     * uncached) until our head advances.
     */
    async #isEvaluableNow(bundle: VotesBundle, signal?: AbortSignal): Promise<boolean> {
        const sampleBucket = this.#bucketMath.bucketForBlock(bundle.blockNumber);
        if (sampleBucket <= this.#currentBucketCache) return true;
        return sampleBucket <= (await this.#nowBucket(signal));
    }

    /**
     * Run the gate for one wallet, against the ballot block a vote published NOW would carry —
     * the engine half of {@link Contest.checkEligibility}.
     *
     * All the interesting decisions belong to the rules: this resolves the current bucket's sample
     * block, hands it over, and translates their own answers. It never looks at what kind of rules
     * it is holding, so it stays correct for a head-scoring gate, a pinned one, a composite of
     * both, or anything a host registers later.
     */
    async checkEligibility({ address }: { address: string }): Promise<EligibilityResult> {
        const sampleBlock = this.#bucketMath.sampleBlockForBucket(await this.#nowBucket());
        const gate = await this.#verifier.checkGates({ address, sampleBlock });
        const checks = new Map<number, EligibilityCheck>();
        const node = this.#toEligibilityNode(gate, checks);
        // Document order, not evaluation order: the leaves as the criteria lists them.
        const ordered = [...checks.entries()].sort(([a], [b]) => a - b).map(([, check]) => check);
        if (gate.satisfied === true) return { eligible: true, score: gateScore(gate), checks: ordered, gate: node };
        return {
            eligible: false,
            error: gateReason(gate),
            // The blame set, not every failed leaf: a failure inside a satisfied `any` explains
            // nothing the voter can act on (rules/gate.ts `gateBlame`).
            failures: gateBlame(gate).map((leaf) => checks.get(leaf.leaf)!),
            checks: ordered,
            gate: node
        };
    }

    /** Project one evaluated gate node onto the public shape, collecting its leaves by index. */
    #toEligibilityNode(result: GateResult, checks: Map<number, EligibilityCheck>): EligibilityNode {
        if (result.kind !== "leaf") {
            return {
                kind: result.kind,
                satisfied: result.satisfied,
                children: result.children.map((child) => this.#toEligibilityNode(child, checks))
            };
        }
        const check: EligibilityCheck = {
            leaf: result.leaf,
            ruleId: this.#ruleIds[result.leaf]!,
            type: this.#gateRefs[result.leaf]!.type,
            satisfied: result.satisfied,
            score: result.score,
            ...(result.error === undefined ? {} : { error: result.error })
        };
        checks.set(result.leaf, check);
        return { kind: "leaf", ...check };
    }

    /** Hash of the current bucket boundary block on the contest's chain (rolling tie seed). */
    async #bucketBlockHash(): Promise<Uint8Array> {
        const head = await this.#ruleChain.getBlockNumber();
        const boundary = this.#bucketMath.sampleBlockForBucket(this.#bucketMath.bucketForBlock(Number(head)));
        const block = await this.#ruleChain.getBlock({ blockNumber: BigInt(boundary) });
        if (!block.hash) throw new Error(`bucket boundary block ${boundary} has no hash`);
        return hexToBytes(block.hash);
    }

    // ---- tally cache + reactive update/error listeners (drive the Contest view) ----

    /** The last computed tally, or `undefined` before the first compute. */
    get cachedTally(): ContestTally | undefined {
        return this.#cachedTally;
    }

    addUpdateListener(cb: () => void): void {
        this.#updateListeners.push(cb);
    }
    removeUpdateListener(cb: () => void): void {
        const i = this.#updateListeners.indexOf(cb);
        if (i >= 0) this.#updateListeners.splice(i, 1);
    }
    addErrorListener(cb: (error: unknown) => void): void {
        this.#errorListeners.push(cb);
    }
    removeErrorListener(cb: (error: unknown) => void): void {
        const i = this.#errorListeners.indexOf(cb);
        if (i >= 0) this.#errorListeners.splice(i, 1);
    }

    /**
     * Drop decayed and superseded bundles from the CRDT **and** the per-bundle state keyed by
     * their CIDs — one method because the two must not drift. `#checks` is not bookkeeping: it is
     * what {@link #hasUnsettledChecks} reads (a leaked pending entry suppresses this contest's
     * snapshot writes for a bundle that is no longer in the winner-set) and what the chase's
     * `isAdmitted` reads (a leaked entry makes it skip a bundle we no longer hold). The join-time
     * prune used to discard the removed CIDs — reachable in one restart: `verifyOffline` is
     * deliberately expiry-blind (verify/bundle.ts), so a snapshot older than the expiry window
     * restores its bundles and this prune removes them again moments later.
     */
    async #pruneDecayed(): Promise<number> {
        const removed = await this.#crdt.prune(this.#currentBucketCache);
        for (const cid of removed) {
            const key = cid.toString();
            this.#checks.delete(key);
            this.#forgetOwnBundle(key); // expiry is decay, not an eviction — no error
        }
        return removed.length;
    }

    /** Compute the current ranking fresh (refreshing the bucket + pruning when state is present). */
    async computeTally(): Promise<ContestTally> {
        // With state present, refresh the bucket so the tally's `current()` filters expiry against
        // the live block, then prune the now-decayed nodes (dropping their check state with them).
        // Empty state needs neither, so an empty tally reads no chain (the constant-weight "zero
        // chain reads" property).
        if (this.#crdt.nodeCount() > 0) {
            await this.#refreshBucket();
            await this.#pruneDecayed();
        }
        return this.#tally.compute();
    }

    /**
     * Compute the tally once, cache it, and emit `update`; on failure emit `error` instead and arm
     * a retry (see {@link TALLY_RETRY_MS}). A compute that a later-started one already overtook is
     * dropped, result or failure, rather than applied or reported (see {@link #tallyStarted}).
     */
    async #computeAndEmit(): Promise<void> {
        this.#tallyDirty = false;
        const started = ++this.#tallyStarted;
        let tally: ContestTally;
        try {
            tally = await this.computeTally();
        } catch (error) {
            // A newer compute is already applied and read everything this one would have: its
            // failure is stale, so it neither warns the view nor arms a redundant retry.
            if (started < this.#tallyApplied) return;
            this.#tallyFailed = Math.max(this.#tallyFailed, started);
            this.#emitError(error);
            this.#armTallyRetry();
            return;
        }
        if (started < this.#tallyApplied) return;
        this.#tallyApplied = started;
        if (started > this.#tallyFailed) {
            if (this.#tallyRetryTimer !== undefined) clearTimeout(this.#tallyRetryTimer);
            this.#tallyRetryTimer = undefined;
            this.#tallyRetryAttempts = 0;
        }
        this.#cachedTally = tally;
        for (const cb of [...this.#updateListeners]) cb();
    }

    /** Re-run the recompute after a failure, backing off; one timer at a time. */
    #armTallyRetry(): void {
        if (this.#tallyRetryTimer !== undefined) return;
        const delay = Math.min(TALLY_RETRY_MS * 2 ** this.#tallyRetryAttempts, TALLY_RETRY_CAP_MS);
        this.#tallyRetryAttempts += 1;
        const timer = setTimeout(() => {
            this.#tallyRetryTimer = undefined;
            this.#kickTallyRefresh(); // a no-op once no view is subscribed
        }, delay);
        // Don't hold a Node process open; no-op in the browser.
        (timer as { unref?: () => void }).unref?.();
        this.#tallyRetryTimer = timer;
    }

    /** Force one recompute + emit now (used by a view's `update()` for the initial tally). */
    async refreshTallyNow(): Promise<void> {
        await this.#computeAndEmit();
    }

    /**
     * Kick a coalesced background tally recompute. Only runs while a Contest view is subscribed, so
     * an unobserved contest (or `start()` with no read views) does no tally chain reads; the burst
     * loop collapses many state changes into as few recomputes as the compute latency allows.
     */
    #kickTallyRefresh(): void {
        this.#tallyDirty = true;
        if (this.#tallyRefreshing || this.#updateListeners.length === 0) return;
        this.#tallyRefreshing = true;
        void (async () => {
            try {
                while (this.#tallyDirty && this.#updateListeners.length > 0) await this.#computeAndEmit();
            } finally {
                this.#tallyRefreshing = false;
            }
        })();
    }

    /** True while joined to the topic (between `join()` and `leave()`); gates the fetch responder. */
    get joined(): boolean {
        return this.#joined;
    }

    /** Any admit (gossip accept, chase merge, local publish) changed the winner set. */
    #onStateChanged(): void {
        this.#markStateChanged();
        this.#kickTallyRefresh();
    }

    /** Mark this engine terminal: a subsequent {@link join} (update/publish) throws. Sync; leave separately. */
    markDestroyed(): void {
        this.#destroyed = true;
    }

    /** Run one join/leave after every transition queued before it (see {@link #transition}). */
    #serialize(step: () => Promise<void>): Promise<void> {
        const run = this.#transition.then(step);
        this.#transition = run.catch(() => {}); // a failed join must not wedge the next transition
        return run;
    }

    get joinSignal(): AbortSignal {
        return this.#joins.signal;
    }

    join(): Promise<void> {
        const signal = this.joinSignal;
        return this.#serialize(() => this.#join(signal));
    }

    leave(): Promise<void> {
        this.#joins.abort(this.#destroyed ? new VoterDestroyedError() : new DOMException("Contest stopped during join", "AbortError"));
        this.#joins = new AbortController();
        return this.#serialize(async () => {
            this.#leaving = true;
            try {
                await this.#leave();
            } finally {
                this.#leaving = false;
            }
        });
    }

    async #join(signal: AbortSignal): Promise<void> {
        if (this.#destroyed) throw new VoterDestroyedError();
        if (this.#joined) {
            // A queued view or ballot must not mistake an interrupted join for a ready one.
            if (!this.#joinReady) signal.throwIfAborted();
            return;
        }
        const stoppedBeforeStart = signal.aborted;
        this.#activeJoin = signal;
        this.#joinReady = false;
        // A host may have collected this stopped contest's old checkpoint blocks.
        // Re-encode/re-store them before serving the cached root on a re-join.
        this.#checkpointDirty = true;
        this.#rootRecordCache = undefined;
        const limit = pLimit(GATE_CONCURRENCY);
        const gate = makeGossipGate({
            decodeMessage: decodeVoteMessage,
            parseBundle: async (blockBytes) => ({
                cid: await bundleCidForBytes(blockBytes),
                bundle: decodeBundle(blockBytes)
            }),
            verifier: this.#verifier,
            isEvaluableNow: (bundle) => this.#isEvaluableNow(bundle),
            cache: this.#cache,
            acceptedDedup: this.#acceptedDedup,
            // Store the sender's exact block bytes (byte-identity with its CID), then merge.
            // The forward-gate ran the FULL pipeline inline, so the checks arrive settled.
            admit: async ({ cid, bytes, bundle }) => {
                await this.#deps.blockstore.put(cid, bytes);
                await this.#crdt.merge([cid]);
                this.#recordChecks(cid, bundle, true);
            },
            limit: (fn) => limit(fn),
            allowBundlePeer: makeRateLimiter(GATE_RATE),
            allowRootPeer: makeRateLimiter(GATE_ROOT_RATE),
            onAccept: () => this.#onStateChanged(),
            // Root records surface as unverifiable hints: compare to our own root, chase a
            // divergence lazily, answer it once per interval. Never awaited by the validator.
            // `from` seeds the chase's bitswap session — the sender provably holds the
            // advertised root's blocks (see DESIGN.md "Block pull").
            onRootRecord: (record, from) => {
                void this.#handleRootRecord(record, from).catch(() => {});
            },
            maxBundleMessageBytes: maxBundleMessageBytes(this.criteria),
            maxRootMessageBytes: MAX_ROOT_MESSAGE_BYTES,
            timeoutMs: GATE_TIMEOUT_MS
        });
        const chaseLimit = pLimit(CHASE_CONCURRENCY);
        this.#chaser = makeRootChaser({
            // The broadcast fallback: a plain want that any connected topic peer can answer.
            // The seeded session below is tried first when the blockstore can make one.
            getBlock: async (cid, signal) => {
                try {
                    return await this.#deps.blockstore.get(cid, { signal });
                } catch {
                    return undefined;
                }
            },
            // A directed session per chased root, seeded with its advertisers: wants go to the
            // peers that provably hold the blocks instead of every connection, and the routers
            // are queried once per root (the headroom slot) instead of once per block. Absent
            // `createSession` (a plain blockstore) declines, and the chase broadcasts as before.
            openSession: (root, providers) => {
                const createSession = this.#deps.blockstore.createSession?.bind(this.#deps.blockstore);
                if (createSession === undefined) return undefined;
                // `toChaseSession` enforces the ChaseSession never-throw contracts on the raw session.
                return toChaseSession(
                    createSession(root, {
                        providers,
                        maxProviders: providers.length + CHASE_SESSION_PROVIDER_HEADROOM
                    })
                );
            },
            verifyOffline: (bundle) => this.#verifier.verifyOffline(bundle),
            cache: this.#cache,
            isEvaluableNow: (bundle) => this.#isEvaluableNow(bundle),
            // ADMISSION, not block presence (issue #44): our blockstore may hold a bundle's block
            // while the winner-set does not know it — after a restart that lost the snapshot, an
            // eviction, or a prune. Keyed on the blockstore, such a node skipped that bundle on
            // every chase and never converged; `#checks` is the same admission map
            // `#restoreSnapshot` consults, and it is dropped in lockstep with the CRDT's membership.
            isAdmitted: async (cid) => this.#checks.has(cid.toString()),
            // `verified: false` is a provisional admit (offline checks only) whose deferred gate
            // read + name resolution ride `deferVerify`; `true` means a cached terminal verdict
            // already covers the full pipeline.
            admit: async ({ cid, bytes, bundle, verified }) => {
                await this.#deps.blockstore.put(cid, bytes);
                await this.#crdt.merge([cid]);
                this.#recordChecks(cid, bundle, verified);
                this.#markStateChanged();
            },
            deferVerify: (entries) => this.#background.enqueue(entries),
            // Every CID the checkpoint referenced, admitted or skipped — the skipped ones are
            // what tier-3 attribution is made of (see #noteCheckpointContents).
            onCheckpointContents: (root, cids) => this.#noteCheckpointContents(root, cids),
            onMerged: () => this.#onStateChanged(),
            limit: (fn) => chaseLimit(fn),
            timeoutMs: CHASE_TIMEOUT_MS
        });
        this.#transport = makeVoteTransport({
            pubsub: this.#deps.pubsub,
            topic: this.topic,
            gate
        });
        await this.#transport.start();
        this.#joined = true;
        // Re-kick any deferred checks a previous leave() paused (their bundles are still pending).
        this.#background.resume();
        // Notify the voter of the real join transition (drives lazy responder registration):
        // a node that participates in a topic serves its root record, symmetric with the
        // heartbeat it broadcasts there.
        this.#deps.onTopicJoined();
        this.#armHeartbeat();
        // Reload our own persisted checkpoint before the cold-start pull, and await it so a
        // seeder restarting with no other peer online serves its restored state immediately
        // (the initial tally after `update()` already carries it), and the cold-start pull
        // below compares peers' roots against the restored root instead of an empty one.
        // No snapshot ⇒ no cost (one store miss); a non-empty one costs one head read (the
        // bucket-admissibility check), consistent with the state-present rule below.
        this.#restoringSnapshot = true;
        try {
            await this.#restoreSnapshot();
        } finally {
            this.#restoringSnapshot = false;
        }
        // Cold-start / reconnect pull: ask connected topic peers for their root records and
        // chase any divergence. Fire-and-forget — joining must not block on slow peers, and
        // live gossip plus the heartbeat converge regardless; this only shortens the gap.
        if (!signal.aborted) void this.#coldStart().catch(() => {});
        // If a re-join left state behind (or the snapshot restore just reloaded some), refresh
        // the bucket and prune the decayed nodes. Gated on non-empty state so an empty join
        // stays network-free (no getBlockNumber read), preserving the "zero chain reads for a
        // constant-weight tally" property.
        if (this.#crdt.nodeCount() > 0) {
            await this.#refreshBucket({ signal });
            await this.#pruneDecayed();
        } else if (stoppedBeforeStart) {
            // A same-turn stop can precede even the first empty update. Let that
            // read resolve as before, without making this join ready for a send.
            return;
        }
        // Stop can interrupt an empty snapshot read as well as a nonempty prune.
        signal.throwIfAborted();
        this.#joinReady = true;
    }

    /**
     * The cold-join pull (DESIGN.md "Checkpoints"): ask up to {@link COLD_START_PEERS} peers, over
     * the libp2p **fetch protocol**, for their current root record, and chase every root that
     * differs from our own. Peers come from **two sources raced concurrently, neither blocking the
     * other**: a random {@link COLD_START_PEERS} of the gossipsub subscribers of this topic, and
     * the providers of the criteria CID from the host's HTTP content router. Roots are **unioned,
     * never quorum'd** — a record served by a single peer is still chased, so a colluding majority
     * cannot hide a vote.
     *
     * The `getSubscribers` source is an instantaneous snapshot, and a joiner that dials a seeder
     * and joins immediately (the normal browser boot order) races subscription gossip: at the
     * instant of `join()` it sees zero subscribers, pulls nothing, and would idle until the topic
     * heartbeat (issue #15 — measured 90+ s vs ~4 s). So the pull closure (and its `seen` dedup)
     * stays armed on gossipsub's `subscription-change` for {@link COLD_START_REPULL_WINDOW_MS}:
     * each peer whose subscription to this topic becomes visible inside the window is asked once,
     * closing the race for router-less clients too. See {@link #armSubscriptionRepull}.
     */
    async #coldStart(): Promise<void> {
        const seen = new Set<string>();
        const selfId = this.#deps.helia.libp2p.peerId?.toString();
        // Encode our own root only when a peer actually returns one to compare against, so an empty
        // join (no subscribers, no providers) does no checkpoint work.
        let ownRoot: Promise<FetchRootRecord> | undefined;
        const pull = async (peer: PeerId): Promise<void> => {
            const id = peer.toString();
            if (id === selfId || seen.has(id)) return; // skip self and any peer already asked
            seen.add(id);
            try {
                const value = await this.#fetchRootWithRetry(peer);
                if (value === undefined || value === null) return;
                const record = decodeRootRecord(value); // throws on garbage — caught, contributes nothing
                const own = await (ownRoot ??= this.rootRecord());
                this.#notePeerRoot(id, record.root);
                // Hand the piggybacked chunk index to the chase: verified against `record.root`, it
                // skips the root-manifest bitswap round-trip (see DESIGN.md "Block pull"). The
                // pulled peer seeds the chase's session — it provably holds what it just served.
                if (!record.root.equals(own.root)) {
                    this.#chaser?.chase(record.root, record.chunks, this.#sessionProvidersFor(record.root, peer));
                }
            } catch {
                // Peer offline, no record, or malformed answer — best-effort; the other source and
                // live gossip still converge.
            }
        };
        // Arm the re-pull BEFORE the initial fan-out so no subscriber can land in the gap
        // between the snapshot below and the listener; `seen` dedups any overlap.
        this.#armSubscriptionRepull(pull);
        // Shuffle before slicing: a deterministic first-N pick would funnel a whole directory
        // join through the same peers' stream caps while other subscribers idle; a random N
        // spreads contests across the topic's serving peers (see COLD_START_PEER_FETCH_LIMIT).
        const fromSubscribers = shuffled(this.#deps.pubsub.getSubscribers(this.topic)).slice(0, COLD_START_PEERS).map(pull);
        await Promise.allSettled([...fromSubscribers, this.#discoverProviders(pull)]);
    }

    /**
     * Keep the cold-start pull live on gossipsub's `subscription-change` for one re-pull window:
     * a peer whose subscription to this topic becomes visible after `join()`'s instantaneous
     * `getSubscribers` snapshot is pulled the moment it appears (once — the shared `seen` set
     * dedups), instead of waiting for the heartbeat. Bounded by {@link COLD_START_REPULL_WINDOW_MS}:
     * past the first heartbeat interval the passive heartbeat already covers divergence detection,
     * so a long-lived node does not pay one fetch per churning subscriber forever. Disarmed by
     * `leave()`; a re-join arms a fresh window.
     */
    #armSubscriptionRepull(pull: (peer: PeerId) => Promise<void>): void {
        this.#disarmSubscriptionRepull(); // a stale listener from a prior join must not leak
        const pubsub = this.#deps.pubsub;
        const listener: SubscriptionChangeListener = (evt) => {
            if (!evt.detail.subscriptions.some((s) => s.topic === this.topic && s.subscribe)) return;
            void pull(evt.detail.peerId).catch(() => {});
        };
        pubsub.addEventListener("subscription-change", listener);
        const timer = setTimeout(() => this.#disarmSubscriptionRepull(), COLD_START_REPULL_WINDOW_MS);
        // Don't hold a Node process open; no-op in the browser.
        (timer as { unref?: () => void }).unref?.();
        this.#subscriptionRepullDisarm = () => {
            clearTimeout(timer);
            pubsub.removeEventListener("subscription-change", listener);
        };
    }

    #disarmSubscriptionRepull(): void {
        this.#subscriptionRepullDisarm?.();
        this.#subscriptionRepullDisarm = undefined;
    }

    /**
     * Pull one peer's root record over the fetch protocol, retrying a THROWN fetch with full-jittered
     * exponential backoff until {@link COLD_START_FETCH_DEADLINE_MS} (see the constant's note for the
     * measured seeder-reset failure this rides out). A *definitive* answer never retries; bails if the
     * contest was left mid-retry (`#chaser` is cleared by `leave()`). Each attempt — not the whole
     * retry loop, so a backoff sleep never holds a slot — passes through the voter-wide per-peer
     * budget, which keeps our own concurrent streams to this peer under its inbound cap; queue wait
     * counts against the same deadline.
     */
    async #fetchRootWithRetry(peer: PeerId): Promise<Uint8Array | undefined | null> {
        const deadline = Date.now() + COLD_START_FETCH_DEADLINE_MS;
        let lastError: unknown;
        for (let attempt = 0; ; attempt++) {
            if (attempt > 0) {
                if (this.#chaser === undefined || Date.now() >= deadline) break; // left or out of time
                const ceiling = Math.min(COLD_START_FETCH_BACKOFF_CAP_MS, COLD_START_FETCH_BACKOFF_MS * 2 ** (attempt - 1));
                await new Promise((resolve) => setTimeout(resolve, Math.random() * ceiling));
                if (this.#chaser === undefined) return undefined; // left mid-backoff — abandon quietly
            }
            try {
                return await this.#deps.fetchBudget(peer.toString(), () => this.#deps.pullRoot(peer, this.topic));
            } catch (error) {
                lastError = error; // transient (e.g. seeder over its inbound-stream cap) — back off and retry
            }
        }
        throw lastError;
    }

    /**
     * Cold-join discovery source 2: ask the injected node's HTTP content router(s) who provides the
     * criteria CID (`libp2p.contentRouting.findProviders`), dial each provider, and hand it to
     * `pull`. This is the pkc-js peer-discovery pattern — delegated Routing V1 over HTTP, no DHT.
     * Best-effort and bounded: a node with no content router, a router error, or an undialable
     * provider contributes nothing and never throws.
     */
    async #discoverProviders(pull: (peer: PeerId) => Promise<void>): Promise<void> {
        const libp2p = this.#deps.helia.libp2p;
        const contentRouting = libp2p.contentRouting;
        if (contentRouting === undefined) return; // the injected node carries no content router
        let cid: CID;
        try {
            cid = CID.decode(this.#criteriaCid);
        } catch {
            return;
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), COLD_START_ROUTER_TIMEOUT_MS);
        (timer as { unref?: () => void }).unref?.();
        // `@libp2p/interface` bundles its own multiformats copy, so its `CID` is nominally distinct
        // from ours despite identical bytes; bridge the two at this one boundary call.
        const routingCid = cid as unknown as Parameters<typeof contentRouting.findProviders>[0];
        try {
            const dials: Promise<void>[] = [];
            let count = 0;
            for await (const provider of contentRouting.findProviders(routingCid, { signal: controller.signal })) {
                if (count >= COLD_START_PEERS) break;
                count += 1;
                dials.push(
                    (async () => {
                        try {
                            if (provider.multiaddrs.length > 0) {
                                // Bound each dial by its own COLD_START_DIAL_TIMEOUT_MS in addition to the
                                // shared router signal: a hung WSS dial that never settles must not gate the
                                // pull for the full router timeout (see COLD_START_DIAL_TIMEOUT_MS). Only the
                                // dial carries this signal — `pull` below is never aborted by it.
                                const dialSignal = AbortSignal.any([
                                    controller.signal,
                                    AbortSignal.timeout(COLD_START_DIAL_TIMEOUT_MS)
                                ]);
                                await libp2p.dial(provider.multiaddrs, { signal: dialSignal });
                            }
                        } catch {
                            // Undialable, timed out, or router-aborted — `pull` still tries (it may be connected).
                        }
                        await pull(provider.id);
                    })()
                );
            }
            await Promise.allSettled(dials);
        } catch {
            // Router error or abort — treated as "no providers", mirroring pkc-js's findProviders wrap.
        } finally {
            clearTimeout(timer);
        }
    }

    async #leave(): Promise<void> {
        if (this.#heartbeatTimer !== undefined) clearTimeout(this.#heartbeatTimer);
        this.#heartbeatTimer = undefined;
        // Flush the debounced snapshot write so a clean shutdown persists the latest state
        // (still skipped if checks are pending, or a restore backlog is outstanding — the
        // stale-but-good snapshot stays put). `retry: false`: a failed flush must not arm a
        // timer that outlives the join. Writes the timer already started are not armed any
        // more but may still be encoding. Drain them before taking the final snapshot.
        // During the drain, retries and newly settled votes mark that flush due directly.
        while (this.#snapshotWrites.size > 0) await Promise.all(this.#snapshotWrites);
        if (this.#snapshotTimer !== undefined) {
            clearTimeout(this.#snapshotTimer);
            this.#snapshotTimer = undefined;
            this.#snapshotDue = true;
        }
        if (this.#snapshotDue) {
            await this.#writeSnapshot({ retry: false });
            this.#snapshotDue = false;
        }
        // Drop the restore backlog with its timer: a re-join re-reads the blob (still on disk,
        // since the backlog suppressed every write that could have thinned it) and starts over.
        if (this.#restoreTimer !== undefined) clearTimeout(this.#restoreTimer);
        this.#restoreTimer = undefined;
        this.#restoreBacklog = [];
        this.#restoreAttempts = 0;
        this.#snapshotWriteFailures = 0;
        if (this.#tallyRetryTimer !== undefined) clearTimeout(this.#tallyRetryTimer);
        this.#tallyRetryTimer = undefined;
        this.#tallyRetryAttempts = 0;
        // Pause the background verifier's retry timer; pending state survives for a re-join.
        this.#background.stop();
        this.#disarmSubscriptionRepull();
        this.#heardMatchingRoot = false;
        this.#publishedRootThisInterval = false;
        this.#chaser = undefined;
        // Advertised roots go stale the moment we stop hearing heartbeats; a re-join re-learns.
        this.#peerRoots.clear();
        const wasJoined = this.#joined;
        this.#joined = false;
        await this.#transport?.stop();
        this.#transport = undefined;
        // Fire once per real transition only: `leave()` is idempotent and also runs on engines
        // that never joined, so the voter's joined-count must not underflow.
        if (wasJoined) this.#deps.onTopicLeft();
    }

    /**
     * Publish-time community-name preflight (see verify/name-preflight.ts): throws
     * `InvalidCommunityNameError` when a carried name definitively fails to resolve to its
     * vote's claimed key — before signing, before the caller joins the topic — because every
     * verifier would silently drop such a bundle. Returns whether every carried name settled
     * (false = a resolver outage skipped one; the background verifier still owns that check).
     */
    async preflightNames(votes: readonly Vote[]): Promise<boolean> {
        const result = await preflightCommunityNames({
            votes,
            nameResolvers: this.#deps.nameResolvers,
            nameResolverLogs: this.#deps.nameResolverLogs,
            nameResolverHealth: this.#deps.nameResolverHealth,
            cache: this.#deps.nameResolutionCache
        });
        if (!result.ok) {
            throw new InvalidCommunityNameError(result.communityName, result.claimedPublicKey, result.resolvedPublicKey, result.reason);
        }
        return result.settled;
    }

    /**
     * Sign the votes into a bundle for the current bucket boundary block (the block every verifier
     * reads at), add it to the CRDT, and return the bundle plus its encoded block bytes for
     * broadcast with the wallet the caller hands it (identity is the ballot's, see
     * {@link VoteClient.createContestVote}). `namesSettled` carries the {@link preflightNames}
     * outcome (false: name checks still owed to the background verifier); `onEvicted` is
     * told if a deferred check later evicts THIS bundle — registered here, before the background
     * verifier can possibly settle, so the report cannot be missed.
     */
    async signVote(
        votes: Vote[],
        signer: VoteSigner,
        opts: PublishCallbacks & { namesSettled: boolean }
    ): Promise<{ bundle: VotesBundle; encoded: Uint8Array; cid: CID }> {
        const request = this.#deps.requestHead(this.#ruleChain, { direct: true });
        const bucket = this.#bucketMath.bucketForBlock(Number(await request.head));
        if (request.order > this.#bucketReadApplied) {
            this.#bucketReadApplied = request.order;
            this.#currentBucketCache = bucket;
        }
        const blockNumber = this.#bucketMath.sampleBlockForBucket(bucket);
        const typedData = ballotTypedData({ criteriaCid: this.#criteriaCid, chainId: this.#chainId, votes, blockNumber });
        const signature = await signer.signBallot(typedData);
        const address = await signer.address();
        const bundle = VotesBundleSchema.parse({ address, votes, blockNumber, signature });

        const cid = await this.#crdt.add(bundle);
        const encoded = encodeBundle(bundle);
        // Read before #recordChecks below: was this exact bundle admitted before this call? If
        // another publish of these bytes is still in flight, this one shares its rollback.
        const key = cid.toString();
        const inFlight = this.#unsent.get(key);
        if (inFlight !== undefined) inFlight.add(encoded);
        else if (!this.#checks.has(key)) this.#unsent.set(key, new Set([encoded]));
        // Own bundles take the same deferred path as a chased checkpoint's: admitted
        // provisionally, then confirmed (or evicted) by the background gate read — so an
        // ineligible wallet's local tally does not silently disagree with the network's, and
        // our checkpoint never serves a vote we have not verified (even our own). A name the
        // preflight already resolved is recorded settled, so it renders verified immediately.
        this.#recordChecks(cid, bundle, false, opts.namesSettled);
        this.#ownCids.add(key);
        const pending = this.#ownPublishes.get(key) ?? { bundle, ballots: new Map<ContestVote, PendingPublication>() };
        pending.ballots.set(opts.owner, { bundle, callbacks: opts });
        this.#ownPublishes.set(key, pending);
        if (!this.#ownCheckpointPeers.has(key)) {
            const peers = this.#ownCheckpointCbs.get(key) ?? new Map<ContestVote, () => void>();
            peers.set(opts.owner, opts.onCheckpointedByPeer);
            this.#ownCheckpointCbs.set(key, peers);
        }
        this.#background.enqueue([{ cid, bundle }]);
        this.#onStateChanged();
        return { bundle, encoded, cid };
    }

    /** Bind the send before signing. A wallet prompt can outlast a stop and a whole new join. */
    prepareBroadcast(): (cid: CID, encoded: Uint8Array) => Promise<{ recipientCount: number }> {
        const transport = this.#transport;
        return (cid, encoded) => this.#broadcastBundle(cid, encoded, transport);
    }

    /**
     * Broadcast an encoded bundle inline as a live delta (this wallet's own delta, never the set).
     * Returns how many peers gossipsub sent it directly to. Throws when a `stop()` (or `destroy()`)
     * landed while the wallet was signing: once the leave finished there is no transport, and
     * resolving with zero recipients would report a vote that never left this node as published;
     * while the leave still flushes, the transport is up but the topic is being left, and sending
     * then would broadcast after teardown began (after `destroy()`, a terminal voter).
     */
    async #broadcastBundle(cid: CID, encoded: Uint8Array, transport: VoteTransport | undefined): Promise<{ recipientCount: number }> {
        if (this.#destroyed) throw new VoterDestroyedError();
        if (transport === undefined || transport !== this.#transport || this.#leaving) {
            throw new Error(
                "This vote was signed but not broadcast: its contest left the topic (stop()) while the wallet " +
                    "was signing. Nothing reached the network; publish again to send it."
            );
        }
        const sent = await transport.publishBundle(encoded);
        // These bytes are on the wire: no failure may retract them, and the checkpoint, which left
        // them out while unsent, may serve them now if their checks already settled.
        if (this.#unsent.delete(cid.toString()) && this.#isFullyVerified(cid)) this.#markStateChanged();
        return sent;
    }

    /**
     * Undo {@link signVote}'s local admission of a bundle whose broadcast never went out, if that
     * admission was this publish's and no other publish of the same bytes is still in flight (see
     * {@link #unsent}). Without it a `"failed"` publish stayed in the local tally and, once its
     * deferred check settled, in the checkpoint served to every peer. A withdrawal of our own
     * unsent vote, not an eviction: no `VoteEvictedError`.
     */
    retractUnsent(cid: CID, encoded: Uint8Array, owner: ContestVote | undefined): void {
        const key = cid.toString();
        // Another ballot can keep the admission alive. This failed send is done either way.
        if (owner) {
            this.#ownPublishes.get(key)?.ballots.delete(owner);
            this.#ownCheckpointCbs.get(key)?.delete(owner);
        }
        const inFlight = this.#unsent.get(key);
        if (inFlight === undefined || !inFlight.delete(encoded) || inFlight.size > 0) return;
        this.#unsent.delete(key);
        this.#crdt.remove(cid);
        this.#checks.delete(key);
        this.#forgetOwnBundle(key);
        this.#onStateChanged();
    }

    /** Invalidate the on-demand checkpoint cache: the winner-set changed (publish/merge/chase). */
    #markStateChanged(): void {
        this.#checkpointDirty = true;
        // The same transition the encode cache invalidates on is what makes router provider
        // records stale, so the announcer's debounced re-announce rides it (see ResolvedDeps),
        // and what makes the persisted snapshot stale, so the debounced write rides it too.
        this.#deps.onCheckpointChanged();
        this.#scheduleSnapshotWrite();
    }

    /**
     * Arm the debounced snapshot write (announcer-style: the first change in a window arms the
     * timer, the rest coalesce into it). Only while joined — a never-joined engine (a ballot
     * created but never published) holds no view worth persisting, and `leave()` flushes the
     * armed timer so nothing fires after teardown. Not once a leave has started either: `#joined`
     * stays true through its flush, and a state change landing there (a wallet answering, then
     * its refused broadcast's retraction) armed a timer that outlived the leave.
     */
    #scheduleSnapshotWrite(): void {
        if (!this.#joined || this.#snapshotTimer !== undefined) return;
        if (this.#leaving) {
            // A debounced write can still fail, or another vote verify, while leave()
            // waits for the encoder. Hand the change to its flush without arming a timer.
            this.#snapshotDue = true;
            return;
        }
        const timer = setTimeout(() => {
            this.#snapshotTimer = undefined;
            const write = this.#writeSnapshot().finally(() => this.#snapshotWrites.delete(write));
            this.#snapshotWrites.add(write);
        }, SNAPSHOT_DEBOUNCE_MS);
        // Don't hold a Node process open; no-op in the browser.
        (timer as { unref?: () => void }).unref?.();
        this.#snapshotTimer = timer;
    }

    /** Any admitted bundle with a deferred check still pending. */
    #hasUnsettledChecks(): boolean {
        for (const checks of this.#checks.values()) {
            if (!checks.chainVerified || checks.nameResolved === false) return true;
        }
        return false;
    }

    /**
     * Persist this contest's current checkpoint under the voter's `dataPath`: the root record's
     * wire bytes plus the blocks it references (just re-put by the encode, read back from the
     * blockstore so no second copy is held in memory). Best-effort like every persistent-cache
     * write — a broken store degrades to the pre-persistence behavior (the cold-start pull),
     * never an error — but not silent: a write that keeps failing surfaces as a `SnapshotError`
     * on the contest's `error` event, because the state it fails to keep is invisible otherwise.
     *
     * Skipped while our view is knowably INCOMPLETE, in either of the two ways it can be, because
     * a write in that window overwrites a good blob with a lossy one:
     *
     *   - ANY admitted bundle has a deferred check pending — the encoder serves only fully
     *     verified bundles, so writing mid-settlement persists a snapshot that OMITS the pending
     *     ones (right after a restore, where every reloaded bundle is provisional, that is a
     *     near-empty snapshot). Every settlement and eviction re-marks the state changed, so the
     *     skipped write is re-armed by the last one to land.
     *   - a restore is still carrying a backlog ({@link #restoreBacklog}) — the blob holds votes
     *     a transient failure kept us from admitting, and the retry owns them until it lands.
     *
     * `retry` is false on the `leave()` flush: a failed write there must not arm a timer that
     * outlives the join.
     */
    async #writeSnapshot({ retry = true }: { retry?: boolean } = {}): Promise<void> {
        // Live gossip is already active during restore. Its timer can fire before the
        // first restored bundle has checks or a backlog entry. Keep the write armed
        // until we know whether this view is complete.
        if (this.#restoringSnapshot) {
            if (retry) this.#scheduleSnapshotWrite();
            return;
        }
        if (this.#hasUnsettledChecks() || this.#restoreBacklog.length > 0) return;
        try {
            // Refresh expiry as usual on the timer. If interrupted here, leave takes
            // over and saves the last known verified winners. Restore checks expiry
            // again. Neither a flush nor an interrupted timer waits for the provider.
            if (retry && this.#crdt.nodeCount() > 0) {
                const signal = this.#activeJoin;
                this.#snapshotDue = true;
                try {
                    await this.#refreshBucket({ maxAgeMs: HEARTBEAT_INTERVAL_MS, signal });
                } catch (error) {
                    if (signal.aborted) return;
                    throw error;
                } finally {
                    if (!signal.aborted) this.#snapshotDue = false;
                }
                if (signal.aborted) return;
            }
            await this.#encodeCheckpoint(this.#currentBucketCache);
            // Read record + blocks from the cache as one unit: a state change racing the encode
            // above can only leave a NEWER consistent pair here, never a torn one.
            const cached = this.#rootRecordCache;
            if (cached === undefined) return;
            await this.#deps.snapshots.set(
                this.topic,
                encodeSnapshot({ record: encodeRootRecord(cached.record), blocks: cached.blocks.map((block) => block.bytes) })
            );
            this.#snapshotWriteFailures = 0;
        } catch (error) {
            // The previous snapshot stays in place (a restart restores older state, never none).
            // Retry on the debounce a couple of times rather than waiting for a winner-set change
            // that a quiet topic may never see — then report and stop, so a dead store cannot spin.
            this.#snapshotWriteFailures += 1;
            if (retry && this.#snapshotWriteFailures < SNAPSHOT_WRITE_ATTEMPTS) {
                this.#scheduleSnapshotWrite();
                return;
            }
            this.#snapshotWriteFailures = 0;
            this.#emitError(new SnapshotError("write-failed", this.topic, error));
        }
    }

    /**
     * Reload this node's own persisted checkpoint at `join()`, before the cold-start pull: the
     * fix for the seeder-restart vote loss (issue #14). The blob is decoded through the SAME
     * pipeline as a chased remote checkpoint — block CIDs re-derived (a corrupted block
     * self-invalidates), `decodeCheckpoint` re-derives the chunk index against the root, each
     * bundle re-passes the offline signature/constraint checks, and the deferred gate read +
     * name resolution ride the background verifier (mostly persisted-gate-cache hits on a
     * restart) — so the trust model is unchanged: this is the node's own previously-validated
     * state, re-validated on load. The cold-start pull still runs afterwards, so a stale snapshot
     * self-heals by union with the live topic.
     *
     * **Only a provably bad blob is discarded** (issue #45). The decode is the whole of the
     * corruption test, so it is the whole of what this catch covers: a truncated, mangled or
     * version-mismatched blob is removed and the join proceeds empty, exactly as before
     * persistence. Everything after it — the per-bundle admission, which reads the gating chain —
     * runs under {@link #admitRestored}, where a transient failure yields a RETRY and never a
     * delete. The distinction is the incident: the two catches used to be one, so a momentary RPC
     * failure during a seeder's boot burst (64 topics restoring at once, one rate-limit window)
     * permanently discarded a topic's persisted votes and the node came up empty on a topic every
     * other peer still served.
     */
    async #restoreSnapshot(): Promise<void> {
        let blob: Uint8Array | undefined;
        try {
            blob = await this.#deps.snapshots.get(this.topic);
        } catch {
            return; // unreadable store — degrade to a plain cold join
        }
        if (blob === undefined) return;
        let winners: VotesBundle[];
        try {
            const snapshot = decodeSnapshot(blob);
            const record = decodeRootRecord(snapshot.record);
            const byCid = new Map<string, Uint8Array>();
            for (const bytes of snapshot.blocks) byCid.set((await blockForBytes(bytes)).cid.toString(), bytes);
            winners = await decodeCheckpoint(record.root, async (cid) => byCid.get(cid.toString()), record.chunks);
        } catch (error) {
            // Corrupt, truncated, or version-mismatched blob: discard it and join empty — the
            // pre-persistence behavior. Never let a bad snapshot block the join.
            void this.#deps.snapshots.remove(this.topic).catch(() => {});
            this.#emitError(new SnapshotError("discarded", this.topic, error));
            return;
        }
        this.#restoreAttempts = 0;
        await this.#admitRestored(winners);
    }

    /**
     * Admit a decoded snapshot's bundles, one independently of the next. Three outcomes per
     * bundle, and the whole point of the method is that they stay distinct:
     *
     *   - **admitted** — the same two-stage admit as the chase (transport/chase.ts): offline
     *     checks synchronously before admit, chain/name checks deferred and batched. Admission
     *     goes through `crdt.add` (which stores the block AND registers the bundle) — a
     *     merge-by-CID would re-read through the blockstore, which the restore must not depend
     *     on: it may be fresh (the incident's in-memory case) or hold the block already (a
     *     persistent one), neither of which says the CRDT knows the bundle.
     *   - **dropped** — the offline checks REFUSED it. That is a verdict on the bundle, not on
     *     the environment, and no retry changes it.
     *   - **backlogged** — a transient failure: the read that decides evaluability threw (an RPC
     *     outage), or our gating-chain head has not yet reached the bundle's sample bucket. Those
     *     go to {@link #restoreBacklog}, which suppresses the snapshot write and arms a retry;
     *     dropping them silently is how a restart's ballots disappeared with the blob intact.
     */
    async #admitRestored(winners: readonly VotesBundle[]): Promise<void> {
        const signal = this.#activeJoin;
        const wasIncomplete = this.#restoreBacklog.length > 0;
        const pending: PendingBundle[] = [];
        const backlog: VotesBundle[] = [];
        for (const bundle of winners) {
            try {
                const cid = await bundleCidForBytes(encodeBundle(bundle));
                if (this.#checks.has(cid.toString())) continue; // already admitted (a re-join)
                if (signal.aborted || !(await this.#isEvaluableNow(bundle, signal))) {
                    backlog.push(bundle); // our head is behind the ballot: retry, do not forget it
                    continue;
                }
                const offline = await this.#verifier.verifyOffline(bundle);
                if (!offline.valid) continue; // the bundle's own fault — a sibling's admit stands
                await this.#crdt.add(bundle, signal);
                this.#recordChecks(cid, bundle, false);
                pending.push({ cid, bundle });
            } catch {
                // Infrastructure, not the bundle (a chain read, a blockstore write): keep it.
                backlog.push(bundle);
            }
        }
        // Always enqueue checks already recorded, so a later join can resume them.
        // An interrupted retry already has a backlog. It must not replace a later
        // join's backlog or arm another retry after the topic has been left.
        if (pending.length > 0) this.#background.enqueue(pending);
        if (signal.aborted && wasIncomplete) return;
        this.#restoreBacklog = backlog;
        if (pending.length > 0) this.#onStateChanged();
        // Initial restore runs inside the join. Publish the backlog before letting
        // leave flush, so it never replaces the saved votes with a partial view.
        if (backlog.length > 0) signal.throwIfAborted();
        if (backlog.length === 0) {
            // The backlog just drained: re-arm the write it was suppressing, so the now-complete
            // view reaches disk even if the retry admitted nothing new (a re-join that raced us).
            if (wasIncomplete) this.#scheduleSnapshotWrite();
            return;
        }
        // Report the incompleteness once per restore (not once per retry): an operator needs to
        // know this topic's tally is missing persisted votes, not a line every backoff window.
        if (!wasIncomplete) this.#emitError(new SnapshotError("restore-incomplete", this.topic));
        this.#armRestoreRetry();
    }

    /**
     * Arm the next backlog retry (exponential backoff, capped). Kept armed for as long as the
     * backlog is non-empty and we stay joined: the alternative — giving up — means either
     * discarding the votes or suppressing this topic's snapshot writes forever.
     */
    #armRestoreRetry(): void {
        if (this.#restoreTimer !== undefined || !this.#joined) return;
        const delay = Math.min(RESTORE_RETRY_MS * 2 ** this.#restoreAttempts, RESTORE_RETRY_CAP_MS);
        this.#restoreAttempts += 1;
        const timer = setTimeout(() => {
            this.#restoreTimer = undefined;
            const backlog = this.#restoreBacklog;
            if (backlog.length === 0 || !this.#joined) return;
            void this.#admitRestored(backlog).catch(() => {
                // #admitRestored never throws; re-arm defensively so a backlog cannot strand.
                this.#armRestoreRetry();
            });
        }, delay);
        // Don't hold a Node process open; no-op in the browser.
        (timer as { unref?: () => void }).unref?.();
        this.#restoreTimer = timer;
    }

    /**
     * The contest's current root record, encoded **on demand** and cached until the winner-set
     * changes ({@link #markStateChanged}) or the bucket advances (expiry changes the set with no
     * message). Each encode writes its blocks to the blockstore — content-addressed and
     * idempotent — so directed bitswap can serve them to a chasing peer. Served by the fetch
     * responder and heartbeated on the topic; there is NO cut cadence (see DESIGN.md
     * "Checkpoints", "On-demand encode").
     */
    async rootRecord(): Promise<FetchRootRecord> {
        return (await this.#checkpoint()).record;
    }

    /** {@link rootRecord} together with the blocks and bundle CIDs of the encode that made it. */
    async #checkpoint(): Promise<CheckpointEncode> {
        // Filter by the voter-wide head sample (shared across contests, at most one heartbeat
        // interval old) rather than by whatever this engine's last join / recompute / signing
        // left behind: on a quiet node nothing else advanced that cache, and a record filtered by
        // a weeks-old bucket kept advertising bundles every reader pruned at join (issue #52).
        // In steady state this costs no chain read — the heartbeat keeps the sample fresh — and
        // an empty contest never reads at all.
        const bucket = this.#crdt.nodeCount() > 0 ? await this.#refreshBucket({ maxAgeMs: HEARTBEAT_INTERVAL_MS }) : this.#currentBucketCache;
        return this.#encodeCheckpoint(bucket);
    }

    async #encodeCheckpoint(bucket: number): Promise<CheckpointEncode> {
        const cached = this.#rootRecordCache;
        // Starting an encode consumes the dirty flag before its block writes. While those
        // writes are pending or after one fails, the previous cache is still stale. A peer
        // request or snapshot flush must re-encode instead of reusing it.
        if (!this.#checkpointDirty && this.#cachedEncode === this.#encodesStarted && cached?.bucket === bucket) return cached;
        // Serve only fully verified bundles: a provisional admit must not propagate through our
        // checkpoint, and the eligibility-filtered LWW reduction falls back to a wallet's newest
        // VERIFIED bundle when its newest overall is still pending (see crdt/types.ts). Nor an own
        // publish whose broadcast has not gone out (see #unsent): its check can settle first, and a
        // peer that fetched it then would keep a vote a failed broadcast takes back here.
        //
        // Consume the dirty flag HERE, in the same synchronous window as the winner snapshot —
        // not after the encode. The encode below awaits, and a state change landing mid-encode
        // (e.g. a background settlement) re-dirties the flag; clearing it after the awaits would
        // silently clobber that invalidation and pin this record until the next state change.
        this.#checkpointDirty = false;
        const encode = ++this.#encodesStarted;
        const entries = this.#crdt.currentEntries(bucket, (cid) => this.#isFullyVerified(cid) && !this.#unsent.has(cid.toString()));
        const winners = entries.map((e) => e.bundle);
        const { root, chunks, blocks } = await encodeCheckpoint(winners);
        for (const block of blocks) await this.#deps.blockstore.put(block.cid, block.bytes);
        const record: FetchRootRecord = {
            version: ROOT_RECORD_VERSION,
            root,
            // The chunk-CID index rides the fetch-protocol response so a cold joiner skips the
            // root-manifest bitswap round-trip (see DESIGN.md "Block pull"). Stripped from the
            // pubsub heartbeat by `encodeRootMessage`, which keeps that message constant-size.
            chunks,
            count: winners.length,
            sizeBytes: blocks.reduce((total, block) => total + block.bytes.length, 0)
        };
        const encoded: CheckpointEncode = { record, bucket, blocks, cids: new Set(entries.map((e) => e.cid.toString())) };
        // An encode that started later may already have cached a newer winner-set (an own vote
        // whose broadcast went out meanwhile, say) and consumed the dirty flag: keep that one.
        if (encode > this.#cachedEncode) {
            this.#rootRecordCache = encoded;
            this.#cachedEncode = encode;
        }
        return encoded;
    }

    /**
     * The root CID of this contest's current checkpoint, or `undefined` before the first
     * encode. The blocks it references are in the blockstore.
     */
    latestCheckpointRoot(): CID | undefined {
        return this.#rootRecordCache?.record.root;
    }

    /** Keep all admitted bundles, including pending checks and verified fallback winners. */
    retainsBlock(cid: CID): boolean {
        if (!this.#joined) return false;
        const key = CID.createV1(dagCborCode, cid.multihash).toString();
        return this.#checks.has(key) || (this.#rootRecordCache?.blocks.some((block) => block.cid.toString() === key) ?? false);
    }


    /**
     * The current root record plus its checkpoint chunk blocks, for the bulk responder's inline
     * path (see `BulkFetchRootRecord.chunkBlocks`): the blocks are already in hand from the same
     * on-demand encode that produced the record, so inlining them is a copy, never extra encoding
     * work. `chunkBlocks` aligns positionally with `record.chunks`; the root-manifest block is
     * excluded (a receiver handed a verified chunk index never fetches the manifest).
     */
    async rootRecordWithBlocks(): Promise<{ record: FetchRootRecord; chunkBlocks: CheckpointBlock[] }> {
        const { record, blocks: encoded } = await this.#checkpoint();
        // The blocks of the encode that made `record`; the by-CID lookup is still belt-and-braces
        // over positional slicing.
        const blocks = new Map(encoded.map((block) => [block.cid.toString(), block]));
        const chunkBlocks: CheckpointBlock[] = [];
        for (const chunk of record.chunks) {
            const block = blocks.get(chunk.toString());
            if (block === undefined) return { record, chunkBlocks: [] }; // can't inline coherently — serve the record alone
            chunkBlocks.push(block);
        }
        return { record, chunkBlocks };
    }

    /**
     * Ingest a root record fetched on this engine's behalf by the voter-wide bulk puller: a bulk
     * answer names every contest the peer serves, not just the batch that asked, so the voter fans
     * the surplus records out here (see {@link RootPullerHooks.onRecord}) instead of letting each
     * contest wait out its own discovery to ask for bytes already in hand. Identical handling to a
     * cold-start pull result — note the advertiser, chase a divergence — minus the fetch. A no-op
     * before join()/after leave() (no chaser to hand the hint to); throws surface to the caller's
     * catch exactly like a malformed pull.
     */
    async ingestRootRecord(peer: PeerId, encoded: Uint8Array): Promise<void> {
        if (this.#chaser === undefined) return;
        const record = decodeRootRecord(encoded);
        const own = await this.rootRecord();
        this.#notePeerRoot(peer.toString(), record.root);
        if (!record.root.equals(own.root)) {
            this.#chaser.chase(record.root, record.chunks, this.#sessionProvidersFor(record.root, peer));
        }
    }

    /**
     * Handle a heard root record (an unverifiable hint, surfaced by the gate at layer 1):
     * matching our own root ⇒ note it for heartbeat suppression; differing ⇒ chase it lazily and
     * answer with our own record at most once per interval. See DESIGN.md "Checkpoints".
     */
    async #handleRootRecord(record: RootRecord, from?: string): Promise<void> {
        if (from !== undefined) this.#notePeerRoot(from, record.root);
        const own = await this.#checkpoint();
        if (own.record.root.equals(record.root)) {
            this.#heardMatchingRoot = true;
            // Their checkpoint is ours byte for byte, so it demonstrably contains every bundle
            // ours does — including our own, but only those this encode put in it: not pending
            // ones, not own publishes still unsent (see #unsent), not one that settled since.
            // Nothing is chased here (there is no divergence to chase), so without this the ONE
            // case tier-3 attribution most wants to catch — a healthy topic where we and the
            // seeder have converged — would be the one case it never saw.
            this.#indexRootContents(record.root, this.#ownAmong(own.cids));
            return;
        }
        this.#chaser?.chase(record.root, undefined, this.#sessionProvidersFor(record.root));
        if (!this.#publishedRootThisInterval) {
            this.#publishedRootThisInterval = true;
            await this.#transport?.publishRootRecord(own.record);
        }
    }

    /** Note `peerId`'s latest advertised root (see {@link #peerRoots}); refreshes its eviction slot. */
    #notePeerRoot(peerId: string, root: CID): void {
        if (this.#peerRoots.has(peerId)) {
            this.#peerRoots.delete(peerId); // re-insert to refresh insertion order
        } else if (this.#peerRoots.size >= PEER_ROOTS_MAX) {
            const oldest = this.#peerRoots.keys().next().value;
            if (oldest !== undefined) this.#peerRoots.delete(oldest);
        }
        const key = root.toString();
        this.#peerRoots.set(peerId, key);
        // Many peers converge on one root, and most of them advertise it AFTER we chased it —
        // so attribution cannot wait for a decode that already happened. #decodedRoots is what
        // makes that retroactive.
        this.#attributeRoot(peerId, key);
    }

    /**
     * Record which of OUR bundles a decoded checkpoint contained, and credit every peer already
     * known to advertise that root. Called once per successful chase decode, with every bundle
     * CID the checkpoint referenced — INCLUDING ones we already hold, which is the whole point:
     * our own bundle is always already held, so the chase skips admitting it and would otherwise
     * never mention it.
     */
    #noteCheckpointContents(root: CID, cids: readonly CID[]): void {
        const mine = new Set<string>();
        for (const cid of cids) {
            const key = cid.toString();
            if (this.#ownCids.has(key)) mine.add(key);
        }
        this.#indexRootContents(root, mine);
    }

    /** Our own bundles among `cids`, the bundles one encode put in our checkpoint. */
    #ownAmong(cids: ReadonlySet<string>): Set<string> {
        const mine = new Set<string>();
        for (const key of cids) if (this.#ownCids.has(key)) mine.add(key);
        return mine;
    }

    /** Index `mine` under `root` (bounded, LRU) and credit every peer already at that root. */
    #indexRootContents(root: CID, mine: Set<string>): void {
        if (mine.size === 0) return; // nothing of ours in it — not worth an index entry
        const rootKey = root.toString();
        if (this.#decodedRoots.has(rootKey)) this.#decodedRoots.delete(rootKey); // refresh LRU slot
        else if (this.#decodedRoots.size >= DECODED_ROOTS_MAX) {
            const oldest = this.#decodedRoots.keys().next().value;
            if (oldest !== undefined) this.#decodedRoots.delete(oldest);
        }
        this.#decodedRoots.set(rootKey, mine);
        let credited = false;
        for (const [peerId, peerRoot] of this.#peerRoots) {
            if (peerRoot === rootKey) credited = this.#creditPeer(peerId, mine) || credited;
        }
        if (credited) this.#onStateChanged();
    }

    /** Credit `peerId` with every own CID in a root it advertises, if we decoded that root. */
    #attributeRoot(peerId: string, rootKey: string): void {
        const mine = this.#decodedRoots.get(rootKey);
        if (mine !== undefined && this.#creditPeer(peerId, mine)) this.#onStateChanged();
    }

    /** Add `peerId` to each own CID's attribution set; true if anything was new. */
    #creditPeer(peerId: string, ownCids: ReadonlySet<string>): boolean {
        let added = false;
        for (const key of ownCids) {
            if (!this.#ownCids.has(key)) continue; // evicted or expired since the decode
            let peers = this.#ownCheckpointPeers.get(key);
            if (peers === undefined) {
                peers = new Set<string>();
                this.#ownCheckpointPeers.set(key, peers);
            }
            if (!peers.has(peerId)) {
                const first = peers.size === 0;
                peers.add(peerId);
                added = true;
                if (first) {
                    const waiting = this.#ownCheckpointCbs.get(key);
                    this.#ownCheckpointCbs.delete(key);
                    if (waiting) {
                        for (const notify of waiting.values()) notify();
                    }
                }
            }
        }
        return added;
    }

    /** {@link Contest.trackOwnBundle}. */
    trackOwnBundle(cid: CID): void {
        const key = cid.toString();
        if (this.#ownCids.has(key)) return;
        if (this.#ownCids.size >= ContestEngine.#OWN_CIDS_MAX) {
            const oldest = this.#ownCids.values().next().value;
            if (oldest !== undefined) this.#forgetOwnBundle(oldest);
        }
        this.#ownCids.add(key);
    }

    /** {@link Contest.checksFor}. */
    checksFor(cid: CID): BundleChecks | undefined {
        const checks = this.#checks.get(cid.toString());
        return checks === undefined ? undefined : { ...checks };
    }

    /** {@link Contest.checkpointPeersFor}. */
    checkpointPeersFor(cid: CID): string[] {
        return [...(this.#ownCheckpointPeers.get(cid.toString()) ?? [])];
    }

    /**
     * The session seeds for chasing `root`: every still-connected peer whose last advertised
     * root is exactly `root` (see {@link #peerRoots}) — resolved against the node's live
     * connections both to recover the `PeerId` handle (the gate surfaces senders as strings)
     * and because seeding a gone peer is a wasted dial. `known` (the cold-start pull peer,
     * already in hand as a `PeerId`) is included unconditionally. Order is deterministic; the
     * session fans wants across its providers itself.
     */
    #sessionProvidersFor(root: CID, known?: PeerId): PeerId[] {
        const rootKey = root.toString();
        const providers: PeerId[] = known !== undefined ? [known] : [];
        const wanted = new Set<string>();
        for (const [peer, advertised] of this.#peerRoots) {
            if (advertised === rootKey && peer !== known?.toString()) wanted.add(peer);
        }
        if (wanted.size > 0) {
            // Optional call: unit-test fakes inject a bare `libp2p` without connection APIs.
            for (const connection of this.#deps.helia.libp2p.getConnections?.() ?? []) {
                if (!wanted.delete(connection.remotePeer.toString())) continue;
                providers.push(connection.remotePeer);
                if (wanted.size === 0) break;
            }
        }
        return providers;
    }

    /**
     * Arm the next heartbeat firing: {@link HEARTBEAT_INTERVAL_MS} jittered ±25%, re-armed
     * after each tick. The tick publishes our root record UNLESS this interval already carried
     * it — either a matching heartbeat was heard (suppression) or we already published (the
     * one-per-interval cap, shared with the divergence response).
     */
    #armHeartbeat(): void {
        const delay = HEARTBEAT_INTERVAL_MS * (0.75 + Math.random() * 0.5);
        const timer = setTimeout(() => {
            void this.#heartbeatTick(timer)
                .catch(() => {}) // transient publish/encode failure — next interval retries
                .finally(() => {
                    // A rejoin already armed its own timer while this tick was awaiting I/O.
                    if (this.#heartbeatTimer === timer) this.#armHeartbeat();
                });
        }, delay);
        // Don't hold a Node process open; no-op in the browser.
        (timer as { unref?: () => void }).unref?.();
        this.#heartbeatTimer = timer;
    }

    async #heartbeatTick(timer: ReturnType<typeof setTimeout>): Promise<void> {
        // Age the state out on the heartbeat cadence, not only on reads: a bundle can decay with
        // no message arriving, and until now nothing on a quiet node refreshed the bucket or ran
        // the prune, so decayed bundles stayed in memory, in the snapshot and in the served
        // checkpoint for as long as the node ran (issue #52). The head sample is shared across
        // every contest on the chain for one interval (`maxAgeMs`), so a directory's jittered
        // ticks cost one read per chain per interval, not one per contest — a bundle's expiry
        // window is days, so a head up to one interval old decides it just as well; an empty
        // contest still reads nothing.
        let pruned = 0;
        if (this.#crdt.nodeCount() > 0) {
            try {
                await this.#refreshBucket({ maxAgeMs: HEARTBEAT_INTERVAL_MS });
                if (this.#heartbeatTimer !== timer) return;
                pruned = await this.#pruneDecayed();
            } catch {
                // A head-read outage must not stop the heartbeat; the next tick retries, and
                // rootRecord() below serves whatever bucket it can read.
            }
            if (pruned > 0) this.#onStateChanged(); // re-encode, re-snapshot, re-announce, retally
        }
        if (this.#heartbeatTimer !== timer) return;
        // A root heard (or published) this interval matched the OLD winner-set; a prune that
        // changed it is a change the topic has not carried yet, so it is not suppressible.
        const suppressed = pruned === 0 && (this.#heardMatchingRoot || this.#publishedRootThisInterval);
        this.#heardMatchingRoot = false;
        this.#publishedRootThisInterval = false;
        if (suppressed) return;
        // Resolve the record before looking up the transport. A leave during the encode
        // invalidates this tick even if the contest has already rejoined.
        const record = await this.rootRecord();
        if (this.#heartbeatTimer === timer) await this.#transport?.publishRootRecord(record);
    }
}

/** The reactive read view over one contest engine ({@link Contest}). */
class ContestView implements Contest {
    readonly #engine: ContestEngine;
    readonly #updateCbs: Array<() => void> = [];
    readonly #errorCbs: Array<(error: unknown) => void> = [];
    /** Shared by concurrent callers until stop(). Also identifies who owns the engine listeners. */
    #subscription: Promise<void> | undefined;

    readonly #onEngineUpdate = (): void => {
        for (const cb of [...this.#updateCbs]) this.#engine.notifyListener(cb);
    };
    readonly #onEngineError = (error: unknown): void => {
        for (const cb of [...this.#errorCbs]) {
            try {
                cb(error);
            } catch {
                // This is the final reporting channel. Re-emitting here would call the
                // same failing listener recursively and hide the original error.
            }
        }
    };

    constructor(engine: ContestEngine) {
        this.#engine = engine;
    }

    get criteria(): Criteria {
        return this.#engine.criteria;
    }
    get topic(): string {
        return this.#engine.topic;
    }
    get tally(): ContestTally | undefined {
        return this.#engine.cachedTally;
    }

    checksFor(cid: CID): BundleChecks | undefined {
        return this.#engine.checksFor(cid);
    }
    checkpointPeersFor(cid: CID): string[] {
        return this.#engine.checkpointPeersFor(cid);
    }
    trackOwnBundle(cid: CID): void {
        this.#engine.trackOwnBundle(cid);
    }

    update(): Promise<void> {
        if (this.#subscription !== undefined) return this.#subscription;
        // Registered BEFORE the join, not after: the join restores this contest's persisted
        // snapshot, and every way that can go wrong (a blob discarded as corrupt, a restore an
        // RPC outage left incomplete — `SnapshotError`) is reported on the `error` event from
        // inside `join()`. Attaching afterwards made exactly those reports unobservable.
        this.#engine.addUpdateListener(this.#onEngineUpdate);
        this.#engine.addErrorListener(this.#onEngineError);
        const subscription = this.#engine.join().then(
            () => this.#engine.refreshTallyNow(),
            (error: unknown) => {
                // stop() may already have detached us and a later update() registered the same
                // callbacks for a new join. Only this subscription's own failure can undo it.
                if (this.#subscription === subscription) this.#unsubscribe();
                throw error;
            }
        );
        this.#subscription = subscription;
        return subscription;
    }

    #unsubscribe(): void {
        this.#engine.removeUpdateListener(this.#onEngineUpdate);
        this.#engine.removeErrorListener(this.#onEngineError);
        this.#subscription = undefined;
    }

    async stop(): Promise<void> {
        if (this.#subscription !== undefined) this.#unsubscribe();
        await this.#engine.leave();
    }

    getTally(): Promise<ContestTally> {
        return this.#engine.computeTally();
    }

    checkEligibility(args: { address: string }): Promise<EligibilityResult> {
        return this.#engine.checkEligibility(args);
    }

    /**
     * Internal hook (not part of the {@link Contest} interface): this contest's current checkpoint
     * root record, encoded on demand. The fetch responder and heartbeat use the engine directly;
     * this delegate exists so hosts/tests can inspect the checkpoint through the view.
     */
    rootRecord(): Promise<FetchRootRecord> {
        return this.#engine.rootRecord();
    }
    /** Internal hook: the root CID of the last-encoded checkpoint, or `undefined` before the first. */
    latestCheckpointRoot(): CID | undefined {
        return this.#engine.latestCheckpointRoot();
    }

    on(event: "update", cb: () => void): void;
    on(event: "error", cb: (error: unknown) => void): void;
    on(event: "update" | "error", cb: (error?: unknown) => void): void {
        if (event === "update") this.#updateCbs.push(cb as () => void);
        else if (event === "error") this.#errorCbs.push(cb as (error: unknown) => void);
    }
}

/** One publishable ballot over a contest engine ({@link ContestVote}). */
class ContestVotePublication implements ContestVote {
    readonly contestId: string;
    readonly votes: readonly Vote[];
    readonly signer: VoteSigner;
    readonly #engine: ContestEngine;
    readonly #stateCbs: Array<(state: PublishingState) => void> = [];
    readonly #errorCbs: Array<(error: unknown) => void> = [];
    #state: PublishingState = "stopped";
    #bundle: VotesBundle | undefined;
    #cid: CID | undefined;
    /**
     * Which `publish()` call owns the state machine. Incremented synchronously at the top of
     * `publish()`, BEFORE any await, and captured by every callback that attempt registers.
     *
     * A re-publish in a later window signs new bytes, so the previous attempt's bundle keeps its
     * own CID, stays live in the CRDT (a superseded bundle outlives its superseder's deferred
     * checks) and can still be verified, served by a peer, or evicted — long after a newer
     * attempt owns this object. Matching on the CID cannot separate the two: `#cid` still holds
     * the PREVIOUS attempt's value until the new `signVote()` resolves, so an old verdict landing
     * in that window passes a CID check and moves the wrong attempt. The token is established
     * before that window opens, so it does not. It also decouples the check from `#cid` entirely,
     * which is what lets a verdict that settles BEFORE `#cid` is assigned still be delivered
     * (the engine delivers each callback once and then drops it — a settlement ignored here is
     * lost for good).
     */
    #attempt = 0;
    /**
     * True once the background verifier evicted the current publish's bundle. The eviction can
     * land WHILE `publish()` is still broadcasting (the deferred checks run concurrently), and
     * its `"failed"` is terminal for this attempt — the in-flight publish must not stomp it
     * with `"publishing"`/`"published"`. Reset by the next `publish()` call.
     */
    #evicted = false;

    /** Is this callback's attempt still the one that owns the object? (see {@link #attempt}) */
    #isCurrent(attempt: number): boolean {
        return attempt === this.#attempt;
    }

    /**
     * Advance to a settled state, unless this attempt is already finished or further along.
     * Two orderings have to be tolerated, not just one: the deferred checks race the broadcast,
     * so a verdict can land before `publish()` resolves, and a peer can serve our bundle back to
     * us before our OWN gate read returns — peer evidence is strictly stronger (a peer
     * checkpoints only fully verified bundles), so it must never be overwritten by the weaker
     * local one arriving late.
     */
    #settle(attempt: number, state: "verified-locally" | "verified-by-peer"): void {
        if (!this.#isCurrent(attempt)) return;
        if (this.#evicted || this.#state === "failed" || this.#state === "verified-by-peer") return;
        if (state === "verified-locally" && this.#state === "verified-locally") return;
        this.#setState(state);
    }

    constructor(engine: ContestEngine, votes: Vote[], signer: VoteSigner) {
        this.#engine = engine;
        this.contestId = engine.criteria.contestId;
        this.votes = votes;
        this.signer = signer;
    }

    get topic(): string {
        return this.#engine.topic;
    }
    get publishingState(): PublishingState {
        return this.#state;
    }
    get bundle(): VotesBundle | undefined {
        return this.#bundle;
    }
    get checks(): BundleChecks | undefined {
        return this.#cid === undefined ? undefined : this.#engine.checksFor(this.#cid);
    }

    #setState(state: PublishingState): void {
        this.#state = state;
        for (const cb of [...this.#stateCbs]) this.#engine.notifyListener(() => cb(state));
    }

    #fail(error: unknown): void {
        this.#setState("failed");
        for (const cb of [...this.#errorCbs]) this.#engine.notifyListener(() => cb(error));
    }

    async publish(): Promise<PublishOutcome> {
        // Before the first await: every callback below is bound to THIS attempt, and the
        // previous attempt's callbacks stop being able to move this object the moment the
        // counter ticks — even though its bundle is still live and still verifiable.
        const attempt = ++this.#attempt;
        this.#evicted = false;
        // Set once signVote admitted the bundle locally, cleared once the broadcast went out: a
        // failure in between leaves nothing on the wire, so the catch takes the admit back.
        let unsent: { cid: CID; encoded: Uint8Array } | undefined;
        try {
            // Name preflight, also before joining: a vote whose carried community name
            // definitively fails to resolve to its claimed key would be silently dropped by
            // every verifier, so it is refused here (`InvalidCommunityNameError`) instead of
            // broadcast. A resolver outage does not block the publish (namesSettled: false —
            // the background verifier owns the deferred check).
            const namesSettled = await this.#engine.preflightNames(this.votes);
            await this.#engine.join();
            const broadcast = this.#engine.prepareBroadcast();
            this.#setState("signing");
            const { bundle, encoded, cid } = await this.#engine.signVote([...this.votes], this.signer, {
                owner: this,
                namesSettled,
                // The positive counterparts of `onEvicted`: our own deferred checks settling
                // clean, then a peer serving the bundle back to us in its checkpoint. Both
                // normally land after publish() has resolved.
                onVerified: () => this.#settle(attempt, "verified-locally"),
                onCheckpointedByPeer: () => this.#settle(attempt, "verified-by-peer"),
                // The one rejection a publisher can hear about (peers drop silently): our own
                // node's deferred checks evicting this bundle. Usually post hoc — publish() has
                // already resolved — so it surfaces as `error` + `publishingState: "failed"`.
                onEvicted: (error) => {
                    // Attempt-scoped like the positive verdicts: a superseded bundle is kept
                    // alive while its superseder's checks are pending, so an eviction of the
                    // PREVIOUS attempt's bytes must not fail the attempt that replaced it.
                    if (!this.#isCurrent(attempt)) return;
                    this.#evicted = true;
                    this.#fail(error);
                }
            });
            unsent = { cid, encoded };
            this.#bundle = bundle;
            this.#cid = cid;
            // Only from "signing": a deferred check can settle before this line runs (a cached
            // verdict needs no round trip), and "publishing" would walk that verdict backwards.
            if (this.#state === "signing") this.#setState("publishing");
            const { recipientCount } = await broadcast(cid, encoded);
            unsent = undefined;
            // An eviction that landed mid-broadcast already failed this attempt; the outcome
            // still resolves (the bundle DID hit the wire) but the state stays "failed". A
            // check that SETTLED mid-broadcast is not stomped either: "published" describes
            // the broadcast, and a verdict already in hand is further along than that.
            if (!this.#evicted && this.#state === "publishing") this.#setState("published");
            return { bundle, recipientCount, cid };
        } catch (error) {
            // Signed and admitted, but never broadcast: a "failed" vote must not stay counted
            // here or, once verified, be served to peers (see ContestEngine.retractUnsent).
            if (unsent !== undefined) this.#engine.retractUnsent(unsent.cid, unsent.encoded, this.#isCurrent(attempt) ? this : undefined);
            // Same scoping: two overlapping `publish()` calls are a misuse, but the loser's
            // rejection belongs to ITS caller (it is rethrown), not to the state machine a
            // later attempt now owns.
            if (this.#isCurrent(attempt)) this.#fail(error);
            throw error;
        }
    }

    on(event: "publishingstatechange", cb: (state: PublishingState) => void): void;
    on(event: "error", cb: (error: unknown) => void): void;
    on(event: "publishingstatechange" | "error", cb: (arg: never) => void): void {
        if (event === "publishingstatechange") this.#stateCbs.push(cb as (state: PublishingState) => void);
        else if (event === "error") this.#errorCbs.push(cb as (error: unknown) => void);
    }
}

/** Node fetch wraps network failures in a generic TypeError. Include only the
 * cause's short error code in the message, keeping the full cause for inspection. */
function announceFailureMessage(error: unknown): string {
    if (!(error instanceof Error)) return String(error);
    const cause = error.cause;
    const code = cause && typeof cause === "object" && "code" in cause ? cause.code : undefined;
    return typeof code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? `${error.message} (${code})` : error.message;
}

/**
 * The default `VoteClient`. Construct with the host-injected seams: a `helia` node (must carry a
 * gossipsub service, a blockstore, and a libp2p fetch service), a `chains` factory, an optional
 * `signer`, and optional `nameResolvers` (needed once votes carry community names). Contests are
 * addressed by their full criteria document at `createContest` / `createContestVote`; the library
 * has no knowledge of pkc-js or any other host: a host passes its own running Helia node in
 * directly. Republishing a live vote is the client's concern — see
 * {@link republishIntervalBuckets} and DESIGN.md "Republishing is the client's job".
 */
export class PubsubVoter implements VoteClient {
    readonly #deps: ResolvedDeps;
    /** One engine per contest, keyed by topic so byte-identical criteria share one CRDT/transport. */
    readonly #engines = new Map<string, ContestEngine>();
    /** Cached read views, one per topic (stable per-contest object). */
    readonly #views = new Map<string, ContestView>();
    /** True while the fetch responder is registered, making register/unregister idempotent. */
    #responderRegistered = false;
    /**
     * How many engines are currently joined to their topic. The fetch responder is registered
     * lazily while this is > 0 (see {@link ResolvedDeps.onTopicJoined}): no constructor work, no
     * public API — a node serves root records for exactly the contests it participates in.
     */
    #joinedEngines = 0;
    /** True once `destroy()` ran. Terminal: every create path then throws (mirrors pkc-js). */
    #destroyed = false;
    /** The voter's persistent caches (see {@link PubsubVoterOptions.dataPath}); closed on destroy. */
    readonly #storage: ReturnType<typeof makeStorage>;
    /**
     * The provider-record announcer, present only when {@link PubsubVoterOptions.httpRouterUrls}
     * names at least one router (and inert in the browser build regardless — see
     * `src/transport/announce/`). Started with the first joined topic and stopped with the last,
     * the same transitions that drive the lazy fetch responder: a node announces records for
     * exactly the contests it participates in, for exactly as long as it participates.
     */
    readonly #announcer: Announcer | undefined;
    /**
     * The root logger this voter logs into (mirrors `pkc.logger`): the host's own
     * {@link PubsubVoterOptions.logger} `instance` when one was given, otherwise a root the voter
     * created. Query it with `voter.logger.getLogs()`.
     */
    readonly logger: Logger;

    constructor(options: PubsubVoterOptions) {
        // Fail fast: the node must expose a gossipsub service, a blockstore, and a libp2p
        // fetch service. Throws MissingPubsubError / MissingBlockstoreError / MissingFetchError
        // at construction (not a lazy failure on the first publish/fetch) and narrows the handles.
        const { pubsub, blockstore, fetch } = requireHeliaServices(options.helia);
        // Same fail-fast for the resolvers: the spelling check (issue #81) calls `normalize` on
        // every resolver that handles a name, so one written against the pre-0.3.0 seam would
        // otherwise surface as a TypeError mid-verify. pkc-js refuses such a resolver too.
        for (const resolver of options.nameResolvers ?? []) {
            if (typeof resolver.normalize !== "function") {
                throw new TypeError(
                    `name resolver "${resolver.key}" has no normalize() — required since @bitsocial/bso-resolver 0.3.0 ` +
                        "and by pkc-js's NameResolverInterface; see DESIGN.md \"Tally\""
                );
            }
        }
        // Persistent caches, opened lazily (no disk is touched until a contest verifies): the
        // gate-result store and the name-resolution cache, both shared across every contest on
        // this voter. sqlite under dataPath on Node, IndexedDB in the browser, in-memory for
        // `dataPath: false` — see src/storage/.
        this.#storage = makeStorage({ dataPath: options.dataPath });
        const buffer = options.logger?.buffer;
        this.logger = options.logger?.instance ?? createLogger(buffer ? { buffer } : {});
        this.#deps = {
            helia: options.helia,
            pubsub,
            blockstore,
            fetch,
            // Every chain client is handed out through the read coalescer: pinned-block
            // `readContract` calls from ALL consumers (every contest, the gossip forward-gate,
            // the background verifier) merge into shared multicall3 round trips under one
            // per-client in-flight budget — see src/chain/coalescer.ts.
            chains: coalescingChainFactory(options.chains),
            registry: resolveRegistry(options.rules),
            nameResolvers: options.nameResolvers ?? [],
            nameResolverLogs: makeNameResolverLogs(this.logger.child({ namespace: LOG_NAMESPACE })),
            nameResolverHealth: makeNameResolverHealth(),
            onTopicJoined: this.#onTopicJoined,
            onTopicLeft: this.#onTopicLeft,
            onCheckpointChanged: () => this.#announcer?.notifyChange(),
            fetchBudget: makePerPeerBudget(COLD_START_PEER_FETCH_LIMIT),
            pullRoot: makeRootPuller(fetch, {
                // Verified inline chunk blocks land in the host blockstore, so the chases a bulk
                // answer triggers resolve locally instead of over bitswap (see RootPullerHooks).
                putBlock: async (cid, bytes) => {
                    await blockstore.put(cid, bytes);
                },
                // Fan surplus records out to the contests that did not ask (see RootPullerHooks):
                // fire-and-forget like the cold-start pull it substitutes for — an ingest failure
                // loses an optimisation, never a correctness property (live gossip + the heartbeat
                // still converge that contest).
                onRecord: (peer, topic, encoded) => {
                    const engine = this.#engines.get(topic);
                    if (engine?.joined) void engine.ingestRootRecord(peer, encoded).catch(() => {});
                }
            }),
            // One head-read coalescer per voter, shared by every contest on the (shared) gating
            // chain: a cold-start burst of concurrent tally recomputes shares one in-flight
            // getBlockNumber per chain instead of each firing its own (see makeHeadReader /
            // #refreshBucket).
            requestHead: makeHeadRequests(),
            gateStore: this.#storage.openLru({ cacheName: "gate-results", maxItems: GATE_RESULTS_MAX_ITEMS }),
            nameResolutionCache: makeNameResolutionCache(
                this.#storage.openLru({ cacheName: "name-resolutions", maxItems: NAME_RESOLUTIONS_MAX_ITEMS })
            ),
            snapshots: this.#storage.openSnapshots()
        };
        // The announcer touches libp2p (peer id, addresses, address events) only when routers are
        // configured, so a host that never announces pays nothing and injects nothing extra.
        if (options.httpRouterUrls !== undefined && options.httpRouterUrls.length > 0) {
            this.#announcer = makeAnnouncer({
                routerUrls: [...options.httpRouterUrls],
                libp2p: options.helia.libp2p,
                keys: this.#announceKeys,
                // An announce failure is a discoverability degradation for every joined contest,
                // so it surfaces through each one's error event (observational, like the announce
                // itself: never retried, never thrown) — a silent announce failure otherwise looks
                // exactly like a healthy seeder that nobody can find.
                onError: (url, error) => {
                    const announceError = new Error(
                        `provider announce to router ${url} failed: ${announceFailureMessage(error)}`,
                        { cause: error }
                    );
                    for (const engine of this.#engines.values()) {
                        if (engine.joined) engine.emitError(announceError);
                    }
                }
            });
        }
    }

    /**
     * The CIDs the announcer publishes, collected fresh per tick and batched into one record:
     * every JOINED contest's criteria CID (the discovery key — a provider record for it means
     * "I run this contest") plus its current checkpoint root + chunk CIDs (what the chase-time
     * parallel router lookup finds; converged seeders share identical chunk CIDs, so any of
     * them can serve a block). `rootRecord()` is the same on-demand, cached encode the fetch
     * responder serves — an encode failure still announces the criteria key alone.
     */
    readonly #announceKeys = async (): Promise<string[]> => {
        const keys: string[] = [];
        for (const engine of this.#engines.values()) {
            if (!engine.joined) continue;
            keys.push(engine.topic.slice(TOPIC_PREFIX.length));
            try {
                const record = await engine.rootRecord();
                keys.push(record.root.toString());
                for (const chunk of record.chunks) keys.push(chunk.toString());
            } catch {
                // Encode failure — best-effort: the criteria CID (the discovery key) still goes out.
            }
        }
        // Contests can share CIDs (e.g. two vote-less contests share the empty-checkpoint root).
        return [...new Set(keys)];
    };

    /** Guard the create paths after {@link destroy}: a destroyed voter is terminal. */
    #assertLive(): void {
        if (this.#destroyed) throw new VoterDestroyedError();
    }

    async createContest(args: { criteria: Criteria }): Promise<Contest> {
        this.#assertLive();
        const engine = await this.#engineFor(this.#validateCriteria(args.criteria));
        const existing = this.#views.get(engine.topic);
        if (existing) return existing;
        const view = new ContestView(engine);
        this.#views.set(engine.topic, view);
        return view;
    }

    async createContestVote(args: { criteria: Criteria; votes: Vote[]; signer: VoteSigner }): Promise<ContestVote> {
        this.#assertLive();
        const engine = await this.#engineFor(this.#validateCriteria(args.criteria));
        return new ContestVotePublication(engine, args.votes, args.signer);
    }

    /**
     * Strictly validate one criteria document at the create seam: `CriteriaSchema` (shape,
     * canonical encodability) plus the rule registry (an unimplemented rule must recuse, not
     * miscount — `UnknownRuleError`). The parsed result is what gets encoded, so the engine and
     * the topic always derive from a schema-clean document.
     */
    #validateCriteria(input: Criteria): Criteria {
        const criteria = CriteriaSchema.parse(input);
        validateCriteriaRules(criteria, this.#deps.registry);
        return criteria;
    }

    /** Build (or return the cached) engine for one already-validated criteria, keyed by topic. */
    async #engineFor(criteria: Criteria): Promise<ContestEngine> {
        const cid = await criteriaCid(criteria);
        // Again after the await: a destroy() that ran meanwhile marked only the engines that existed
        // then, so one built now would join, subscribe and serve on a voter whose storage is closed.
        this.#assertLive();
        const topic = TOPIC_PREFIX + cid.toString();
        const existing = this.#engines.get(topic);
        if (existing) return existing;
        const engine = new ContestEngine(criteria, topic, cid.bytes, this.#deps);
        this.#engines.set(topic, engine);
        return engine;
    }

    /**
     * The fetch-protocol responder: answer `"<topic>/root"` with that contest's current root
     * record, encoded on demand (see DESIGN.md "Checkpoints"). Unauthenticated and tiny by
     * design — a request can never compel blocks; those travel over directed bitswap. An
     * unknown topic, foreign key shape, or encode failure answers nothing. So does a contest
     * whose engine exists but is not joined (e.g. a ballot created but never published): this
     * node holds no view of that contest, and an empty record would masquerade as one.
     */
    readonly #rootLookup = async (keyBytes: Uint8Array): Promise<Uint8Array | undefined> => {
        // `@libp2p/fetch` hands the lookup the requested key as raw bytes; decode the utf8 topic
        // string the requester sent (`rootFetchKey(topic)`) before matching.
        const key = new TextDecoder().decode(keyBytes);
        if (key === BULK_ROOTS_FETCH_KEY) return await this.#bulkRootsAnswer();
        if (!key.endsWith(ROOT_FETCH_KEY_SUFFIX)) return undefined;
        const engine = this.#engines.get(key.slice(0, -ROOT_FETCH_KEY_SUFFIX.length));
        if (!engine?.joined) return undefined;
        try {
            return encodeRootRecord(await engine.rootRecord());
        } catch {
            return undefined;
        }
    };

    /**
     * The bulk half of the responder (see {@link BULK_ROOTS_FETCH_KEY}): one reply carrying the
     * root record of every joined contest, so a directory-sized cold joiner pays one round trip
     * instead of one per contest. Same rules as the per-topic answer, applied per entry — an
     * unjoined engine or an encode failure contributes nothing rather than a zero record that
     * would masquerade as an empty contest.
     *
     * Capped at {@link BULK_ROOTS_MAX_RECORDS}: a request must never be able to compel unbounded
     * encoding work. Truncation is safe and invisible to correctness — a caller that wanted a
     * topic missing from the answer falls back to fetching it individually.
     *
     * Answers an EMPTY map rather than nothing when it serves no contest, and that distinction is
     * load-bearing. A pre-bulk peer has this prefix registered but does not know this key, so it
     * answers nothing; if "serves nothing" also answered nothing, a seeder caught mid-startup would
     * be indistinguishable from one that will never support bulk, and the caller — which remembers
     * that verdict for the session — would fall back to one fetch per contest against a peer that
     * was about to serve the whole directory in one. An empty map says "I speak bulk, I have
     * nothing yet", which is a different and recoverable answer.
     */
    async #bulkRootsAnswer(): Promise<Uint8Array | undefined> {
        const joined = [...this.#engines.entries()].filter(([, engine]) => engine.joined).slice(0, BULK_ROOTS_MAX_RECORDS);
        const records: BulkRootRecords = {};
        // The checkpoint payload rides along while the budget lasts (see BULK_ROOTS_MAX_INLINE_BYTES):
        // chunk blocks come from the same encode cache as the record, so inlining is a copy, and a
        // record past the budget simply answers without blocks — its chase fetches them as before.
        let inlineBudget = BULK_ROOTS_MAX_INLINE_BYTES;
        // Sequential on purpose: `rootRecord()` is served from the engine's on-demand encode cache
        // and this runs on the serving side of an unauthenticated request, so it must not fan out.
        for (const [topic, engine] of joined) {
            try {
                const { record, chunkBlocks } = await engine.rootRecordWithBlocks();
                const inlineBytes = chunkBlocks.reduce((total, block) => total + block.bytes.length, 0);
                if (chunkBlocks.length > 0 && inlineBytes <= inlineBudget) {
                    inlineBudget -= inlineBytes;
                    records[topic] = { ...record, chunkBlocks: chunkBlocks.map((block) => block.bytes) };
                } else {
                    records[topic] = record;
                }
            } catch {
                // This contest contributes nothing; the rest of the directory still answers.
            }
        }
        try {
            return encodeBulkRootRecords(records);
        } catch {
            return undefined;
        }
    }

    /**
     * Lazy responder lifecycle, driven by the engines' real join/leave transitions: the first
     * joined topic registers the fetch responder, the last left topic unregisters it. This is an
     * invariant, not an opt-in — any node participating in a topic answers root-record fetches
     * there, symmetric with the heartbeat it already broadcasts.
     */
    readonly #onTopicJoined = (): void => {
        this.#joinedEngines += 1;
        // A join adds a criteria CID to the announced key set (and the first join starts the
        // announcer's timers/listeners) — the debounce coalesces a directory-wide join into one
        // announce per router.
        this.#announcer?.start();
        this.#announcer?.notifyChange();
        if (this.#responderRegistered) return;
        this.#deps.fetch.registerLookupFunction(TOPIC_PREFIX, this.#rootLookup);
        this.#responderRegistered = true;
    };

    readonly #onTopicLeft = (): void => {
        this.#joinedEngines -= 1;
        // Last topic left: stop refreshing records; what is already written ages out by the
        // router's TTL (there is no un-announce), symmetric with the responder unregistering.
        if (this.#joinedEngines <= 0) {
            this.#announcer?.stop();
            this.#unregisterResponder();
        }
    };

    retainsBlock(cid: CID): boolean {
        for (const engine of this.#engines.values()) {
            if (engine.retainsBlock(cid)) return true;
        }
        return false;
    }

    async stop(): Promise<void> {
        // Reset each read view (detach its engine listeners, clear `#subscription`) so it can
        // `update()` again — this is what keeps `stop()` reusable. Also leave every engine, which
        // covers those with no view (created via `createContestVote`); `leave()` is idempotent, so
        // double-leaving a view's engine is a no-op. Each real leave notifies `#onTopicLeft`, so the
        // responder unregisters exactly when the last joined topic is left. Every leave is queued
        // before the first await: an `update()` racing this stop then joins after all of them.
        // Queued in two passes, its join landed between a view's leave and the second leave of the
        // same engine, which left the topic under a view that stayed subscribed.
        await Promise.all([
            ...[...this.#views.values()].map((view) => view.stop()),
            ...[...this.#engines.values()].map((engine) => engine.leave())
        ]);
    }

    async destroy(): Promise<void> {
        // Terminal, mirroring pkc-js: mark the voter and every engine destroyed BEFORE tearing
        // down, so any create path and any pre-existing view/publication (whose `update()` /
        // `publish()` funnels through `engine.join()`) now throws `VoterDestroyedError`. `stop()`
        // then resets the views and leaves every topic (unregistering the responder via the
        // counted release); the explicit unregister first is the terminal-path safety net.
        // Unlike `stop()`, the client does not come back.
        this.#destroyed = true;
        for (const engine of this.#engines.values()) engine.markDestroyed();
        this.#announcer?.stop();
        this.#unregisterResponder();
        await this.stop();
        // Close the persistent caches last (Node: the sqlite handles) — engines are already
        // terminal and each `leave()` waited for its snapshot writes in flight, so nothing can
        // race a write. `stop()` deliberately leaves them open: a
        // stopped voter is reusable and its caches stay warm.
        await this.#storage.destroy();
    }

    #unregisterResponder(): void {
        if (!this.#responderRegistered) return;
        this.#deps.fetch.unregisterLookupFunction(TOPIC_PREFIX, this.#rootLookup);
        this.#responderRegistered = false;
    }
}
