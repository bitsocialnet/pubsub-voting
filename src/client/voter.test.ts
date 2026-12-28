import { describe, it, expect, vi, afterEach } from "vitest";
import { z } from "zod";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { base58btc } from "multiformats/bases/base58";
import { multiaddr } from "@multiformats/multiaddr";
import type { PeerId } from "@libp2p/interface";
import PkcLogger, { createLogger, type Logger } from "@pkcprotocol/pkc-logger";
import { PubsubVoter, republishIntervalBuckets, makeHeadReader, type PublishingState } from "./voter.js";
import { GATE_GRACE_MS, GATE_RETRY_MS } from "../verify/gate-grace.js";
import {
    decodeVoteMessage,
    decodeRootRecord,
    decodeBulkRootRecords,
    encodeRootMessage,
    encodeRootRecord,
    rootFetchKey,
    BULK_ROOTS_FETCH_KEY,
    ROOT_RECORD_VERSION,
    type RootRecord,
    type FetchRootRecord
} from "../transport/messages.js";
import { TOPIC_PREFIX } from "../topic.js";
import { createTestPeer, verifyProvidersBody } from "../transport/announce/router-verifier.test-fixtures.js";
import type { ChainClient, ChainClientFactory, NameResolver } from "../chain/types.js";
import type { VoteSigner } from "../signer/types.js";
import type { Rule, RuleRegistry, RuleResult } from "../rules/types.js";
import type { Criteria } from "../schema/criteria.js";
import type { FetchServiceLike, HeliaInstance, PubsubService } from "../transport/types.js";
import {
    InvalidCommunityNameError,
    MissingBlockstoreError,
    MissingChainClientError,
    MissingFetchError,
    MissingPubsubError,
    SnapshotError,
    UnknownRuleError,
    VoteEvictedError,
    VoterDestroyedError
} from "../errors.js";
import { topicFor, criteriaCid } from "../topic.js";
import { blockForBytes, encodeCheckpoint } from "../checkpoint/codec.js";
import { bundleCidForBytes, encodeBundle } from "../crdt/codec.js";
import { ballotTypedData, EIP712_SIGNATURE_TYPE } from "../signer/eip712.js";
import { privateKeyToAccount } from "viem/accounts";
import {
    bizCriteria,
    bizGateRef,
    fakeHelia,
    fakeHeliaWithoutPubsub,
    fakeHeliaWithoutBlockstore,
    fakeHeliaWithoutFetch,
    fakeFetchService,
    rootFetchService,
    fakeChains,
    stubChains,
    fakeSigner,
    realSigner,
    SECOND_TEST_PRIVATE_KEY
} from "../test-fixtures.js";

/** A valid base58btc IPNS community key (VotesBundleSchema rejects non-keys, so a real one is needed). */
const VALID_KEY = "12D3KooWEyoppNCUx8Yx66oV9fVnrJmG92pTuY6zbLDaz8T5XCiL";
/** A different key, for name resolutions that must NOT match the claimed `publicKey`. */
const OTHER_KEY = "12D3KooWQYV9dGMFoRzNStwpXztXaBUjtPqi6aU76ZgUriHhKust";
/** A one-community upvote used across the publish tests. */
const VOTE = [{ community: { publicKey: VALID_KEY }, vote: 1 }];
/** A second community's upvote, for tests that need two distinguishable ballots. */
const OTHER_VOTE = [{ community: { publicKey: OTHER_KEY }, vote: 1 }];
/** The same upvote carrying a resolvable community name (exercises the name pipeline). */
const NAMED_VOTE = [{ community: { name: "memes.bso", publicKey: VALID_KEY }, vote: 1 }];

/**
 * A chain factory whose current block advances between calls, so a vote published at one bucket can
 * be observed decaying at a later one. `readContract` returns 1 (constant weight ignores it).
 */
function advancingChains(currentBlock: () => bigint): ChainClientFactory {
    const client = {
        getBlockNumber: async () => currentBlock(),
        getBlock: async () => ({ hash: `0x${"11".repeat(32)}` }),
        readContract: async () => 1n
    };
    return () => client as unknown as ChainClient;
}

/**
 * A chain factory whose `readContract` (the gate's balance read) blocks until `release()`, so a
 * test can observe the provisional (chainVerified: false) window deterministically before the
 * background verifier settles it.
 */
function gatedChains(head = 43200n): { chains: ChainClientFactory; release: () => void } {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const client = {
        getBlockNumber: async () => head,
        getBlock: async () => ({ hash: `0x${"11".repeat(32)}` }),
        readContract: async () => {
            await gate;
            return 1n;
        }
    };
    return { chains: () => client as unknown as ChainClient, release };
}

/**
 * A `.bso` resolver whose FIRST `resolve` throws (the publish-time preflight's call — a
 * transient outage, so the publish proceeds with the name check deferred) and whose later
 * calls block until `release()`, so a test can observe the provisional (nameResolved: false)
 * window deterministically before the background verifier settles the name check.
 */
function gatedResolver(publicKey: string): { resolver: NameResolver; release: () => void } {
    let release!: () => void;
    let calls = 0;
    const gate = new Promise<void>((resolve) => (release = resolve));
    return {
        resolver: {
            key: "gated",
            provider: "test",
            canResolve: ({ name }) => name.endsWith(".bso"),
            normalize: ({ name }) => name.toLowerCase(),
            resolve: async () => {
                calls += 1;
                if (calls === 1) throw new Error("registry briefly down"); // fails the preflight open
                await gate;
                return { publicKey };
            }
        },
        release
    };
}

/** A `.bso` resolver that instantly resolves every name to `publicKey` (or to no record). */
function instantResolver(publicKey: string | undefined): NameResolver {
    return {
        key: "instant",
        provider: "test",
        canResolve: ({ name }) => name.endsWith(".bso"),
        normalize: ({ name }) => name.toLowerCase(),
        resolve: async () => (publicKey === undefined ? undefined : { publicKey })
    };
}

/**
 * A Helia node whose gossipsub `publish` is a spy, so a test can count broadcasts: every
 * publish/heartbeat calls `publishBundle`/`publishRootRecord` → `publish`. Otherwise a no-op node.
 */
function spyableHelia(): { helia: HeliaInstance; publish: ReturnType<typeof vi.fn> } {
    const publish = vi.fn(async () => ({ recipients: [{ toString: () => "recipient1" } as unknown as PeerId] }));
    const pubsub = {
        publish,
        subscribe: () => {},
        unsubscribe: () => {},
        getSubscribers: () => [],
        addEventListener: () => {},
        removeEventListener: () => {},
        topicValidators: new Map()
    } satisfies PubsubService;
    const blockstore = { get: async () => new Uint8Array(), put: async (cid: unknown) => cid, has: async () => false };
    const helia = { libp2p: { services: { pubsub, fetch: fakeFetchService() } }, blockstore } as unknown as HeliaInstance;
    return { helia, publish };
}

/**
 * A Helia node whose gossipsub records `subscription-change` listeners (dispatchable by the
 * test) and whose fetch service logs each pulled peer — the seams the cold-start re-pull
 * (issue #15) rides. `fetch` answers a definitive "no record" (undefined), so a pull completes
 * without retries and without needing a decodable root record.
 */
function subscribableHelia(): {
    helia: HeliaInstance;
    fetchedPeers: string[];
    listenerCount: () => number;
    dispatch: (peerId: string, topic: string, subscribe?: boolean) => void;
} {
    type Listener = (evt: { detail: { peerId: PeerId; subscriptions: Array<{ topic: string; subscribe: boolean }> } }) => void;
    const listeners = new Set<Listener>();
    const fetchedPeers: string[] = [];
    const pubsub = {
        publish: async () => ({ recipients: [] as PeerId[] }),
        subscribe: () => {},
        unsubscribe: () => {},
        getSubscribers: () => [],
        addEventListener: (type: string, listener: unknown) => {
            if (type === "subscription-change") listeners.add(listener as Listener);
        },
        removeEventListener: (type: string, listener: unknown) => {
            listeners.delete(listener as Listener);
        },
        topicValidators: new Map()
    } as unknown as PubsubService;
    // Current-generation peers (`speaksBulk` defaults true), serving no contest: they answer the
    // bulk key with an EMPTY map, which is a definitive "no record" for every topic — no retry,
    // nothing to decode, and exactly ONE request per peer. That keeps `fetchedPeers` a faithful
    // log of WHICH peers the re-pull chose, which is all this suite is about. (A pre-bulk peer
    // would log twice per peer: the bulk probe plus the per-topic fallback.)
    const fetch = rootFetchService({ onFetch: (peer) => fetchedPeers.push(peer) });
    const blockstore = { get: async () => new Uint8Array(), put: async (cid: unknown) => cid, has: async () => false };
    const helia = { libp2p: { services: { pubsub, fetch } }, blockstore } as unknown as HeliaInstance;
    return {
        helia,
        fetchedPeers,
        listenerCount: () => listeners.size,
        dispatch: (peerId, topic, subscribe = true) => {
            for (const listener of [...listeners]) {
                listener({ detail: { peerId: { toString: () => peerId } as unknown as PeerId, subscriptions: [{ topic, subscribe }] } });
            }
        }
    };
}

describe("PubsubVoter construction", () => {
    it("throws MissingPubsubError when the node's libp2p has no gossipsub service", () => {
        expect(
            () => new PubsubVoter({ dataPath: false, helia: fakeHeliaWithoutPubsub(), chains: fakeChains() })
        ).toThrow(MissingPubsubError);
    });

    it("throws MissingBlockstoreError when the node has no blockstore", () => {
        expect(
            () => new PubsubVoter({ dataPath: false, helia: fakeHeliaWithoutBlockstore(), chains: fakeChains() })
        ).toThrow(MissingBlockstoreError);
    });

    it("throws MissingFetchError when the node's libp2p has no fetch service", () => {
        expect(
            () => new PubsubVoter({ dataPath: false, helia: fakeHeliaWithoutFetch(), chains: fakeChains() })
        ).toThrow(MissingFetchError);
    });

    it("holds no identity of its own: the signer is the ballot's, and the ballot exposes it", async () => {
        const voter = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains: fakeChains() });
        const signer = fakeSigner();
        const vote = await voter.createContestVote({ criteria: bizCriteria(), votes: VOTE, signer });
        expect(vote.signer).toBe(signer);
    });
});

describe("PubsubVoter.createContest", () => {
    it("derives the correct topic and criteria", async () => {
        const voter = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains: fakeChains() });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        expect(contest.topic).toBe(await topicFor(bizCriteria()));
        expect(contest.criteria.contestId).toBe("biz");
    });

    it("returns the stable per-contest object for byte-identical criteria", async () => {
        const voter = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains: fakeChains() });
        const a = await voter.createContest({ criteria: bizCriteria() });
        const b = await voter.createContest({ criteria: bizCriteria() });
        expect(a).toBe(b);
    });

    it("forks byte-distinct criteria into distinct contests even under a shared contestId", async () => {
        // Engines are keyed by topic (the criteria bytes), not by contestId: two documents that
        // happen to share an id are different contests on different topics.
        const voter = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains: fakeChains() });
        const a = await voter.createContest({ criteria: bizCriteria() });
        const b = await voter.createContest({ criteria: { ...bizCriteria(), voteExpiryBuckets: 60 } });
        expect(a).not.toBe(b);
        expect(a.topic).not.toBe(b.topic);
        expect(b.criteria.contestId).toBe("biz");
    });

    it("rejects an invalid criteria document (strict schema at the create seam)", async () => {
        const voter = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains: fakeChains() });
        const missingFields = { contestId: "x", name: "/x/" } as unknown as ReturnType<typeof bizCriteria>;
        await expect(voter.createContest({ criteria: missingFields })).rejects.toThrow();
        const unknownField = { ...bizCriteria(), extra: 1 } as unknown as ReturnType<typeof bizCriteria>;
        await expect(voter.createContest({ criteria: unknownField })).rejects.toThrow();
    });

    it("rejects a criteria naming a rule this client does not implement (recuse, not miscount)", async () => {
        const voter = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains: fakeChains() });
        const foreignRule = { ...bizCriteria(), requires: { ...bizCriteria().requires, rules: ["not-a-rule"] } };
        await expect(voter.createContest({ criteria: foreignRule })).rejects.toThrow(UnknownRuleError);
    });

    it("rejects a criteria requiring a chain the host's factory cannot resolve (recuse, not miscount)", async () => {
        const voter = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains: () => undefined });
        await expect(voter.createContest({ criteria: bizCriteria() })).rejects.toThrow(MissingChainClientError);
        await expect(voter.createContest({ criteria: bizCriteria() })).rejects.toThrow(/chainId 8453/);
    });

    it("rejects a criteria still declaring requires.chains (loud error, never a silent re-topic)", async () => {
        // Chains are named once, by `bucketChainId`. A document still carrying the old ticker map
        // (with or without the even older `rpcUrls`) must fail loudly: a stripping schema would
        // drop the key and derive a DIFFERENT topic from the one the author's bytes imply.
        const voter = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains: fakeChains() });
        const criteria = bizCriteria();
        const withChains = {
            ...criteria,
            requires: { ...criteria.requires, chains: { base: { chainId: 8453, rpcUrls: ["https://mainnet.base.org"] } } }
        } as unknown as ReturnType<typeof bizCriteria>;
        await expect(voter.createContest({ criteria: withChains })).rejects.toThrow();
    });
});

describe("createContestVote (publish path)", () => {
    it("rejects an invalid criteria document like createContest", async () => {
        const voter = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains: fakeChains() });
        const missingFields = { contestId: "x", name: "/x/" } as unknown as ReturnType<typeof bizCriteria>;
        await expect(voter.createContestVote({ criteria: missingFields, votes: [], signer: fakeSigner() })).rejects.toThrow();
    });

    it("signs each ballot with ITS OWN signer, so one voter publishes for several wallets", async () => {
        // Identity is per-ballot, not per-voter: a host holding two keys publishes both through the
        // one voter on its shared node, and the CRDT keys them apart by the address each recovers to.
        const voter = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains: stubChains() });
        const alice = "0x00000000000000000000000000000000000000aa";
        const bob = "0x00000000000000000000000000000000000000bb";
        const first = await voter.createContestVote({ criteria: bizCriteria(), votes: VOTE, signer: fakeSigner(alice) });
        const second = await voter.createContestVote({ criteria: bizCriteria(), votes: VOTE, signer: fakeSigner(bob) });

        expect((await first.publish()).bundle.address).toBe(alice);
        expect((await second.publish()).bundle.address).toBe(bob);

        // Two wallets, two winner-set slots: one vote each on the same community.
        const contest = await voter.createContest({ criteria: bizCriteria() });
        expect((await contest.getTally()).ranking[0]?.weight).toBe(2n);
    });

    it("walks publishingState stopped -> signing -> publishing -> succeeded and resolves the bundle", async () => {
        const voter = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains: stubChains() });
        const vote = await voter.createContestVote({ criteria: bizCriteria(), votes: VOTE, signer: fakeSigner() });
        const states: PublishingState[] = [];
        vote.on("publishingstatechange", (s) => states.push(s));
        expect(vote.publishingState).toBe("stopped");

        const { bundle, recipientCount } = await vote.publish();
        expect(states).toEqual(["signing", "publishing", "published"]);
        expect(vote.publishingState).toBe("published");
        expect(vote.bundle).toBe(bundle);
        expect(recipientCount).toBe(1); // gossipsub `recipients.length`, surfaced through the facade
        expect(bundle.address).toBe("0x0000000000000000000000000000000000000001");
        // blockNumber is the bucket boundary: bucketForBlock(43200)=1, sampleBlockForBucket(1)=43200.
        expect(bundle.blockNumber).toBe(43200);
        expect(bundle.votes[0]!.community.publicKey).toBe(VALID_KEY);
    });

    it("broadcasts the bundle once over the host node's gossipsub", async () => {
        const { helia, publish } = spyableHelia();
        const voter = new PubsubVoter({ dataPath: false, helia, chains: stubChains() });
        const vote = await voter.createContestVote({ criteria: bizCriteria(), votes: VOTE, signer: fakeSigner() });
        await vote.publish();
        // Exactly one bundle-kind message (the live delta). The heartbeat only fires 10 min out.
        const bundleBroadcasts = publish.mock.calls.filter((call) => {
            try {
                return decodeVoteMessage((call as [string, Uint8Array])[1]).kind === "bundle";
            } catch {
                return false;
            }
        }).length;
        expect(bundleBroadcasts).toBe(1);
    });
});

describe("Contest read view + tally", () => {
    // Fake timers installed by a test that then fails an assertion would otherwise leak into
    // every later test in this block, turning one failure into a cascade.
    afterEach(() => {
        vi.useRealTimers();
    });

    it("returns an empty ranking for a contest with no votes (no chain reads)", async () => {
        const voter = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains: fakeChains() });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        expect(await contest.getTally()).toEqual({ contestId: "biz", ranking: [] });
    });

    it("reflects a published vote end-to-end (publish -> shared engine CRDT -> tally)", async () => {
        const voter = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains: stubChains() });
        await (await voter.createContestVote({ criteria: bizCriteria(), votes: VOTE, signer: fakeSigner() })).publish();

        const contest = await voter.createContest({ criteria: bizCriteria() });
        const tally = await contest.getTally();
        expect(tally.ranking).toHaveLength(1);
        expect(tally.ranking[0]!.community.publicKey).toBe(VALID_KEY);
        expect(tally.ranking[0]!.weight).toBe(1n); // constant weight, 1 pass = 1 vote
    });

    it("admits an own vote provisionally: chainVerified flips once the background gate read lands", async () => {
        const { chains, release } = gatedChains();
        const voter = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains });
        await (await voter.createContestVote({ criteria: bizCriteria(), votes: VOTE, signer: fakeSigner() })).publish();
        const contest = await voter.createContest({ criteria: bizCriteria() });

        // The vote counts immediately (render fast), but its gate read has not landed yet.
        const before = await contest.getTally();
        expect(before.ranking).toHaveLength(1);
        expect(before.ranking[0]!.chainVerified).toBe(false);

        release(); // the RPC answers — the background verifier settles the gate check
        await vi.waitFor(async () => expect((await contest.getTally()).ranking[0]?.chainVerified).toBe(true));
    });

    it.each([0, 1])("reuses a persisted head check only in its original minute (restart +%i min)", async (minutes) => {
        const firstMinute = 1_800_000_000_000;
        vi.useFakeTimers({ toFake: ["Date"], now: firstMinute });
        const { mkdtempSync } = await import("node:fs");
        const { tmpdir } = await import("node:os");
        const { join } = await import("node:path");
        const dataPath = mkdtempSync(join(tmpdir(), "pubsub-voting-voter-test-"));
        const countingChains = (): { chains: ChainClientFactory; gateReads: () => number } => {
            let gateReads = 0;
            const client = {
                getBlockNumber: async () => 43200n,
                getBlock: async () => ({ hash: `0x${"11".repeat(32)}` }),
                readContract: async ({ functionName }: { functionName?: string } = {}) => {
                    gateReads += 1;
                    return functionName === "supportsInterface" ? true : 1n;
                }
            };
            return { chains: () => client as unknown as ChainClient, gateReads: () => gateReads };
        };

        // Session 1: publish, let the background gate read settle (and persist), then destroy.
        const first = countingChains();
        const voterA = new PubsubVoter({ dataPath, helia: fakeHelia(), chains: first.chains });
        await (await voterA.createContestVote({ criteria: bizCriteria(), votes: VOTE, signer: fakeSigner() })).publish();
        const contestA = await voterA.createContest({ criteria: bizCriteria() });
        await vi.waitFor(async () => expect((await contestA.getTally()).ranking[0]?.chainVerified).toBe(true));
        expect(first.gateReads()).toBe(2); // the gate's ERC-5192 lock probe + the wallet's balanceOf
        await voterA.destroy();

        // A restart in the next minute needs fresh head reads even in the same voting bucket.
        vi.setSystemTime(firstMinute + minutes * 60_000);
        const second = countingChains();
        const voterB = new PubsubVoter({ dataPath, helia: fakeHelia(), chains: second.chains });
        await (await voterB.createContestVote({ criteria: bizCriteria(), votes: VOTE, signer: fakeSigner() })).publish();
        const contestB = await voterB.createContest({ criteria: bizCriteria() });
        await vi.waitFor(async () => expect((await contestB.getTally()).ranking[0]?.chainVerified).toBe(true));
        expect(second.gateReads()).toBe(minutes === 0 ? 0 : 2);
        await voterB.destroy();
    });

    it("purges persisted gate entries the rule declares dead as its head epoch rolls", async () => {
        // Purging moved INTO the rule with the keys: the engine no longer knows what an entry is
        // keyed by, so only the rule can say what is unreachable. `erc5192-min-balance` keys its
        // head reads by a one-minute window and drops everything behind the current one
        // (rules/cache.ts `purgeBelow`), so a long-lived node sheds them instead of leaving them
        // to the store's LRU backstop.
        const { mkdtempSync } = await import("node:fs");
        const { tmpdir } = await import("node:os");
        const { join } = await import("node:path");
        const { makeStorage } = await import("../storage/node.js");
        const dataPath = mkdtempSync(join(tmpdir(), "pubsub-voting-voter-test-"));

        // Only the clock is faked: the window is wall-clock minutes, and this starts one.
        const firstMinuteMs = 1_800_000_000_000;
        vi.useFakeTimers({ toFake: ["Date"], now: firstMinuteMs });
        const voter = new PubsubVoter({ dataPath, helia: fakeHelia(), chains: advancingChains(() => 43200n * 40n) });
        await (await voter.createContestVote({ criteria: bizCriteria(), votes: VOTE, signer: fakeSigner() })).publish();
        const contest = await voter.createContest({ criteria: bizCriteria() });
        await vi.waitFor(async () => expect((await contest.getTally()).ranking[0]?.chainVerified).toBe(true));

        const reader = makeStorage({ dataPath }).openLru({ cacheName: "gate-results", maxItems: 50_000 });
        const firstEpochKey = (keys: string[]) => keys.find((k) => k.includes("head-minute/") && k.endsWith(`:${firstMinuteMs / 60_000}`));
        await vi.waitFor(async () => expect(firstEpochKey(await reader.keys())).toBeDefined());

        // The window rolls, and the next gate read purges what the old one left behind.
        vi.setSystemTime(firstMinuteMs + 2 * 60_000);
        await (await voter.createContestVote({ criteria: bizCriteria(), votes: VOTE, signer: fakeSigner() })).publish();
        await vi.waitFor(async () => expect(firstEpochKey(await reader.keys())).toBeUndefined());
        await voter.destroy();
        vi.useRealTimers();
    });

    it("emits an update event when a row's chainVerified flips after the background gate read lands", async () => {
        const { chains, release } = gatedChains();
        const voter = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        // Record the row's flag at every update emit: the flip must arrive AS AN EVENT, not
        // only via a forced getTally().
        const flags: Array<boolean | undefined> = [];
        contest.on("update", () => flags.push(contest.tally?.ranking[0]?.chainVerified));
        await contest.update();

        await (await voter.createContestVote({ criteria: bizCriteria(), votes: VOTE, signer: fakeSigner() })).publish();
        await vi.waitFor(() => expect(flags).toContain(false)); // the provisional render emitted

        release(); // the gate read lands in the background
        await vi.waitFor(() => expect(flags).toContain(true)); // the settlement re-emitted update
        expect(contest.tally?.ranking[0]?.chainVerified).toBe(true);
        await contest.stop();
    });

    it("emits an update event when a row's nameResolved flips after the background resolution lands", async () => {
        const { resolver, release } = gatedResolver(VALID_KEY);
        const voter = new PubsubVoter({ dataPath: false,
            helia: fakeHelia(),
            chains: stubChains(), // instant gate — isolates the name check as the pending stage
            nameResolvers: [resolver]
        });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        const flags: Array<boolean | undefined> = [];
        contest.on("update", () => flags.push(contest.tally?.ranking[0]?.nameResolved));
        await contest.update();

        // The preflight's resolve throws (gatedResolver call 1): a registry outage never blocks
        // the publish — the name check stays deferred to the background verifier.
        await (await voter.createContestVote({ criteria: bizCriteria(), votes: NAMED_VOTE, signer: fakeSigner() })).publish();
        await vi.waitFor(() => expect(flags).toContain(false)); // name still pending at render

        release(); // the resolution lands in the background
        await vi.waitFor(() => expect(flags).toContain(true));
        expect(contest.tally?.ranking[0]?.community.name).toBe("memes.bso");
        expect(contest.tally?.ranking[0]?.nameResolved).toBe(true);
        await contest.stop();
    });

    it("holds an own vote whose wallet fails the LIVE gate, then evicts it when the grace window closes", async () => {
        // The v1 gate scores at the head and refuses to blame a `0n` on anyone (rules/types.ts,
        // RuleResult.penalize), so it reads as
        // "not yet", not "no": a client that signs the instant it acquires the Pass races its
        // own transaction, and this verifier's head may simply be behind. The vote is therefore
        // kept and re-examined for a grace window — and only then dropped, so the local tally
        // still converges to the network's view of an ineligible wallet.
        vi.useFakeTimers();
        try {
            const voter = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains: stubChains({ balance: 0n }) });
            await (await voter.createContestVote({ criteria: bizCriteria(), votes: VOTE, signer: fakeSigner() })).publish();
            const contest = await voter.createContest({ criteria: bizCriteria() });
            expect((await contest.getTally()).ranking).toHaveLength(1); // still pending, not evicted
            await vi.advanceTimersByTimeAsync(GATE_GRACE_MS + GATE_RETRY_MS * 2);
            expect((await contest.getTally()).ranking).toEqual([]);
        } finally {
            vi.useRealTimers();
        }
    });

    it("publish() rejects InvalidCommunityNameError when the carried name resolves to a different key", async () => {
        const { helia, publish } = spyableHelia();
        const voter = new PubsubVoter({ dataPath: false,
            helia,
            chains: stubChains(),
            nameResolvers: [instantResolver(OTHER_KEY)] // the registry says the name is someone else's
        });
        const vote = await voter.createContestVote({ criteria: bizCriteria(), votes: NAMED_VOTE, signer: fakeSigner() });
        const states: PublishingState[] = [];
        const errors: unknown[] = [];
        vote.on("publishingstatechange", (s) => states.push(s));
        vote.on("error", (e) => errors.push(e));

        await expect(vote.publish()).rejects.toBeInstanceOf(InvalidCommunityNameError);
        expect(states).toEqual(["failed"]); // refused before signing — no signing/publishing walk
        const error = errors[0] as InvalidCommunityNameError;
        expect(error.communityName).toBe("memes.bso");
        expect(error.claimedPublicKey).toBe(VALID_KEY);
        expect(error.resolvedPublicKey).toBe(OTHER_KEY);
        expect(publish).not.toHaveBeenCalled(); // nothing hit the wire
        // ...and nothing was admitted locally either.
        const contest = await voter.createContest({ criteria: bizCriteria() });
        expect((await contest.getTally()).ranking).toEqual([]);
    });

    it("publish() rejects when the carried name has no record, or no resolver handles it", async () => {
        const noRecord = new PubsubVoter({ dataPath: false,
            helia: fakeHelia(),
            chains: stubChains(),
            nameResolvers: [instantResolver(undefined)]
        });
        await expect((await noRecord.createContestVote({
            criteria: bizCriteria(),
            votes: NAMED_VOTE,
            signer: fakeSigner()
        })).publish()).rejects.toThrow(/does not resolve/);

        const noResolver = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains: stubChains() });
        await expect((await noResolver.createContestVote({
            criteria: bizCriteria(),
            votes: NAMED_VOTE,
            signer: fakeSigner()
        })).publish()).rejects.toThrow(/no resolver handles/);
    });

    it("construction refuses a name resolver with no normalize() (issue #81), as pkc-js does", () => {
        const { normalize: _dropped, ...legacy } = instantResolver(VALID_KEY);
        expect(
            () =>
                new PubsubVoter({
                    dataPath: false,
                    helia: fakeHelia(),
                    chains: stubChains(),
                    // A pre-0.3.0 BsoResolver, or a custom resolver written against the old seam.
                    nameResolvers: [legacy as unknown as NameResolver]
                })
        ).toThrow(/name resolver "instant" has no normalize\(\)/);
    });

    // Issue #81: bso-resolver >= 0.3.0 throws from `resolve` for a non-normalized spelling, and the
    // preflight fails open on a throw — so unchecked, this vote was signed and published.
    it("publish() rejects InvalidCommunityNameError when the carried name is not in normalized form", async () => {
        const { helia, publish } = spyableHelia();
        const resolve = vi.fn(async () => {
            throw new Error("not in normalized form");
        });
        const voter = new PubsubVoter({ dataPath: false,
            helia,
            chains: stubChains(),
            nameResolvers: [{ ...instantResolver(VALID_KEY), resolve }]
        });
        const vote = await voter.createContestVote({
            criteria: bizCriteria(),
            votes: [{ community: { name: "Memes.bso", publicKey: VALID_KEY }, vote: 1 }],
            signer: fakeSigner()
        });
        const error = await vote.publish().catch((e: unknown) => e);
        expect(error).toBeInstanceOf(InvalidCommunityNameError);
        expect((error as InvalidCommunityNameError).communityName).toBe("Memes.bso");
        expect((error as Error).message).toContain('normalized: "memes.bso"');
        expect(resolve).not.toHaveBeenCalled();
        expect(publish).not.toHaveBeenCalled();
    });

    // Issue #73: the resolver API requires a `log`; the voter hands each resolver a child of its
    // own logger, which is the host's `logger.instance` when one is given (mirrors pkc-js).
    it("hands a resolver the child `pubsub-voting:name-resolver:<key>` of the host's logger instance", async () => {
        const hostLogger = createLogger();
        const seen: Logger[] = [];
        const resolver: NameResolver = {
            key: "bso-viem",
            provider: "test",
            canResolve: ({ name }) => name.endsWith(".bso"),
            normalize: ({ name }) => name.toLowerCase(),
            resolve: async ({ log }) => {
                seen.push(log);
                log("resolved for the test"); // lands in the host's buffer, not a private one
                return { publicKey: VALID_KEY };
            }
        };
        PkcLogger.enable("pubsub-voting:*");
        try {
            const voter = new PubsubVoter({
                dataPath: false,
                helia: fakeHelia(),
                chains: stubChains(),
                nameResolvers: [resolver],
                logger: { instance: hostLogger }
            });
            expect(voter.logger).toBe(hostLogger);
            await (await voter.createContestVote({ criteria: bizCriteria(), votes: NAMED_VOTE, signer: fakeSigner() })).publish();

            expect(seen.length).toBeGreaterThan(0);
            expect(new Set(seen.map((log) => log.namespace))).toEqual(new Set(["pubsub-voting:name-resolver:bso-viem"]));
            const { entries } = hostLogger.getLogs({ regex: { source: "resolved for the test" } });
            expect(entries[0]?.namespace).toBe("pubsub-voting:name-resolver:bso-viem");
            await voter.destroy();
        } finally {
            PkcLogger.disable();
        }
    });

    it("creates its own root logger when the host passes none, readable as voter.logger", async () => {
        const a = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains: stubChains() });
        const b = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains: stubChains(), logger: { buffer: { maxBytes: 1024 } } });
        expect(a.logger).not.toBe(b.logger); // one root per voter, never a shared global
        expect(a.logger.getLogs().entries).toEqual([]);
        await a.destroy();
        await b.destroy();
    });

    it("records a preflight-resolved name as settled: no pending nameResolved flash on the own row", async () => {
        const { chains, release } = gatedChains(); // the gate read is what stays pending
        const voter = new PubsubVoter({ dataPath: false,
            helia: fakeHelia(),
            chains,
            nameResolvers: [instantResolver(VALID_KEY)]
        });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        await (await voter.createContestVote({ criteria: bizCriteria(), votes: NAMED_VOTE, signer: fakeSigner() })).publish();

        // The preflight resolved the name before signing, so the very first rendered row is
        // already nameResolved — only the deferred gate read is still owed.
        const tally = await contest.getTally();
        expect(tally.ranking[0]?.nameResolved).toBe(true);
        expect(tally.ranking[0]?.chainVerified).toBe(false);
        release();
        await vi.waitFor(async () => expect((await contest.getTally()).ranking[0]?.chainVerified).toBe(true));
    });

    it("surfaces VoteEvictedError on the vote AND the contest when the gate evicts an own publish", async () => {
        vi.useFakeTimers();
        const voter = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains: stubChains({ balance: 0n }) });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        const contestErrors: unknown[] = [];
        contest.on("error", (e) => contestErrors.push(e));
        await contest.update();

        const vote = await voter.createContestVote({ criteria: bizCriteria(), votes: VOTE, signer: fakeSigner() });
        const voteErrors: unknown[] = [];
        vote.on("error", (e) => voteErrors.push(e));
        await vote.publish(); // resolves on the offline checks; the gate read lands in the background

        // Past the live gate's grace window (see the "not yet" test above), the eviction is final.
        await vi.advanceTimersByTimeAsync(GATE_GRACE_MS + GATE_RETRY_MS * 2);
        await vi.waitFor(() => expect(voteErrors.length).toBeGreaterThan(0));
        const error = voteErrors[0] as VoteEvictedError;
        expect(error).toBeInstanceOf(VoteEvictedError);
        // The rule's own wording reaches the publisher verbatim — not a generic "score is 0n".
        expect(error.verdict.reason).toContain("holds none of the gate token");
        // ...and structured, so a client lists what is missing instead of splitting a sentence.
        expect(error.verdict.failures?.map((f) => f.type)).toEqual(["erc5192-min-balance"]);
        expect(error.verdict.failures?.[0]?.error).toContain("holds none of the gate token");
        expect(error.bundle).toBe(vote.bundle); // names the exact publish that was evicted
        expect(vote.publishingState).toBe("failed"); // flipped post hoc
        // The same error reaches a long-lived contest view, and the tally recounted without it.
        await vi.waitFor(() => expect(contestErrors.some((e) => e instanceof VoteEvictedError)).toBe(true));
        expect((await contest.getTally()).ranking).toEqual([]);
        await contest.stop();
        vi.useRealTimers();
    });

    it("publishes through a resolver outage, then surfaces VoteEvictedError when the name turns out mismatched", async () => {
        let calls = 0;
        const resolver: NameResolver = {
            key: "flaky",
            provider: "test",
            canResolve: ({ name }) => name.endsWith(".bso"),
            normalize: ({ name }) => name.toLowerCase(),
            resolve: async () => {
                calls += 1;
                if (calls === 1) throw new Error("registry down"); // the preflight's call
                return { publicKey: OTHER_KEY }; // the background verifier's call: a mismatch
            }
        };
        const voter = new PubsubVoter({ dataPath: false,
            helia: fakeHelia(),
            chains: stubChains(),
            nameResolvers: [resolver]
        });
        const vote = await voter.createContestVote({ criteria: bizCriteria(), votes: NAMED_VOTE, signer: fakeSigner() });
        const voteErrors: unknown[] = [];
        vote.on("error", (e) => voteErrors.push(e));
        await vote.publish(); // the outage fails open — publishing is never blocked on the registry

        await vi.waitFor(() => expect(voteErrors.some((e) => e instanceof VoteEvictedError)).toBe(true));
        const error = voteErrors.find((e) => e instanceof VoteEvictedError) as VoteEvictedError;
        expect(error.verdict.reason).toContain(`resolves to ${OTHER_KEY}`);
        expect(vote.publishingState).toBe("failed");
    });

    it("serves only verified bundles in its checkpoint (a pending own vote is withheld)", async () => {
        const { chains, release } = gatedChains();
        const voter = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains });
        await (await voter.createContestVote({ criteria: bizCriteria(), votes: VOTE, signer: fakeSigner() })).publish();
        const contest = (await voter.createContest({ criteria: bizCriteria() })) as unknown as {
            rootRecord(): Promise<{ count: number }>;
        };

        expect((await contest.rootRecord()).count).toBe(0); // pending — never re-served
        release();
        await vi.waitFor(async () => expect((await contest.rootRecord()).count).toBe(1));
    });

    it("surfaces a background infra failure through the contest error event; the vote stays pending", async () => {
        const client = {
            getBlockNumber: async () => 43200n,
            getBlock: async () => ({ hash: `0x${"11".repeat(32)}` }),
            readContract: async () => {
                throw new Error("RPC down");
            }
        };
        const voter = new PubsubVoter({ dataPath: false,
            helia: fakeHelia(),
            chains: () => client as unknown as ChainClient
        });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        const errors: unknown[] = [];
        contest.on("error", (e) => errors.push(e));
        await contest.update();

        await (await voter.createContestVote({ criteria: bizCriteria(), votes: VOTE, signer: fakeSigner() })).publish();
        await vi.waitFor(() => expect(errors.length).toBeGreaterThan(0));
        // Infra is nobody's verdict: not evicted, still counted, flagged unverified.
        const tally = await contest.getTally();
        expect(tally.ranking).toHaveLength(1);
        expect(tally.ranking[0]!.chainVerified).toBe(false);
        await voter.stop(); // clears the background retry timer with the topic leave
    });

    it("update() emits an initial update and a fresh tally when a later vote is published", async () => {
        const voter = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains: stubChains() });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        let updates = 0;
        contest.on("update", () => {
            updates += 1;
        });
        await contest.update();
        expect(updates).toBe(1); // initial update fires with the current (empty) state
        expect(contest.tally).toEqual({ contestId: "biz", ranking: [] });

        await (await voter.createContestVote({ criteria: bizCriteria(), votes: VOTE, signer: fakeSigner() })).publish();
        await vi.waitFor(() => expect(contest.tally?.ranking).toHaveLength(1));
        expect(updates).toBeGreaterThanOrEqual(2); // the publish triggered a recompute + emit
        expect(contest.tally?.ranking[0]!.community.publicKey).toBe(VALID_KEY);
        await contest.stop();
    });

    it("drops a vote from the tally once it decays past its expiry window", async () => {
        // bizCriteria: voteExpiryBuckets 30, blocksPerBucket 43200. Publish at bucket 1; a vote
        // there expires once the current bucket exceeds 1 + 30 = 31.
        let block = 43200n; // bucket 1
        const voter = new PubsubVoter({ dataPath: false,
            helia: fakeHelia(),
            chains: advancingChains(() => block)
        });
        await (await voter.createContestVote({ criteria: bizCriteria(), votes: VOTE, signer: fakeSigner() })).publish();
        const contest = await voter.createContest({ criteria: bizCriteria() });

        // Still live at bucket 1: the vote counts.
        expect((await contest.getTally()).ranking).toHaveLength(1);

        // Advance well past the expiry window (bucket 32 > 31): the decayed vote is gone.
        block = 32n * 43200n;
        expect((await contest.getTally()).ranking).toEqual([]);
    });
});

describe("Contest lifecycle", () => {
    it("update() and stop() resolve, wiring the real forward-gate over the host node", async () => {
        const voter = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains: fakeChains() });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        await expect(contest.update()).resolves.toBeUndefined();
        await expect(contest.stop()).resolves.toBeUndefined();
    });
});

describe("cold-start re-pull on subscription-change (issue #15)", () => {
    it("pulls a peer whose subscription appears after join (the join-races-subscription-gossip gap)", async () => {
        const node = subscribableHelia();
        const voter = new PubsubVoter({ dataPath: false, helia: node.helia, chains: fakeChains() });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        await contest.update(); // zero subscribers at the join snapshot — nothing pulled yet
        expect(node.fetchedPeers).toEqual([]);

        node.dispatch("peer-late", contest.topic);
        await vi.waitFor(() => expect(node.fetchedPeers).toEqual(["peer-late"]));
        await voter.destroy();
    });

    it("asks each peer at most once (the pull's seen-set dedups re-announcements)", async () => {
        const node = subscribableHelia();
        const voter = new PubsubVoter({ dataPath: false, helia: node.helia, chains: fakeChains() });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        await contest.update();

        node.dispatch("peer-a", contest.topic);
        node.dispatch("peer-a", contest.topic);
        node.dispatch("peer-b", contest.topic);
        await vi.waitFor(() => expect(node.fetchedPeers.sort()).toEqual(["peer-a", "peer-b"]));
        await voter.destroy();
    });

    it("ignores other topics and unsubscribes", async () => {
        const node = subscribableHelia();
        const voter = new PubsubVoter({ dataPath: false, helia: node.helia, chains: fakeChains() });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        await contest.update();

        node.dispatch("peer-x", "some/other-topic");
        node.dispatch("peer-y", contest.topic, false); // an UNsubscribe is not a pull target
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(node.fetchedPeers).toEqual([]);
        await voter.destroy();
    });

    it("disarms the listener on stop() and re-arms on the next update()", async () => {
        const node = subscribableHelia();
        const voter = new PubsubVoter({ dataPath: false, helia: node.helia, chains: fakeChains() });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        await contest.update();
        expect(node.listenerCount()).toBe(1);

        await contest.stop();
        expect(node.listenerCount()).toBe(0);
        node.dispatch("peer-after-stop", contest.topic);
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(node.fetchedPeers).toEqual([]);

        await contest.update(); // a re-join arms a fresh window (no stacked listeners)
        expect(node.listenerCount()).toBe(1);
        await voter.destroy();
        expect(node.listenerCount()).toBe(0);
    });
});

describe("checkpoint snapshot persistence (dataPath)", () => {
    const tempDataPath = async (): Promise<string> => {
        const { mkdtempSync } = await import("node:fs");
        const { tmpdir } = await import("node:os");
        const { join } = await import("node:path");
        return mkdtempSync(join(tmpdir(), "pubsub-voting-voter-test-"));
    };
    const countingChains = (): { chains: ChainClientFactory; gateReads: () => number } => {
        let gateReads = 0;
        const client = {
            getBlockNumber: async () => 43200n,
            getBlock: async () => ({ hash: `0x${"11".repeat(32)}` }),
            readContract: async () => {
                gateReads += 1;
                return 1n;
            }
        };
        return { chains: () => client as unknown as ChainClient, gateReads: () => gateReads };
    };

    it("restores the persisted checkpoint at join: a seeder restart with no other peer online keeps the tally (issue #14)", async ({ onTestFinished }) => {
        vi.useFakeTimers({ toFake: ["Date"], now: 1_800_000_000_000 });
        onTestFinished(() => {
            vi.useRealTimers();
        });
        const dataPath = await tempDataPath();
        const signer = realSigner(); // the restore re-runs verifyOffline, so the signature must recover

        // Session 1: publish, let the background gate read settle, then destroy — the leave()
        // flush persists the snapshot (the debounced timer has not fired yet).
        const first = countingChains();
        const voterA = new PubsubVoter({ dataPath, helia: fakeHelia(), chains: first.chains });
        await (await voterA.createContestVote({ criteria: bizCriteria(), votes: VOTE, signer: signer })).publish();
        const contestA = await voterA.createContest({ criteria: bizCriteria() });
        await vi.waitFor(async () => expect((await contestA.getTally()).ranking[0]?.chainVerified).toBe(true));
        await voterA.destroy();

        // Session 2 (the incident's restart): a FRESH Helia node — empty blockstore, zero topic
        // subscribers, no providers — so only the persisted snapshot can populate the tally.
        const second = countingChains();
        const voterB = new PubsubVoter({ dataPath, helia: fakeHelia(), chains: second.chains });
        const contestB = await voterB.createContest({ criteria: bizCriteria() });
        await contestB.update();
        // The restored state is already in the initial tally (provisional, then re-verified in
        // the background from the persisted gate cache — zero chain reads).
        expect(contestB.tally?.ranking[0]?.community.publicKey).toBe(VALID_KEY);
        await vi.waitFor(() => expect(contestB.tally?.ranking[0]?.chainVerified).toBe(true));
        expect(second.gateReads()).toBe(0);
        await voterB.destroy();
    });

    it.each(["pending", "failed"] as const)("persists both votes on restart despite a %s checkpoint encode for a peer", async (state) => {
        const dataPath = await tempDataPath();
        const helia = fakeHelia();
        const voter = new PubsubVoter({ dataPath, helia, chains: stubChains() });
        const criteria = bizCriteria();
        const contest = await voter.createContest({ criteria });
        const rootRecord = () => (contest as unknown as { rootRecord(): Promise<RootRecord> }).rootRecord();
        vi.useFakeTimers();
        try {
            // Cache one winner, then settle a second in the same bucket.
            const publish = async (signer: VoteSigner) => {
                const { cid } = await (await voter.createContestVote({ criteria, votes: VOTE, signer })).publish();
                await vi.advanceTimersByTimeAsync(0);
                expect(contest.checksFor(cid)?.chainVerified).toBe(true);
            };
            await publish(realSigner());
            expect((await rootRecord()).count).toBe(1);
            await publish(realSigner(SECOND_TEST_PRIVATE_KEY));

            // A peer requests the new checkpoint. Its first put is still pending or has
            // failed when the snapshot timer fires. The old cache must stay invalid.
            let release!: () => void;
            const hold = new Promise<void>((resolve) => (release = resolve));
            const put = vi.spyOn(helia.blockstore, "put").mockImplementationOnce(async (cid) => {
                if (state === "failed") throw new Error("transient put failure");
                await hold;
                return cid;
            });
            const request = rootRecord();
            if (state === "failed") await expect(request).rejects.toThrow("transient put failure");
            else {
                await vi.advanceTimersByTimeAsync(0);
                expect(put).toHaveBeenCalled();
            }
            await vi.advanceTimersByTimeAsync(10_000);
            release();
            if (state === "pending") expect((await request).count).toBe(2);
        } finally {
            vi.useRealTimers();
            await voter.destroy();
        }

        // Start with an empty blockstore and no peers. Only the persisted snapshot remains.
        const reader = new PubsubVoter({ dataPath, helia: fakeHelia(), chains: stubChains() });
        try {
            const restored = await reader.createContest({ criteria });
            await restored.update();
            expect(restored.tally?.ranking[0]?.weight).toBe(2n);
        } finally {
            await reader.destroy();
        }
    });

    it("discards a corrupt snapshot blob and joins empty (the pre-persistence behavior)", async () => {
        const dataPath = await tempDataPath();
        const { makeStorage } = await import("../storage/node.js");
        const topic = await topicFor(bizCriteria());
        const writer = makeStorage({ dataPath });
        await writer.openSnapshots().set(topic, new Uint8Array([1, 2, 3]));
        await writer.destroy();

        const voter = new PubsubVoter({ dataPath, helia: fakeHelia(), chains: fakeChains() });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        await contest.update();
        expect(contest.tally?.ranking).toEqual([]);
        // The bad blob was removed, not left to fail every future join (WAL admits the reader).
        const reader = makeStorage({ dataPath });
        await vi.waitFor(async () => expect(await reader.openSnapshots().get(topic)).toBeUndefined());
        await reader.destroy();
        await voter.destroy();
    });

    it("skips the snapshot write while deferred checks are pending (never clobbers a good snapshot with a lossy one)", async () => {
        const dataPath = await tempDataPath();
        const topic = await topicFor(bizCriteria());
        const { chains, release } = gatedChains(); // the gate read never lands until release()
        const voter = new PubsubVoter({ dataPath, helia: fakeHelia(), chains });
        await (await voter.createContestVote({ criteria: bizCriteria(), votes: VOTE, signer: realSigner() })).publish();

        // Leave with the gate read still pending: the flush must SKIP — the encoder would
        // serve none of the pending bundles, persisting an empty checkpoint.
        await voter.stop();
        const { makeStorage } = await import("../storage/node.js");
        const reader = makeStorage({ dataPath });
        expect(await reader.openSnapshots().get(topic)).toBeUndefined();
        await reader.destroy();
        release();
        await voter.destroy();
    });

    it.each(["success", "transient failure", "later timer skips", "later vote settles"] as const)(
        "drains the pending snapshot before closing the store (%s)",
        async (scenario) => {
            const dataPath = await tempDataPath();
            const criteria = bizCriteria();
            const helia = fakeHelia();
            const client = stubChains()({ chainId: criteria.bucketChainId })!;
            const voter = new PubsubVoter({ dataPath, helia, chains: () => client });
            let resumeWrite!: () => void;
            const writing = new Promise<void>((resolve) => (resumeWrite = resolve));
            let resumeGate!: () => void;
            const checking = new Promise<void>((resolve) => (resumeGate = resolve));
            vi.useFakeTimers();
            try {
                const contest = await voter.createContest({ criteria });
                const publish = async (signer: VoteSigner) => {
                    const ballot = await voter.createContestVote({ criteria, votes: VOTE, signer });
                    const { cid } = await ballot.publish();
                    await vi.advanceTimersByTimeAsync(0);
                    return cid;
                };
                expect(contest.checksFor(await publish(realSigner()))?.chainVerified).toBe(true);
                // The debounce timer has fired but its checkpoint encode has not landed.
                const save = helia.blockstore.put.bind(helia.blockstore);
                const put = vi.spyOn(helia.blockstore, "put").mockImplementationOnce(async (...args) => {
                    await writing;
                    if (scenario === "transient failure") throw new Error("transient checkpoint write failure");
                    return save(...args);
                });
                await vi.advanceTimersByTimeAsync(10_000);
                expect(put).toHaveBeenCalledOnce();

                let second: CID | undefined;
                if (scenario === "later timer skips" || scenario === "later vote settles") {
                    vi.spyOn(client, "readContract").mockImplementation(async () => {
                        await checking;
                        return 1n;
                    });
                    second = await publish(realSigner(SECOND_TEST_PRIVATE_KEY));
                    await vi.advanceTimersByTimeAsync(10_000);
                    expect(contest.checksFor(second)?.chainVerified).toBe(false);
                }

                const closed = vi.fn();
                const closing = voter.destroy().then(closed);
                await vi.advanceTimersByTimeAsync(0);
                expect(closed).not.toHaveBeenCalled();
                if (second && scenario === "later vote settles") {
                    resumeGate();
                    await vi.advanceTimersByTimeAsync(0);
                    expect(contest.checksFor(second)?.chainVerified).toBe(true);
                }
                resumeWrite();
                await closing;
            } finally {
                resumeWrite();
                resumeGate();
                vi.useRealTimers();
                await voter.destroy();
            }

            // Reopen with an empty blockstore and no peers. Only the persisted snapshot remains.
            const reader = new PubsubVoter({ dataPath, helia: fakeHelia(), chains: stubChains() });
            try {
                const restored = await reader.createContest({ criteria });
                await restored.update();
                expect(restored.tally?.ranking[0]?.weight).toBe(scenario === "later vote settles" ? 2n : 1n);
            } finally {
                await reader.destroy();
            }
        }
    );

    /**
     * A chain client whose head read fails on demand — the production shape of issue #45's
     * incident: a seeder boots, restores ~64 topics at once, and one rate-limit window makes the
     * head read behind the restore's admissibility check throw. `readContract` (the gate read)
     * keeps working, so only the restore path is disturbed.
     */
    const flakyHeadChains = (): { chains: ChainClientFactory; fail: (on: boolean) => void } => {
        let failing = true;
        const client = {
            getBlockNumber: async () => {
                if (failing) throw new Error("429 Too Many Requests");
                return 43200n;
            },
            getBlock: async () => ({ hash: `0x${"11".repeat(32)}` }),
            readContract: async () => 1n
        };
        return { chains: () => client as unknown as ChainClient, fail: (on) => (failing = on) };
    };

    /** Session 1 of a restart test: publish one verified vote and persist it on `leave()`. */
    const persistOneVote = async (dataPath: string, signer = realSigner()): Promise<void> => {
        const voter = new PubsubVoter({ dataPath, helia: fakeHelia(), chains: countingChains().chains });
        await (await voter.createContestVote({ criteria: bizCriteria(), votes: VOTE, signer })).publish();
        const contest = await voter.createContest({ criteria: bizCriteria() });
        await vi.waitFor(async () => expect((await contest.getTally()).ranking[0]?.chainVerified).toBe(true));
        await voter.destroy();
    };

    it("keeps the snapshot when a transient RPC failure interrupts the restore (issue #45)", async () => {
        const dataPath = await tempDataPath();
        const topic = await topicFor(bizCriteria());
        await persistOneVote(dataPath);

        // Session 2 restores into an RPC outage: the head read the admissibility check makes
        // throws for every bundle. The blob is NOT corrupt — nothing about it failed — so
        // deleting it (as one try/catch around the whole restore used to) permanently discards
        // votes the node verified itself and no peer may be online to re-serve.
        const flaky = flakyHeadChains();
        const voterB = new PubsubVoter({ dataPath, helia: fakeHelia(), chains: flaky.chains });
        const contestB = await voterB.createContest({ criteria: bizCriteria() });
        const errors: unknown[] = [];
        contestB.on("error", (e) => errors.push(e));
        await contestB.update();
        expect(contestB.tally?.ranking).toEqual([]); // nothing admitted this session...
        // ...and the incompleteness is reported, not silent (the whole loss was invisible).
        expect(errors.filter((e) => e instanceof SnapshotError && e.failure === "restore-incomplete")).toHaveLength(1);
        await voterB.destroy();

        // The blob survived — session 3, with a healthy RPC, restores the vote it holds.
        const reader = (await import("../storage/node.js")).makeStorage({ dataPath });
        expect(await reader.openSnapshots().get(topic)).toBeDefined();
        await reader.destroy();

        const voterC = new PubsubVoter({ dataPath, helia: fakeHelia(), chains: countingChains().chains });
        const contestC = await voterC.createContest({ criteria: bizCriteria() });
        await contestC.update();
        expect(contestC.tally?.ranking[0]?.community.publicKey).toBe(VALID_KEY);
        await voterC.destroy();
    });

    it("suppresses the snapshot write while a restore is incomplete (a partial view must not overwrite the blob)", async () => {
        const dataPath = await tempDataPath();
        const topic = await topicFor(bizCriteria());
        await persistOneVote(dataPath); // wallet #1's vote, on the blob

        // Session 2's restore is interrupted, then the RPC recovers and a SECOND wallet votes
        // here. That publish changes the winner set and arms the snapshot write — which must
        // skip, because our view is knowably missing the votes the backlog still holds. Writing
        // it would replace a blob holding wallet #1's vote with one that never mentions it.
        const flaky = flakyHeadChains();
        const voterB = new PubsubVoter({ dataPath, helia: fakeHelia(), chains: flaky.chains });
        const contestB = await voterB.createContest({ criteria: bizCriteria() });
        await contestB.update();
        flaky.fail(false);
        const second = realSigner(SECOND_TEST_PRIVATE_KEY);
        await (await voterB.createContestVote({ criteria: bizCriteria(), votes: OTHER_VOTE, signer: second })).publish();
        await vi.waitFor(async () => expect((await contestB.getTally()).ranking[0]?.chainVerified).toBe(true));
        await voterB.destroy(); // the leave() flush must skip too

        // Session 3 still finds wallet #1's vote: the blob was never overwritten.
        const voterC = new PubsubVoter({ dataPath, helia: fakeHelia(), chains: countingChains().chains });
        const contestC = await voterC.createContest({ criteria: bizCriteria() });
        await contestC.update();
        expect(contestC.tally?.ranking.map((row) => row.community.publicKey)).toEqual([VALID_KEY]);
        await voterC.destroy();
        expect(topic).toBe(await topicFor(bizCriteria()));
    });

    it("retries the interrupted restore and admits its bundles once the RPC recovers", async () => {
        const dataPath = await tempDataPath();
        await persistOneVote(dataPath);

        const flaky = flakyHeadChains();
        vi.useFakeTimers();
        try {
            const voterB = new PubsubVoter({ dataPath, helia: fakeHelia(), chains: flaky.chains });
            const contestB = await voterB.createContest({ criteria: bizCriteria() });
            await contestB.update();
            expect(contestB.tally?.ranking).toEqual([]);

            // The RPC comes back. Nothing else happens on this topic — no peer, no publish — so
            // only the restore's own retry can recover the vote (RESTORE_RETRY_MS, the first
            // backoff step). Before it existed, the session simply ran on without those ballots.
            flaky.fail(false);
            await vi.advanceTimersByTimeAsync(30_000);
            expect((await contestB.getTally()).ranking[0]?.community.publicKey).toBe(VALID_KEY);
            await voterB.destroy();
        } finally {
            vi.useRealTimers();
        }
    });

    it.each(["stopped", "rejoined"])("a late restore retry write cannot change a %s contest (#70)", async (phase) => {
        const dataPath = await tempDataPath();
        await persistOneVote(dataPath);
        const { chains, fail } = flakyHeadChains();
        const helia = fakeHelia();
        const store = helia.blockstore as { put(cid: CID, bytes: Uint8Array): Promise<CID> };
        let release!: () => void;
        const held = new Promise<void>((resolve) => (release = resolve));
        const put = vi.spyOn(store, "put").mockImplementationOnce(async (cid) => {
            await held;
            return cid;
        });
        const voter = new PubsubVoter({ dataPath, helia, chains });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        vi.useFakeTimers();
        try {
            await contest.update(); // initial head read fails, leaving a backlog
            fail(false);
            await vi.advanceTimersByTimeAsync(30_000);
            expect(put).toHaveBeenCalledOnce();
            const cid = put.mock.calls[0]![0];
            await contest.stop();
            if (phase === "rejoined") {
                await contest.update(); // the new join admits the same CID
                await vi.advanceTimersByTimeAsync(0);
                expect(contest.checksFor(cid)?.chainVerified).toBe(true);
            }
            release();
            await vi.advanceTimersByTimeAsync(0);
            expect(contest.checksFor(cid)?.chainVerified).toBe(phase === "rejoined" ? true : undefined);
            expect((await contest.getTally()).ranking).toHaveLength(phase === "rejoined" ? 1 : 0);
        } finally {
            release();
            vi.useRealTimers();
            await voter.destroy();
        }
    });

    it("a new join can recover while the preceding restore retry is still waiting for a head (#70)", async () => {
        const dataPath = await tempDataPath();
        await persistOneVote(dataPath);
        const { chains, fail } = flakyHeadChains();
        const voter = new PubsubVoter({ dataPath, helia: fakeHelia(), chains });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        let release!: () => void;
        const held = new Promise<bigint>((resolve) => (release = () => resolve(1n)));
        vi.useFakeTimers();
        try {
            await contest.update(); // first read fails and schedules a retry
            fail(false);
            const head = vi.spyOn(chains({ chainId: contest.criteria.bucketChainId })!, "getBlockNumber").mockReturnValueOnce(held);
            await vi.advanceTimersByTimeAsync(30_000);
            expect(head).toHaveBeenCalledOnce();
            await contest.stop();
            const joined = vi.fn();
            const failed = vi.fn();
            void contest.update().then(joined, failed);
            await vi.advanceTimersByTimeAsync(0);
            expect(failed).not.toHaveBeenCalled();
            expect(joined).toHaveBeenCalledOnce();
            expect(contest.tally?.ranking[0]?.weight).toBe(1n);
            release();
            await vi.advanceTimersByTimeAsync(0);
            expect(contest.tally?.ranking[0]?.weight).toBe(1n);
        } finally {
            release();
            vi.useRealTimers();
            await voter.destroy();
        }
    });

    it("drops the check state of bundles the join-time prune removes (no orphan left to block writes)", async () => {
        // A snapshot older than the expiry window: `verifyOffline` is deliberately expiry-blind
        // (verify/bundle.ts), so the restore admits its bundles and the join-time prune drops them
        // again moments later. Their per-bundle check state must go with them — an orphan reads as
        // "an admitted bundle whose deferred checks are pending", which suppresses every snapshot
        // write for this contest, and as "already admitted" to the chase, for a bundle that is no
        // longer in the winner-set. This join runs off `publish()`, with no update listener
        // registered, so nothing kicks the tally refresh whose own prune would otherwise clean up
        // first: the join-time prune is the only one that runs.
        const dataPath = await tempDataPath();
        const signer = realSigner();
        const voterA = new PubsubVoter({ dataPath, helia: fakeHelia(), chains: countingChains().chains });
        const ballotA = await voterA.createContestVote({ criteria: bizCriteria(), votes: VOTE, signer });
        const { cid: decayed } = await ballotA.publish(); // sampled at bucket 1 (head 43200)
        const contestA = await voterA.createContest({ criteria: bizCriteria() });
        await vi.waitFor(async () => expect((await contestA.getTally()).ranking[0]?.chainVerified).toBe(true));
        await voterA.destroy();

        // Session 2 comes up 40 buckets later — past `voteExpiryBuckets: 30`. The gate reads never
        // settle here, so nothing can quietly clean the orphan up after the fact.
        const { chains, release } = gatedChains(43200n * 40n);
        const voterB = new PubsubVoter({ dataPath, helia: fakeHelia(), chains });
        const contestB = await voterB.createContest({ criteria: bizCriteria() });
        const second = realSigner(SECOND_TEST_PRIVATE_KEY);
        await (await voterB.createContestVote({ criteria: bizCriteria(), votes: OTHER_VOTE, signer: second })).publish();
        expect(contestB.checksFor(decayed)).toBeUndefined();
        await voterB.destroy();
        release();
    });

    it("runs the flush safely on the in-memory backend (`dataPath: false` — nothing to persist, nothing thrown)", async () => {
        const voter = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains: stubChains() });
        await (await voter.createContestVote({ criteria: bizCriteria(), votes: VOTE, signer: fakeSigner() })).publish();
        await expect(voter.stop()).resolves.toBeUndefined(); // leave() flush against the memory store
        await expect(voter.destroy()).resolves.toBeUndefined();
    });
});

/**
 * The chase's skip predicate is ADMISSION, not block presence (issue #44). The two disagree
 * exactly on the node that needs the chase most: one whose persistent blockstore outlived the
 * state keyed on it. Keyed on the blockstore, such a node decoded every peer's checkpoint
 * successfully (all blocks resolve locally!), skipped every bundle in it, admitted nothing, and
 * stayed silently wedged — for 13 days on the production seeder, while four peers served the
 * ballots it was missing.
 */
describe("chase convergence with a warm blockstore (issue #44)", () => {
    it("admits a served checkpoint's bundles whose blocks we already hold but never admitted", async () => {
        // One real, signature-verifiable bundle, encoded into a real checkpoint.
        const publisher = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains: stubChains() });
        const ballot = await publisher.createContestVote({ criteria: bizCriteria(), votes: VOTE, signer: realSigner() });
        const { bundle } = await ballot.publish();
        await publisher.destroy();
        const { root, chunks, blocks } = await encodeCheckpoint([bundle]);

        // The wedged node: every block of that checkpoint is in its blockstore — the chunk blocks
        // AND the bundle's own block, which is what the production seeder really had on disk (it
        // received the vote live, verified it and stored it) — while nothing is admitted, because
        // the state keyed on those blocks was lost with its snapshot on an earlier restart.
        const held = new Map(blocks.map((block) => [block.cid.toString(), block.bytes]));
        const bundleBytes = encodeBundle(bundle);
        held.set((await bundleCidForBytes(bundleBytes)).toString(), bundleBytes);
        const blockstore = {
            get: async (cid: CID) => {
                const bytes = held.get(cid.toString());
                if (bytes === undefined) throw new Error("no block");
                return bytes;
            },
            put: async (cid: CID, bytes: Uint8Array) => {
                held.set(cid.toString(), bytes);
                return cid;
            },
            has: async (cid: CID) => held.has(cid.toString())
        };

        // One peer serving exactly the root the wedged node's blocks belong to.
        let topic = "";
        const record: FetchRootRecord = {
            version: ROOT_RECORD_VERSION,
            root,
            chunks,
            count: 1,
            sizeBytes: blocks.reduce((total, block) => total + block.bytes.length, 0)
        };
        const subscriber = { toString: () => "peerA" };
        const pubsub: PubsubService = {
            publish: async () => ({}) as never,
            subscribe: () => {},
            unsubscribe: () => {},
            getSubscribers: () => [subscriber] as unknown as ReturnType<PubsubService["getSubscribers"]>,
            addEventListener: () => {},
            removeEventListener: () => {},
            topicValidators: new Map()
        };
        const helia = {
            libp2p: { services: { pubsub, fetch: rootFetchService({ records: () => ({ [topic]: record }) }) } },
            blockstore
        } as unknown as HeliaInstance;

        const voter = new PubsubVoter({ dataPath: false, helia, chains: stubChains() });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        topic = contest.topic;
        await contest.update();
        // The cold-start pull hears the divergent root and chases it; the bundle must be verified
        // and ADMITTED, not skipped because its block happens to be on disk.
        await vi.waitFor(async () => expect((await contest.getTally()).ranking[0]?.community.publicKey).toBe(VALID_KEY));
        await voter.destroy();
    });
});

describe("republish cadence helper (client-owned republishing)", () => {
    it("recommends half the expiry window, rounded up", () => {
        expect(republishIntervalBuckets(bizCriteria())).toBe(15); // voteExpiryBuckets: 30
        expect(republishIntervalBuckets({ ...bizCriteria(), voteExpiryBuckets: 7 })).toBe(4);
        expect(republishIntervalBuckets({ ...bizCriteria(), voteExpiryBuckets: 1 })).toBe(1);
    });
});

describe("PubsubVoter lifecycle", () => {
    it("destroy() is a safe teardown, even before any join", async () => {
        const voter = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains: fakeChains() });
        await expect(voter.destroy()).resolves.toBeUndefined();
    });

    it("stop() leaves topics and stays reusable", async () => {
        const voter = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains: fakeChains() });
        await voter.createContest({ criteria: bizCriteria() });
        await expect(voter.stop()).resolves.toBeUndefined();
    });

    it("stop() lets a pre-existing contest update() again (client stays reusable)", async () => {
        const voter = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains: fakeChains() });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        let updates = 0;
        contest.on("update", () => {
            updates += 1;
        });
        await contest.update();
        expect(updates).toBe(1);

        await voter.stop();
        // Reusable: the same contest object re-joins and re-emits its initial tally after stop().
        await expect(contest.update()).resolves.toBeUndefined();
        expect(updates).toBe(2);
        expect(contest.tally).toEqual({ contestId: "biz", ranking: [] });
        await voter.stop();
    });

    it("destroy() is terminal: create paths reject afterward", async () => {
        const voter = new PubsubVoter({ dataPath: false,
            helia: fakeHelia(),
            chains: fakeChains()
        });
        await voter.destroy();
        await expect(voter.createContest({ criteria: bizCriteria() })).rejects.toThrow(VoterDestroyedError);
        await expect(voter.createContestVote({
            criteria: bizCriteria(),
            votes: VOTE,
            signer: fakeSigner()
        })).rejects.toThrow(VoterDestroyedError);
    });

    it("destroy() stops pre-existing contests and forbids re-update / re-publish", async () => {
        const voter = new PubsubVoter({ dataPath: false,
            helia: fakeHelia(),
            chains: fakeChains()
        });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        const vote = await voter.createContestVote({ criteria: bizCriteria(), votes: VOTE, signer: fakeSigner() });
        await contest.update(); // live before teardown
        await voter.destroy();

        // A contest obtained before destroy can no longer update.
        await expect(contest.update()).rejects.toThrow(VoterDestroyedError);

        // A ballot obtained before destroy can no longer publish: it emits `error` and ends failed.
        let errored: unknown;
        vote.on("error", (error) => {
            errored = error;
        });
        await expect(vote.publish()).rejects.toThrow(VoterDestroyedError);
        expect(errored).toBeInstanceOf(VoterDestroyedError);
        expect(vote.publishingState).toBe("failed");
    });
});

describe("checkpoint root record (on-demand encode + cache)", () => {
    const BUCKET = 43200; // bizCriteria blocksPerBucket
    const bucketBlock = (n: number): bigint => BigInt(n * BUCKET);

    it("encodes the root record on demand, caches it until the state changes, and stores its blocks", async () => {
        let block = bucketBlock(1);
        const puts = new Set<string>();
        const { helia } = spyableHelia();
        const bs = (helia as unknown as { blockstore: { put(cid: CID, bytes: Uint8Array): Promise<CID> } }).blockstore;
        const origPut = bs.put.bind(bs);
        bs.put = async (cid, bytes) => {
            puts.add(cid.toString());
            return origPut(cid, bytes);
        };
        const voter = new PubsubVoter({ dataPath: false,
            helia,
            chains: advancingChains(() => block)
        });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        // `rootRecord`/`latestCheckpointRoot` are internal hooks on the view (see voter.ts), not part
        // of the public Contest interface; reach them structurally in the test.
        const ck = contest as unknown as {
            rootRecord(): Promise<RootRecord>;
            latestCheckpointRoot(): CID | undefined;
        };
        expect(ck.latestCheckpointRoot()).toBeUndefined(); // nothing encoded yet

        await (await voter.createContestVote({
            criteria: bizCriteria(),
            votes: VOTE,
            signer: fakeSigner()
        })).publish(); // state at bucket 1
        // The checkpoint serves only settled bundles; the own vote's deferred checks land in the
        // background, so wait for the settlement before asserting the encoded count.
        await vi.waitFor(async () => expect((await ck.rootRecord()).count).toBe(1));
        const record = await ck.rootRecord();
        expect(record.count).toBe(1);
        expect(puts.has(record.root.toString())).toBe(true); // blocks written for directed bitswap
        expect(ck.latestCheckpointRoot()?.equals(record.root)).toBe(true);

        // Cached: an unchanged winner-set returns the same record without a re-encode.
        expect(await ck.rootRecord()).toBe(record);

        // A state change (re-publishing at a later bucket supersedes under LWW) invalidates the
        // cache. Until the new bundle's deferred checks settle, the checkpoint keeps serving the
        // superseded VERIFIED bundle (the provisional-winner fallback), so wait for settlement.
        block = bucketBlock(20);
        await (await voter.createContestVote({ criteria: bizCriteria(), votes: VOTE, signer: fakeSigner() })).publish();
        await vi.waitFor(async () => expect((await ck.rootRecord()).root.equals(record.root)).toBe(false));
        await voter.stop();
    });
});

/**
 * Root-record heartbeat (see DESIGN.md "Checkpoints", "Two transports for the same record").
 * `Math.random` is pinned to 0.5 so the ±25% jitter resolves to exactly the 10-minute base
 * interval, making timer advances deterministic.
 */
describe("root-record heartbeat", () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    const INTERVAL_MS = 600_000; // jitter factor 0.75 + 0.5 * 0.5 = 1.0 under the pinned random
    const bucketBlock = (n: number): bigint => BigInt(n * 43200);

    /** Count published messages that decode to the root kind. */
    function rootPublishes(publish: ReturnType<typeof vi.fn>): number {
        return publish.mock.calls.filter((call) => {
            try {
                return decodeVoteMessage((call as [string, Uint8Array])[1]).kind === "root";
            } catch {
                return false;
            }
        }).length;
    }

    /** A read-only voter with its topic validator + publish spy exposed. */
    async function heartbeatHarness() {
        vi.useFakeTimers();
        vi.spyOn(Math, "random").mockReturnValue(0.5);
        const { helia, publish } = spyableHelia();
        const pubsub = (helia as unknown as { libp2p: { services: { pubsub: PubsubService } } }).libp2p.services.pubsub;
        const voter = new PubsubVoter({ dataPath: false, helia, chains: advancingChains(() => bucketBlock(1)) });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        await contest.update(); // joins the topic: installs the gate and arms the heartbeat
        const validator = pubsub.topicValidators!.get(contest.topic)!;
        const deliver = async (record: RootRecord, from = "peer2") => {
            const peer = { toString: () => from } as unknown as Parameters<typeof validator>[0];
            const verdict = await validator(peer, { topic: contest.topic, data: encodeRootMessage(record) });
            await vi.advanceTimersByTimeAsync(1); // flush the fire-and-forget hint handler
            return verdict;
        };
        const ownRecord = () => (contest as unknown as { rootRecord(): Promise<RootRecord> }).rootRecord();
        return { voter, contest, publish, deliver, ownRecord };
    }

    it("heartbeats its root record once per interval when nothing was heard", async () => {
        const h = await heartbeatHarness();
        expect(rootPublishes(h.publish)).toBe(0);
        await vi.advanceTimersByTimeAsync(INTERVAL_MS);
        expect(rootPublishes(h.publish)).toBe(1);
        await vi.advanceTimersByTimeAsync(INTERVAL_MS);
        expect(rootPublishes(h.publish)).toBe(2);
        await h.voter.stop();
        // stop() disarms the timer: no further heartbeats.
        await vi.advanceTimersByTimeAsync(INTERVAL_MS * 3);
        expect(rootPublishes(h.publish)).toBe(2);
    });

    it("destroy() disarms the heartbeat (all contests stopped)", async () => {
        const h = await heartbeatHarness();
        await vi.advanceTimersByTimeAsync(INTERVAL_MS);
        expect(rootPublishes(h.publish)).toBe(1);
        await h.voter.destroy();
        // Terminal teardown clears the timer just like stop(): no further heartbeats.
        await vi.advanceTimersByTimeAsync(INTERVAL_MS * 3);
        expect(rootPublishes(h.publish)).toBe(1);
    });

    it("suppresses its heartbeat when a matching root was heard this interval", async () => {
        const h = await heartbeatHarness();
        expect(await h.deliver(await h.ownRecord())).toBe("accept"); // a converged peer spoke first
        await vi.advanceTimersByTimeAsync(INTERVAL_MS);
        expect(rootPublishes(h.publish)).toBe(0); // suppressed — the topic already carried this root
        // The next interval heard nothing, so the heartbeat resumes.
        await vi.advanceTimersByTimeAsync(INTERVAL_MS);
        expect(rootPublishes(h.publish)).toBe(1);
        await h.voter.stop();
    });

    it("answers a divergent root once per interval (no chorus) and stays quiet that interval", async () => {
        const h = await heartbeatHarness();
        const foreign: RootRecord = {
            version: ROOT_RECORD_VERSION,
            root: CID.parse("bafyreifn55wc5oqdjhb2pmaevd45kgt3uiifwyiqv5iepru5rnmmvkx6v4"),
            count: 1,
            sizeBytes: 100
        };
        expect(await h.deliver(foreign)).toBe("accept"); // forwarded (an unverifiable hint)
        expect(rootPublishes(h.publish)).toBe(1); // answered with our own record...
        await h.deliver(foreign, "peer3");
        expect(rootPublishes(h.publish)).toBe(1); // ...but only once per interval, however many arrive
        // The response already spoke for this interval: the timer stays quiet...
        await vi.advanceTimersByTimeAsync(INTERVAL_MS);
        expect(rootPublishes(h.publish)).toBe(1);
        // ...and the following (silent) interval heartbeats normally.
        await vi.advanceTimersByTimeAsync(INTERVAL_MS);
        expect(rootPublishes(h.publish)).toBe(2);
        await h.voter.stop();
    });
});

/**
 * The root-record fetch protocol: the responder registered on the host's fetch service and
 * the cold-join requester (see DESIGN.md "Checkpoints", "Cold-join pull").
 */
describe("root-record fetch protocol", () => {
    /**
     * A helia whose fetch service records registrations and routes each request to the answering
     * service of the peer it names, so one joiner can face a heterogeneous topic: peers on
     * different roots, a peer answering garbage, or a pre-bulk generation — each modelled by its
     * own {@link rootFetchService}. Every request is logged here (not via the fixture's `onFetch`)
     * so the log stays a single ordered view across all peers. The map's keys double as the
     * topic's gossipsub subscribers.
     */
    function fetchSpyHelia(peerServices: Map<string, FetchServiceLike>) {
        // `@libp2p/fetch` invokes the lookup with the key as raw bytes, not a string.
        const lookups = new Map<string, (key: Uint8Array) => Promise<Uint8Array | undefined>>();
        const fetchCalls: Array<{ peer: string; key: string }> = [];
        const counts = { register: 0, unregister: 0 };
        const fetchService: FetchServiceLike = {
            fetch: async (peer, key) => {
                fetchCalls.push({ peer: peer.toString(), key: typeof key === "string" ? key : new TextDecoder().decode(key) });
                return await peerServices.get(peer.toString())?.fetch(peer, key);
            },
            registerLookupFunction: (prefix, lookup) => {
                counts.register += 1;
                lookups.set(prefix, lookup);
            },
            unregisterLookupFunction: (prefix) => {
                counts.unregister += 1;
                lookups.delete(prefix);
            }
        };
        const subscribers = [...peerServices.keys()].map((id) => ({ toString: () => id }));
        const chased: string[] = []; // root CIDs the chase pulled blocks for
        const puts: string[] = []; // CIDs stored (the bulk answer's verified inline chunk blocks land here)
        const pubsub: PubsubService = {
            publish: async () => ({}),
            subscribe: () => {},
            unsubscribe: () => {},
            getSubscribers: () => subscribers as unknown as ReturnType<PubsubService["getSubscribers"]>,
            addEventListener: () => {},
            removeEventListener: () => {},
            topicValidators: new Map()
        };
        const blockstore = {
            get: async (cid: CID) => {
                chased.push(cid.toString());
                throw new Error("no block"); // the chase yields nothing; only the attempt matters here
            },
            put: async (cid: CID) => {
                puts.push(cid.toString());
                return cid;
            },
            has: async () => false
        };
        const helia = { libp2p: { services: { pubsub, fetch: fetchService } }, blockstore } as unknown as HeliaInstance;
        return { helia, lookups, fetchCalls, chased, puts, counts };
    }

    it("registers a responder that answers <topic>/root with the on-demand record, and unregisters on stop", async () => {
        const h = fetchSpyHelia(new Map());
        const voter = new PubsubVoter({ dataPath: false, helia: h.helia, chains: fakeChains() });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        await contest.update(); // the join registers the responder (lazy lifecycle)
        const lookup = h.lookups.get(TOPIC_PREFIX);
        expect(lookup).toBeDefined();

        // The key arrives as utf8 bytes, exactly as `@libp2p/fetch` hands it to the responder.
        const asKey = (s: string): Uint8Array => new TextEncoder().encode(s);
        const answer = await lookup!(asKey(rootFetchKey(contest.topic)));
        expect(answer).toBeDefined();
        const record = decodeRootRecord(answer!);
        expect(record.version).toBe(ROOT_RECORD_VERSION);
        expect(record.count).toBe(0); // an empty winner-set still answers (the empty checkpoint)

        // Foreign key shapes and unknown topics answer nothing.
        expect(await lookup!(asKey(contest.topic))).toBeUndefined(); // no /root suffix
        expect(await lookup!(asKey(rootFetchKey(`${TOPIC_PREFIX}nope`)))).toBeUndefined();

        await voter.stop();
        expect(h.lookups.has(TOPIC_PREFIX)).toBe(false);
    });

    it("answers nothing for a contest that was created but never joined (serves exactly the topics it participates in)", async () => {
        const h = fetchSpyHelia(new Map());
        const voter = new PubsubVoter({ dataPath: false, helia: h.helia, chains: fakeChains() });
        const joined = await voter.createContest({ criteria: bizCriteria() });
        await joined.update(); // registers the responder

        // A second contest gets its engine built, but update() never runs — so this node never
        // joins that topic and holds no view of that contest.
        const bystander = { ...bizCriteria(), contestId: "pol" };
        await voter.createContest({ criteria: bystander });

        const asKey = (s: string): Uint8Array => new TextEncoder().encode(s);
        const lookup = h.lookups.get(TOPIC_PREFIX);
        expect(lookup).toBeDefined();
        expect(await lookup!(asKey(rootFetchKey(joined.topic)))).toBeDefined();
        // The never-joined engine must answer "no record", not an empty checkpoint that
        // masquerades as this node's view of a contest it does not participate in.
        expect(await lookup!(asKey(rootFetchKey(await topicFor(bystander))))).toBeUndefined();
        await voter.stop();
    });

    it("cold-joins by pulling each subscriber's record and chasing every distinct divergent root (union, not quorum)", async () => {
        const rootA = CID.parse("bafyreifn55wc5oqdjhb2pmaevd45kgt3uiifwyiqv5iepru5rnmmvkx6v4");
        const rootB = CID.parse("bafyreigz22r5ujmwkzdopj5b4yl55plabqbrq3hf3gvv4b6ekfbf2xxfd4");
        const recordOf = (root: CID): FetchRootRecord => ({ version: ROOT_RECORD_VERSION, root, chunks: [], count: 1, sizeBytes: 100 });
        // The topic only exists once the contest does, and the fixture reads `records` per request —
        // so a lazily-filled binding is enough to key each peer's answer by this contest's topic.
        let topic = "";
        const serving = (root: CID) => rootFetchService({ records: () => ({ [topic]: recordOf(root) }) });
        const garbage: FetchServiceLike = {
            fetch: async () => new Uint8Array([0xff]), // decodes as neither key's shape
            registerLookupFunction: () => {},
            unregisterLookupFunction: () => {}
        };
        const h = fetchSpyHelia(
            new Map([
                ["peerA", serving(rootA)], // two peers agree on rootA...
                ["peerB", serving(rootA)],
                ["peerC", serving(rootB)], // ...one lone peer differs — still chased
                ["peerD", garbage] // and one answers garbage — ignored
            ])
        );
        const voter = new PubsubVoter({ dataPath: false, helia: h.helia, chains: fakeChains() });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        topic = contest.topic;
        await contest.update(); // the join fires the cold-start pull

        // Every subscriber is asked — union, not a quorum sample. Peers are asked over the BULK key
        // now (one request carries the whole directory), never per topic. The count is asserted as a
        // peer SET rather than a call count because the garbage answerer's undecodable reply reads as
        // transient to the retry loop, so it may legitimately be re-asked while this runs.
        await vi.waitFor(() => expect(new Set(h.fetchCalls.map((c) => c.peer))).toEqual(new Set(["peerA", "peerB", "peerC", "peerD"])));
        expect(new Set(h.fetchCalls.map((c) => c.key))).toEqual(new Set([BULK_ROOTS_FETCH_KEY]));
        // Both distinct roots were chased (the lone divergent one included); the agreeing pair
        // collapsed into one chase via the in-flight dedup, and the garbage answer contributed
        // no chase at all — the chased set is exactly the two roots that were really served.
        await vi.waitFor(() => expect(new Set(h.chased)).toEqual(new Set([rootA.toString(), rootB.toString()])));
        await voter.stop();
    });

    it("retries a fetch reset by the shared node's inbound-stream cap, so the board still cold-joins instead of silently stranding", async () => {
        // A shared seeder over its per-protocol `maxInboundStreams` cap (libp2p's default is 32)
        // resets the fetch stream, which libp2p surfaces as a thrown error. Without a retry the reset
        // is swallowed and the board never pulls its checkpoint; with one it re-fetches and converges.
        // Here the FIRST attempt throws, the retry lands.
        const root = CID.parse("bafyreifn55wc5oqdjhb2pmaevd45kgt3uiifwyiqv5iepru5rnmmvkx6v4");
        const record: FetchRootRecord = { version: ROOT_RECORD_VERSION, root, chunks: [], count: 1, sizeBytes: 100 };
        let topic = ""; // filled from the contest below; the fixture reads `records` per request
        const seeder = rootFetchService({ records: () => ({ [topic]: record }) });
        let attempts = 0;
        const chased: string[] = [];
        const fetchService: FetchServiceLike = {
            fetch: async (peer, key) => {
                attempts += 1;
                if (attempts === 1) throw new Error("stream reset"); // TooManyInboundProtocolStreamsError on the seeder
                return await seeder.fetch(peer, key);
            },
            registerLookupFunction: () => {},
            unregisterLookupFunction: () => {}
        };
        const pubsub: PubsubService = {
            publish: async () => ({}),
            subscribe: () => {},
            unsubscribe: () => {},
            getSubscribers: () => [{ toString: () => "peerA" }] as unknown as ReturnType<PubsubService["getSubscribers"]>,
            addEventListener: () => {},
            removeEventListener: () => {},
            topicValidators: new Map()
        };
        const blockstore = {
            get: async (cid: CID) => {
                chased.push(cid.toString());
                throw new Error("no block"); // the chase attempt is what we assert
            },
            put: async (cid: CID) => cid,
            has: async () => false
        };
        const helia = { libp2p: { services: { pubsub, fetch: fetchService } }, blockstore } as unknown as HeliaInstance;
        const voter = new PubsubVoter({ dataPath: false, helia, chains: fakeChains() });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        topic = contest.topic;
        await contest.update();

        // The retry re-fetches after the reset, so the record's root is still chased. The reset now
        // lands on the batched request, so it strands EVERY contest waiting on that peer until the
        // retry — which is exactly why the retry must survive batching.
        await vi.waitFor(() => expect(chased).toContain(root.toString()), { timeout: 5000 });
        expect(attempts).toBeGreaterThanOrEqual(2);
        await voter.stop();
    });

    it("budgets concurrent cold-start fetches per peer across ALL contests, so a directory-wide join never trips a peer's inbound-stream cap by itself", async () => {
        // 40 contests on one voter all cold-start against the SAME peer. Without a voter-wide
        // budget that opens 40 concurrent fetch streams — past libp2p's default 32-inbound cap on
        // the responder, which would reset the excess (the failure the retry rides out). The
        // budget must instead hold at most 24 in flight and queue the rest.
        //
        // Modelled against a PRE-BULK peer on purpose: that is the generation where the per-contest
        // fan-out this budget exists to cap is still real. A current peer collapses the same 40
        // pulls into ONE request (pinned by the bulk suite below), which subsumes the cap rather
        // than replacing it — the budget still has to hold for every peer that cannot batch.
        const CONTESTS = 40;
        const BUDGET = 24; // COLD_START_PEER_FETCH_LIMIT
        let inFlight = 0;
        let peak = 0;
        const pending: Array<() => void> = [];
        const fetchService: FetchServiceLike = {
            fetch: async (_peer, key) => {
                // The pre-bulk peer does not know the bulk key and answers nothing, sending every
                // waiter down the per-topic path. Answered inline: the probe is one request per
                // peer for the whole session, not one of the concurrent streams under test.
                const keyString = typeof key === "string" ? key : new TextDecoder().decode(key);
                if (keyString === BULK_ROOTS_FETCH_KEY) return undefined;
                inFlight += 1;
                peak = Math.max(peak, inFlight);
                await new Promise<void>((resolve) => pending.push(resolve));
                inFlight -= 1;
                return undefined; // definitive "no record" — no retry, no chase
            },
            registerLookupFunction: () => {},
            unregisterLookupFunction: () => {}
        };
        const pubsub: PubsubService = {
            publish: async () => ({}),
            subscribe: () => {},
            unsubscribe: () => {},
            getSubscribers: () => [{ toString: () => "seeder" }] as unknown as ReturnType<PubsubService["getSubscribers"]>,
            addEventListener: () => {},
            removeEventListener: () => {},
            topicValidators: new Map()
        };
        const blockstore = { get: async () => new Uint8Array(), put: async (cid: unknown) => cid, has: async () => false };
        const helia = { libp2p: { services: { pubsub, fetch: fetchService } }, blockstore } as unknown as HeliaInstance;
        const voter = new PubsubVoter({ dataPath: false, helia, chains: fakeChains() });

        const contests = await Promise.all(
            Array.from({ length: CONTESTS }, (_, i) => voter.createContest({ criteria: { ...bizCriteria(), contestId: `c${i}` } }))
        );
        await Promise.all(contests.map((contest) => contest.update())); // joins fire-and-forget the cold-start pulls

        // Demand (40) exceeds the budget (24): the budget saturates at exactly 24 in flight...
        await vi.waitFor(() => expect(pending.length).toBe(BUDGET));
        expect(peak).toBe(BUDGET);
        // ...and releasing slots drains the queue — every contest gets served, still never above budget.
        let released = 0;
        while (released < CONTESTS) {
            await vi.waitFor(() => expect(pending.length).toBeGreaterThan(0));
            while (pending.length > 0) {
                pending.shift()!();
                released += 1;
            }
        }
        await vi.waitFor(() => expect(inFlight).toBe(0));
        expect(released).toBe(CONTESTS);
        expect(peak).toBe(BUDGET);
        await voter.stop();
    });

    it("randomizes which subscribers a cold start asks, so a directory join spreads across serving peers instead of always the first listed", async () => {
        // 8 subscribers, 12 contests: a deterministic slice would send every contest to the same
        // first 4 peers (funnelling the whole directory through their stream caps while the other
        // 4 idle). With the shuffle, the odds that 12 independent picks all land on one fixed
        // 4-subset are (1/70)^11 — so seeing a 5th peer is a safe assertion.
        //
        // The picks are no longer countable as requests: 12 contests against one peer collapse into
        // that peer's single bulk request, so the old "12 x 4 fetches" tally cannot exist. What the
        // shuffle must still guarantee is WHERE the picks land, which is asserted directly on the
        // set of peers contacted; the per-contest breadth of COLD_START_PEERS is pinned by the
        // single-contest test below, where no cross-contest batching can hide it.
        const root = CID.parse("bafyreifn55wc5oqdjhb2pmaevd45kgt3uiifwyiqv5iepru5rnmmvkx6v4");
        const record: FetchRootRecord = { version: ROOT_RECORD_VERSION, root, chunks: [], count: 1, sizeBytes: 100 };
        let topics: string[] = []; // filled below; the fixture reads `records` per request
        const records = () => Object.fromEntries(topics.map((topic) => [topic, record]));
        const h = fetchSpyHelia(new Map(Array.from({ length: 8 }, (_, i) => [`peer${i}`, rootFetchService({ records })])));
        const voter = new PubsubVoter({ dataPath: false, helia: h.helia, chains: fakeChains() });
        const contests = await Promise.all(
            Array.from({ length: 12 }, (_, i) => voter.createContest({ criteria: { ...bizCriteria(), contestId: `c${i}` } }))
        );
        topics = contests.map((contest) => contest.topic);
        await Promise.all(contests.map((contest) => contest.update()));

        await vi.waitFor(() => expect(new Set(h.fetchCalls.map((call) => call.peer)).size).toBeGreaterThan(4));
        // ...and the directory cost far less than one request per (contest, peer) pick: the pulls
        // collapsed into per-peer bulk requests, which is the whole point of paying for the shuffle.
        expect(h.fetchCalls.length).toBeLessThan(12 * 4);
        expect(new Set(h.fetchCalls.map((call) => call.key))).toEqual(new Set([BULK_ROOTS_FETCH_KEY]));
        await voter.stop();
    });

    it("asks exactly COLD_START_PEERS of the topic's subscribers, once each (the breadth a directory join spends per contest)", async () => {
        // The companion to the shuffle test: ONE contest, so nothing batches across contests and
        // the peer count is the raw cold-start breadth. 8 subscribers offered, 4 (COLD_START_PEERS)
        // asked — the bound that keeps a join from stampeding every subscriber of a busy topic.
        const root = CID.parse("bafyreifn55wc5oqdjhb2pmaevd45kgt3uiifwyiqv5iepru5rnmmvkx6v4");
        const record: FetchRootRecord = { version: ROOT_RECORD_VERSION, root, chunks: [], count: 1, sizeBytes: 100 };
        let topic = "";
        const h = fetchSpyHelia(
            new Map(Array.from({ length: 8 }, (_, i) => [`peer${i}`, rootFetchService({ records: () => ({ [topic]: record }) })]))
        );
        const voter = new PubsubVoter({ dataPath: false, helia: h.helia, chains: fakeChains() });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        topic = contest.topic;
        await contest.update();

        await vi.waitFor(() => expect(h.chased).toContain(root.toString())); // the pull landed...
        expect(new Set(h.fetchCalls.map((call) => call.peer)).size).toBe(4); // ...against 4 of the 8
        expect(h.fetchCalls).toHaveLength(4); // one request each — no peer asked twice
        await voter.stop();
    });

    it("cold-joins via the HTTP content router even with NO topic subscribers: finds the provider of the criteria CID, dials it, fetches, and chases", async () => {
        // The pkc-js discovery path: gossipsub knows no subscribers yet, but the content router
        // names a provider of the criteria CID. The library must dial + fetch it immediately.
        const root = CID.parse("bafyreifn55wc5oqdjhb2pmaevd45kgt3uiifwyiqv5iepru5rnmmvkx6v4");
        const record: FetchRootRecord = { version: ROOT_RECORD_VERSION, root, chunks: [], count: 1, sizeBytes: 100 };
        const providerId = "12D3KooWEyoppNCUx8Yx66oV9fVnrJmG92pTuY6zbLDaz8T5XCiL";
        const fetchCalls: Array<{ peer: string; key: string }> = [];
        const dialed: string[] = [];
        const chased: string[] = [];
        let topic = ""; // filled from the contest below; the fixture reads `records` per request
        // A current-generation provider: the discovered peer is asked over the bulk key, and this
        // test is about discovery + dial + pull, not about protocol generation.
        const fetchService = rootFetchService({
            records: () => ({ [topic]: record }),
            onFetch: (peer, key) => fetchCalls.push({ peer, key })
        });
        const pubsub: PubsubService = {
            publish: async () => ({}),
            subscribe: () => {},
            unsubscribe: () => {},
            getSubscribers: () => [], // NO subscribers — only the router can supply the provider
            addEventListener: () => {},
            removeEventListener: () => {},
            topicValidators: new Map()
        };
        const blockstore = {
            get: async (cid: CID) => {
                chased.push(cid.toString());
                throw new Error("no block"); // the chase attempt is what we assert
            },
            put: async (cid: CID) => cid,
            has: async () => false
        };
        const contentRouting = {
            findProviders: async function* () {
                yield { id: { toString: () => providerId }, multiaddrs: ["/ip4/127.0.0.1/tcp/1"] };
            }
        };
        const libp2p = {
            peerId: { toString: () => "self" },
            dial: async (addrs: unknown) => {
                dialed.push(String(addrs));
            },
            contentRouting,
            services: { pubsub, fetch: fetchService }
        };
        const helia = { libp2p, blockstore } as unknown as HeliaInstance;

        const voter = new PubsubVoter({ dataPath: false, helia, chains: fakeChains() });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        topic = contest.topic;
        await contest.update(); // the join fires the cold-start pull

        await vi.waitFor(() => {
            expect(dialed.length).toBeGreaterThan(0); // the discovered provider was dialed...
            expect(fetchCalls.some((c) => c.peer === providerId && c.key === BULK_ROOTS_FETCH_KEY)).toBe(true); // ...and asked for its roots
            expect(chased).toContain(root.toString()); // ...and its divergent root chased
        });
        await voter.stop();
    });

    describe("bulk root fetch (one request per peer, not one per contest)", () => {
        const ROOT = CID.parse("bafyreifn55wc5oqdjhb2pmaevd45kgt3uiifwyiqv5iepru5rnmmvkx6v4");
        const recordOf = (root: CID): FetchRootRecord => ({ version: ROOT_RECORD_VERSION, root, chunks: [], count: 1, sizeBytes: 100 });

        /** N contests on one voter, all cold-starting against a single peer of the given generation. */
        async function directoryJoin(contests: number, options: { speaksBulk?: boolean; serves?: (topics: string[]) => string[] } = {}) {
            const { speaksBulk = true, serves = (topics) => topics } = options;
            let topics: string[] = []; // filled after creation; the fixture reads `records` per request
            const records = () => Object.fromEntries(serves(topics).map((topic) => [topic, recordOf(ROOT)]));
            const h = fetchSpyHelia(new Map([["seeder", rootFetchService({ records, speaksBulk })]]));
            const voter = new PubsubVoter({ dataPath: false, helia: h.helia, chains: fakeChains() });
            const created = await Promise.all(
                Array.from({ length: contests }, (_, i) => voter.createContest({ criteria: { ...bizCriteria(), contestId: `c${i}` } }))
            );
            topics = created.map((contest) => contest.topic);
            await Promise.all(created.map((contest) => contest.update()));
            return { ...h, voter, topics };
        }

        it("collapses a whole directory's cold start into ONE request against the peer", async () => {
            // The reason the bulk key exists: 12 contests joining at once used to cost 12 fetch
            // round trips to the same seeder — and each fetch pays a multistream-select negotiation
            // regardless of how tiny the record is. Batched, the seeder is asked once and every
            // contest is served out of that one answer (all 12 chase their divergent root).
            const h = await directoryJoin(12);
            await vi.waitFor(() => expect(h.chased.filter((cid) => cid === ROOT.toString())).toHaveLength(12));
            expect(h.fetchCalls).toEqual([{ peer: "seeder", key: BULK_ROOTS_FETCH_KEY }]);
            await h.voter.stop();
        });

        it("treats a topic missing from a non-empty answer as a definitive 'no record' (never a per-topic re-ask)", async () => {
            // The answer is authoritative for what it omits: the peer just told us which contests it
            // serves, so re-asking for the other 11 individually would rebuild the exact fan-out the
            // batch removed — the worst case, since a partially-serving seeder is the common one.
            const h = await directoryJoin(12, { serves: (topics) => topics.slice(0, 1) });
            await vi.waitFor(() => expect(h.chased).toContain(ROOT.toString()));
            // Give any fallback a window to appear (the batcher's coalesce window plus slack).
            await new Promise((resolve) => setTimeout(resolve, 100));
            expect(h.fetchCalls.every((call) => call.key === BULK_ROOTS_FETCH_KEY)).toBe(true);
            expect(h.chased).toHaveLength(1); // only the one served contest had anything to chase
            await h.voter.stop();
        });

        it("falls back to per-topic fetches against a peer that answers nothing, re-probing once per batch", async () => {
            // A peer answers nothing to the bulk key. The client serves that batch per-topic — the
            // cost of meeting an old peer is O(batches), not O(contests), which is what makes
            // probing safe to do at all.
            //
            // Joined in two waves on purpose: one wave would coalesce into a single batch and prove
            // nothing about what a LATER batch does. The second wave must probe again — see the
            // recovery test below for why that re-probe is not waste.
            let topics: string[] = []; // filled per wave; the fixture reads `records` per request
            const records = () => Object.fromEntries(topics.map((topic) => [topic, recordOf(ROOT)]));
            const h = fetchSpyHelia(new Map([["seeder", rootFetchService({ records, speaksBulk: false })]]));
            const voter = new PubsubVoter({ dataPath: false, helia: h.helia, chains: fakeChains() });
            const wave = async (from: number, count: number) => {
                const contests = await Promise.all(
                    Array.from({ length: count }, (_, i) => voter.createContest({ criteria: { ...bizCriteria(), contestId: `c${from + i}` } }))
                );
                topics = [...topics, ...contests.map((contest) => contest.topic)];
                await Promise.all(contests.map((contest) => contest.update()));
            };

            await wave(0, 6); // one probe for the whole batch, then six per-topic fetches
            await vi.waitFor(() => expect(h.chased.filter((cid) => cid === ROOT.toString())).toHaveLength(6));
            expect(h.fetchCalls.filter((call) => call.key === BULK_ROOTS_FETCH_KEY)).toHaveLength(1);

            await wave(6, 6);
            await vi.waitFor(() => expect(h.chased.filter((cid) => cid === ROOT.toString())).toHaveLength(12));
            const bulk = h.fetchCalls.filter((call) => call.key === BULK_ROOTS_FETCH_KEY);
            const perTopic = h.fetchCalls.filter((call) => call.key !== BULK_ROOTS_FETCH_KEY);
            expect(bulk).toHaveLength(2); // one probe per BATCH, not one per session
            expect(new Set(perTopic.map((call) => call.key))).toEqual(new Set(topics.map(rootFetchKey)));
            expect(perTopic).toHaveLength(12); // and each contest fell back exactly once
            await voter.stop();
        });

        it("falls back to per-topic against a peer that ERRORs the bulk key (no bulk handler), instead of retrying it to the deadline", async () => {
            // The failure mode the three-node-relay integration test exposed. `@libp2p/fetch`
            // answers a protocol ERROR — surfaced to the caller as a THROWN ProtocolError, not the
            // `undefined` NOT_FOUND of speaksBulk:false — whenever the responder has no lookup for
            // the key's PREFIX at all. A seeder that serves its root records under a per-topic prefix
            // (`<topic>`, not `TOPIC_PREFIX`) is exactly such a peer: the bulk key is outside its
            // registered prefix, so it ERRORs. A throw naively read as transient would re-batch the
            // bulk key on every cold-start retry and NEVER take the per-topic path, stranding every
            // contest against a peer that answers each `<topic>/root` fine. So a fetch-protocol
            // ProtocolError must fall through to per-topic exactly like an empty answer does — the
            // only place `serve`/`flush` distinguish a refused key from a dead stream.
            let topics: string[] = []; // filled after creation; the fixture reads `records` per request
            const records = () => Object.fromEntries(topics.map((topic) => [topic, recordOf(ROOT)]));
            const h = fetchSpyHelia(new Map([["seeder", rootFetchService({ records, speaksBulk: "error" })]]));
            const voter = new PubsubVoter({ dataPath: false, helia: h.helia, chains: fakeChains() });
            const created = await Promise.all(
                Array.from({ length: 6 }, (_, i) => voter.createContest({ criteria: { ...bizCriteria(), contestId: `c${i}` } }))
            );
            topics = created.map((contest) => contest.topic);
            await Promise.all(created.map((contest) => contest.update()));

            // Every contest reaches its root over the per-topic fallback and chases it — none stranded.
            await vi.waitFor(() => expect(h.chased.filter((cid) => cid === ROOT.toString())).toHaveLength(6));
            const perTopic = h.fetchCalls.filter((call) => call.key !== BULK_ROOTS_FETCH_KEY);
            expect(new Set(perTopic.map((call) => call.key))).toEqual(new Set(topics.map(rootFetchKey)));
            await voter.stop();
        });

        it("recovers when a peer starts serving mid-session: a later batch takes the bulk path", async () => {
            // The reason the fallback verdict must NOT be cached. "Answers nothing" is not only an
            // old peer: the responder registers lazily on the first topic join, so a seeder that has
            // joined nothing yet has no handler for this prefix at all and answers nothing for a
            // reason that expires in seconds. A browser that probed during that window and cached
            // the verdict would stay on the per-contest path for its whole session, long after the
            // seeder began answering the whole directory in one reply.
            let serving = false; // flips when the seeder finishes joining
            let topics: string[] = [];
            const records = () => (serving ? Object.fromEntries(topics.map((topic) => [topic, recordOf(ROOT)])) : {});
            const h = fetchSpyHelia(
                new Map([["seeder", rootFetchService({ records, speaksBulk: () => serving })]])
            );
            const voter = new PubsubVoter({ dataPath: false, helia: h.helia, chains: fakeChains() });
            const wave = async (from: number, count: number) => {
                const contests = await Promise.all(
                    Array.from({ length: count }, (_, i) => voter.createContest({ criteria: { ...bizCriteria(), contestId: `c${from + i}` } }))
                );
                topics = [...topics, ...contests.map((contest) => contest.topic)];
                await Promise.all(contests.map((contest) => contest.update()));
            };

            await wave(0, 3); // seeder still starting: answers nothing, this batch falls back
            await vi.waitFor(() => expect(h.fetchCalls.filter((call) => call.key !== BULK_ROOTS_FETCH_KEY)).toHaveLength(3));

            serving = true; // the seeder finished joining and now answers the bulk key
            const perTopicBefore = h.fetchCalls.filter((call) => call.key !== BULK_ROOTS_FETCH_KEY).length;
            await wave(3, 3);
            // All SIX chase, not just the second wave: the bulk answer names every contest the peer
            // serves, and records nobody in the batch asked about fan out to their engines — so the
            // first wave, which met the seeder mid-startup and got nothing, catches up off the
            // second wave's answer instead of waiting out the heartbeat.
            await vi.waitFor(() => expect(h.chased.filter((cid) => cid === ROOT.toString())).toHaveLength(6));

            // The second wave rode ONE bulk reply: no new per-topic fetches at all.
            expect(h.fetchCalls.filter((call) => call.key !== BULK_ROOTS_FETCH_KEY)).toHaveLength(perTopicBefore);
            expect(h.fetchCalls.filter((call) => call.key === BULK_ROOTS_FETCH_KEY)).toHaveLength(2);
            await voter.stop();
        });

        it("does not write off a peer that answers an EMPTY map: a later contest still takes the bulk path", async () => {
            // The distinction the responder pays for: "I speak bulk, I have nothing yet" is an empty
            // map, not silence. A seeder caught mid-startup answers it, and must NOT be remembered as
            // bulk-less for the session — otherwise the first contest to meet a booting peer condemns
            // every later contest on this voter to a per-topic fetch against a peer that batches fine.
            let served: Record<string, FetchRootRecord> = {}; // the peer serves nothing at first
            const h = fetchSpyHelia(new Map([["seeder", rootFetchService({ records: () => served })]]));
            const voter = new PubsubVoter({ dataPath: false, helia: h.helia, chains: fakeChains() });
            const early = await voter.createContest({ criteria: bizCriteria() });
            await early.update();
            await vi.waitFor(() => expect(h.fetchCalls).toHaveLength(1)); // asked, told "nothing"
            expect(h.chased).toEqual([]);

            served = { [await topicFor({ ...bizCriteria(), contestId: "late" })]: recordOf(ROOT) }; // the peer finishes joining
            const late = await voter.createContest({ criteria: { ...bizCriteria(), contestId: "late" } });
            await late.update();

            await vi.waitFor(() => expect(h.chased).toContain(ROOT.toString()));
            // Still bulk both times — the empty answer left no sticky verdict behind.
            expect(h.fetchCalls.map((call) => call.key)).toEqual([BULK_ROOTS_FETCH_KEY, BULK_ROOTS_FETCH_KEY]);
            await voter.stop();
        });

        it("serves a straggler from the previous answer instead of refetching it (bulk answer cache)", async () => {
            // A directory cold start does NOT arrive as one batch: each contest pulls only when its
            // own discovery returns. Measured against production, a 63-contest cold start coalesced
            // into 3 batches — the last two refetching the byte-identical answer while the first
            // tally waited on them. A fresh answer is kept briefly, so a straggler whose topic it
            // already names is served without touching the wire.
            const lateCriteria = { ...bizCriteria(), contestId: "late" };
            const lateTopic = await topicFor(lateCriteria);
            let topics: string[] = [];
            const records = () => Object.fromEntries([...topics, lateTopic].map((topic) => [topic, recordOf(ROOT)]));
            const h = fetchSpyHelia(new Map([["seeder", rootFetchService({ records })]]));
            const voter = new PubsubVoter({ dataPath: false, helia: h.helia, chains: fakeChains() });
            const early = await Promise.all(
                Array.from({ length: 3 }, (_, i) => voter.createContest({ criteria: { ...bizCriteria(), contestId: `c${i}` } }))
            );
            topics = early.map((contest) => contest.topic);
            await Promise.all(early.map((contest) => contest.update()));
            await vi.waitFor(() => expect(h.chased.filter((cid) => cid === ROOT.toString())).toHaveLength(3));
            expect(h.fetchCalls).toHaveLength(1);

            const late = await voter.createContest({ criteria: lateCriteria });
            await late.update(); // the straggler: pulled after the batch closed, inside the cache window
            await vi.waitFor(() => expect(h.chased.filter((cid) => cid === ROOT.toString())).toHaveLength(4));
            expect(h.fetchCalls).toHaveLength(1); // still the ONE bulk request — the straggler cost no wire
            await voter.stop();
        });

        it("re-asks for a topic the cached answer predates instead of serving it a stale 'no record'", async () => {
            // The deliberate asymmetry in the cache: "absent = definitive no record" holds within
            // one answer, but a cached answer cannot speak for a contest joined after it was taken
            // — a stale "no" would strand that contest until the heartbeat. The straggler above is
            // served from the cache because its topic IS in the answer; a topic that is NOT goes
            // back to the wire, where the fresh answer covers it.
            let topics: string[] = [];
            const records = () => Object.fromEntries(topics.map((topic) => [topic, recordOf(ROOT)]));
            const h = fetchSpyHelia(new Map([["seeder", rootFetchService({ records })]]));
            const voter = new PubsubVoter({ dataPath: false, helia: h.helia, chains: fakeChains() });
            const early = await voter.createContest({ criteria: bizCriteria() });
            topics = [early.topic];
            await early.update();
            await vi.waitFor(() => expect(h.chased.filter((cid) => cid === ROOT.toString())).toHaveLength(1));
            expect(h.fetchCalls).toHaveLength(1);

            const late = await voter.createContest({ criteria: { ...bizCriteria(), contestId: "late" } });
            topics = [...topics, late.topic]; // the seeder serves it — only the cached answer predates it
            await late.update();
            // The second bulk request is the point: the cache did not answer for a topic it never saw.
            await vi.waitFor(() => expect(h.fetchCalls.filter((call) => call.key === BULK_ROOTS_FETCH_KEY)).toHaveLength(2));
            // ≥2, not exactly 2: the late contest chased off the fresh answer, and that answer may
            // also legitimately re-fan-out to the first engine (its chase failed in this harness,
            // so its root still diverges — a re-chase of an unfetchable root, not double-counting).
            await vi.waitFor(() => expect(h.chased.filter((cid) => cid === ROOT.toString()).length).toBeGreaterThanOrEqual(2));
            await voter.stop();
        });

        it("stores hash-verified inline chunk blocks and drops lying ones (content addressing is the verification)", async () => {
            // The bulk answer may inline each record's checkpoint chunk blocks so the chase finds
            // them locally instead of over bitswap. Inlined bytes are exactly as trustworthy as
            // bitswap-fetched ones for the same reason: the CID is the verification. A block whose
            // bytes do not hash to the record's chunk CID is dropped (the chase fetches it), never
            // stored under a CID it does not match.
            const honest = await blockForBytes(new TextEncoder().encode("honest chunk bytes"));
            const claimed = await blockForBytes(new TextEncoder().encode("what the liar claims to serve"));
            const lie = new TextEncoder().encode("what the liar actually inlined");
            let topics: string[] = [];
            const records = () =>
                Object.fromEntries([
                    [topics[0]!, { ...recordOf(ROOT), chunks: [honest.cid], chunkBlocks: [honest.bytes] }],
                    [topics[1]!, { ...recordOf(ROOT), chunks: [claimed.cid], chunkBlocks: [lie] }]
                ]);
            const h = fetchSpyHelia(new Map([["seeder", rootFetchService({ records })]]));
            const voter = new PubsubVoter({ dataPath: false, helia: h.helia, chains: fakeChains() });
            const contests = await Promise.all(
                Array.from({ length: 2 }, (_, i) => voter.createContest({ criteria: { ...bizCriteria(), contestId: `c${i}` } }))
            );
            topics = contests.map((contest) => contest.topic);
            await Promise.all(contests.map((contest) => contest.update()));

            await vi.waitFor(() => expect(h.puts).toContain(honest.cid.toString()));
            // The lie lands nowhere: not under the CID it claimed (that would poison the store)
            // and not under its true hash either (a mismatched block is dropped, not adopted).
            // `puts` is not asserted exact — the engines' own empty-checkpoint encodes also store
            // their root blocks through the same seam.
            expect(h.puts).not.toContain(claimed.cid.toString());
            expect(h.puts).not.toContain((await blockForBytes(lie)).cid.toString());
            await voter.stop();
        });

        it("answers every joined contest in one reply, and nothing for a contest it never joined", async () => {
            // The serving half of the same contract (the client half is above): one reply carries the
            // whole directory this node participates in, and a created-but-never-joined engine is
            // absent from it rather than present with an empty checkpoint that would masquerade as
            // this node's view of a contest it holds no view of.
            const h = fetchSpyHelia(new Map());
            const voter = new PubsubVoter({ dataPath: false, helia: h.helia, chains: fakeChains() });
            const joined = await Promise.all(
                Array.from({ length: 3 }, (_, i) => voter.createContest({ criteria: { ...bizCriteria(), contestId: `c${i}` } }))
            );
            await Promise.all(joined.map((contest) => contest.update()));
            const bystander = { ...bizCriteria(), contestId: "pol" };
            await voter.createContest({ criteria: bystander }); // builds an engine, never joins

            const lookup = h.lookups.get(TOPIC_PREFIX);
            const answer = await lookup!(new TextEncoder().encode(BULK_ROOTS_FETCH_KEY));
            expect(answer).toBeDefined();
            const records = decodeBulkRootRecords(answer!);
            expect(Object.keys(records).sort()).toEqual(joined.map((contest) => contest.topic).sort());
            expect(records[await topicFor(bystander)]).toBeUndefined();
            // Each entry is the same record the per-topic key serves — one answer, not a second view.
            for (const contest of joined) {
                expect(records[contest.topic]).toEqual(decodeRootRecord((await lookup!(new TextEncoder().encode(rootFetchKey(contest.topic))))!));
            }
            await voter.stop();
        });

    });

    describe("lazy responder registration (no public start(): the join/leave transitions drive it)", () => {
        it("registers on the first joined topic, stays while any topic is joined, unregisters on the last leave, and re-registers on re-join", async () => {
            const h = fetchSpyHelia(new Map());
            const voter = new PubsubVoter({ dataPath: false, helia: h.helia, chains: fakeChains() });
            expect(h.lookups.has(TOPIC_PREFIX)).toBe(false); // construction registers nothing

            const a = await voter.createContest({ criteria: bizCriteria() });
            expect(h.lookups.has(TOPIC_PREFIX)).toBe(false); // creating a contest is still lazy

            await a.update(); // the first real join registers the responder
            expect(h.lookups.has(TOPIC_PREFIX)).toBe(true);
            expect(h.counts.register).toBe(1);

            const b = await voter.createContest({ criteria: { ...bizCriteria(), contestId: "g", name: "/g/" } });
            await b.update(); // a second joined topic reuses the one registration
            expect(h.counts.register).toBe(1);

            await a.stop(); // one topic still joined: the responder stays
            expect(h.lookups.has(TOPIC_PREFIX)).toBe(true);

            await b.stop(); // the last leave unregisters
            expect(h.lookups.has(TOPIC_PREFIX)).toBe(false);
            expect(h.counts.unregister).toBe(1);

            await a.update(); // the voter stays reusable: a re-join re-registers
            expect(h.lookups.has(TOPIC_PREFIX)).toBe(true);
            expect(h.counts.register).toBe(2);
            await voter.stop();
            expect(h.lookups.has(TOPIC_PREFIX)).toBe(false);
        });

        it("publishing a ballot also joins, so a write-only client serves root records too", async () => {
            const h = fetchSpyHelia(new Map());
            const voter = new PubsubVoter({ dataPath: false, helia: h.helia, chains: stubChains() });
            expect(h.lookups.has(TOPIC_PREFIX)).toBe(false);
            await (await voter.createContestVote({ criteria: bizCriteria(), votes: VOTE, signer: fakeSigner() })).publish();
            expect(h.lookups.has(TOPIC_PREFIX)).toBe(true);
            await voter.stop();
            expect(h.lookups.has(TOPIC_PREFIX)).toBe(false);
        });
    });
});

describe("cold-join chase: a pulled checkpoint is re-verified per bundle, never trusted", () => {
    // Two anvil/hardhat wallets signing REAL EIP-712 ballots, voting for different communities so
    // each wallet's fate is visible as its own tally row. The serving peer is honest about the
    // bytes (both bundles pass the offline checks) — what it cannot do is make OUR gate say yes.
    const GOOD_WALLET = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
    const BAD_WALLET = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");

    /** A genuinely-signed one-vote ballot at block 10 (bucket 0 — live against head 43200, expiry 30). */
    async function signedBundle(wallet: typeof GOOD_WALLET, publicKey: string) {
        const votes = [{ community: { publicKey }, vote: 1 }];
        const cid = await criteriaCid(bizCriteria());
        const typedData = ballotTypedData({ criteriaCid: cid.bytes, chainId: 8453, votes, blockNumber: 10 });
        return { address: wallet.address, votes, blockNumber: 10, signature: { signature: await wallet.signTypedData(typedData), type: EIP712_SIGNATURE_TYPE } };
    }

    /** Our chain view: `zeroFor` holds no Pass, everyone else holds one (at head AND at the pinned block). */
    function gateChains(zeroFor: string, ready: Promise<void>): ChainClientFactory {
        const client = {
            getBlockNumber: async () => 43200n,
            getBlock: async () => ({ hash: `0x${"11".repeat(32)}` }),
            readContract: async ({ functionName, args }: { functionName?: string; args?: readonly unknown[] } = {}) => {
                await ready;
                return functionName === "supportsInterface" ? true : String(args?.[0] ?? "").toLowerCase() === zeroFor ? 0n : 1n;
            }
        };
        return () => client as unknown as ChainClient;
    }

    it("counts both chased bundles provisionally, serves only the eligible one and evicts the other after grace", async () => {
        vi.useFakeTimers();
        try {
            const bundles = [await signedBundle(GOOD_WALLET, VALID_KEY), await signedBundle(BAD_WALLET, OTHER_KEY)];
            const { root, chunks, blocks } = await encodeCheckpoint(bundles);

            // The seeder's blocks, served by content address: a chunk's bytes are what they hash
            // to, so the peer cannot smuggle anything past `decodeCheckpoint` — but the bundles
            // INSIDE them are just claims until this node reads the chain itself.
            const served = new Map(blocks.map((block) => [block.cid.toString(), block.bytes]));
            const blockstore = {
                get: async (cid: CID) => {
                    const bytes = served.get(cid.toString());
                    if (bytes === undefined) throw new Error("no block");
                    return bytes;
                },
                put: async (cid: CID, bytes: Uint8Array) => {
                    served.set(cid.toString(), bytes);
                    return cid;
                },
                has: async (cid: CID) => served.has(cid.toString())
            };
            let topic = ""; // filled from the contest below; the fixture reads `records` per request
            const record: FetchRootRecord = { version: ROOT_RECORD_VERSION, root, chunks, count: 2, sizeBytes: 200 };
            const pubsub: PubsubService = {
                publish: async () => ({}),
                subscribe: () => {},
                unsubscribe: () => {},
                getSubscribers: () => [{ toString: () => "seeder" }] as unknown as ReturnType<PubsubService["getSubscribers"]>,
                addEventListener: () => {},
                removeEventListener: () => {},
                topicValidators: new Map()
            };
            const helia = {
                libp2p: { services: { pubsub, fetch: rootFetchService({ records: () => ({ [topic]: record }) }) } },
                blockstore
            } as unknown as HeliaInstance;

            let release!: () => void;
            const ready = new Promise<void>((resolve) => (release = resolve));
            const voter = new PubsubVoter({ dataPath: false, helia, chains: gateChains(BAD_WALLET.address.toLowerCase(), ready) });
            const contest = await voter.createContest({ criteria: bizCriteria() });
            topic = contest.topic;
            const asRootRecord = contest as unknown as { rootRecord(): Promise<{ count: number }> };
            await contest.update(); // the join fires the cold-start pull, which chases the served root

            // Both bundles are admitted on the OFFLINE checks alone and counted immediately — the
            // cold join renders before any chain read. Neither row is `chainVerified` yet: the
            // peer's word bought admission, not verification.
            await vi.waitFor(async () => expect((await contest.getTally()).ranking).toHaveLength(2));
            const provisional = await contest.getTally();
            expect(provisional.ranking.map((row) => row.chainVerified)).toEqual([false, false]);
            expect((await asRootRecord.rootRecord()).count).toBe(0);
            release();

            // The gate read lands: our chain admits the good wallet, and NEVER the bad one.
            await vi.waitFor(async () => {
                const tally = await contest.getTally();
                expect(tally.ranking.find((row) => row.community.publicKey === VALID_KEY)?.chainVerified).toBe(true);
            });
            const settled = await contest.getTally();
            expect(settled.ranking.find((row) => row.community.publicKey === OTHER_KEY)?.chainVerified).toBe(false);
            // ...and while that one is unsettled it is counted LOCALLY but withheld from what we
            // serve: the checkpoint encoder takes only fully verified bundles, so a relayer passes
            // on what it verified, never what it was handed (the three-node relay test's e2e
            // property, here at the unit level).
            expect(settled.ranking).toHaveLength(2);
            expect((await asRootRecord.rootRecord()).count).toBe(1);

            // The v1 gate blames its `0n` on nobody, so the bundle is held and re-examined; only
            // once the grace window closes is it dropped — uncached, so a re-publish is judged fresh.
            await vi.advanceTimersByTimeAsync(GATE_GRACE_MS + GATE_RETRY_MS * 2);
            const final = await contest.getTally();
            expect(final.ranking).toHaveLength(1);
            expect(final.ranking[0]?.community.publicKey).toBe(VALID_KEY);
            expect(final.ranking[0]?.weight).toBe(1n);
            // Now that nothing is pending, the surviving bundle — and only it — is served onward.
            expect((await asRootRecord.rootRecord()).count).toBe(1);
            await voter.destroy();
        } finally {
            vi.useRealTimers();
        }
    });
});

describe("provider-record announcer (httpRouterUrls)", () => {
    afterEach(() => {
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });

    /** The announcer's change-coalescing window (ANNOUNCE_DEBOUNCE_MS in transport/announce/node.ts). */
    const DEBOUNCE_MS = 10_000;
    const PUBLIC_ADDR = "/ip4/203.0.113.5/tcp/4001";
    /**
     * The seeder's identity: a real ed25519 key, because the record is signed with it and the
     * routers recover the verifying key from the announced peer id (see
     * `transport/announce/node.ts`). A made-up peer id string cannot stand in.
     */
    const SEEDER = createTestPeer();

    /**
     * A fake Helia whose libp2p also carries the announcer's surface (peer id, addresses,
     * `self:peer:update` events), with the global `fetch` stubbed so announces are recorded
     * instead of hitting the network (stubChains never reads over HTTP, so nothing else fetches).
     */
    function announcerHarness() {
        vi.useFakeTimers();
        const fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
        vi.stubGlobal("fetch", fetchSpy);
        const pubsub = {
            publish: async () => ({ recipients: [{ toString: () => "recipient1" } as unknown as PeerId] }),
            subscribe: () => {},
            unsubscribe: () => {},
            getSubscribers: () => [],
            addEventListener: () => {},
            removeEventListener: () => {},
            topicValidators: new Map()
        } satisfies PubsubService;
        const blockstore = { get: async () => new Uint8Array(), put: async (cid: unknown) => cid, has: async () => false };
        const helia = {
            libp2p: {
                services: { pubsub, fetch: fakeFetchService() },
                peerId: { toString: () => SEEDER.peerId },
                // Where a running libp2p node keeps its signing key (the public interface exposes
                // only the derived peer id) — the announcer signs every record with it.
                components: { privateKey: SEEDER.privateKey },
                getMultiaddrs: () => [PUBLIC_ADDR, "/ip4/127.0.0.1/tcp/4001"].map((a) => multiaddr(a)),
                addEventListener: () => {},
                removeEventListener: () => {}
            },
            blockstore
        } as unknown as HeliaInstance;
        /** The bodies fetch received: parsed, plus the raw string the signature covers. */
        const bodies = () =>
            fetchSpy.mock.calls.map((call) => {
                const [url, init] = call as unknown as [string, { method: string; body: string }];
                return {
                    url,
                    method: init.method,
                    raw: init.body,
                    body: JSON.parse(init.body) as { Providers: Array<{ Payload: { ID: string; Addrs: string[]; Keys: string[] } }> }
                };
            });
        return { helia, fetchSpy, bodies };
    }

    it("announces every joined contest's criteria + root CIDs in one batched PUT per router", async () => {
        const h = announcerHarness();
        const voter = new PubsubVoter({
            dataPath: false,
            helia: h.helia,
            chains: stubChains(),
            httpRouterUrls: ["http://router-a.example/", "http://router-b.example"]
        });
        const a = await voter.createContest({ criteria: bizCriteria() });
        const b = await voter.createContest({ criteria: { ...bizCriteria(), contestId: "g", name: "/g/" } });
        await a.update();
        await b.update();
        expect(h.fetchSpy).not.toHaveBeenCalled(); // debounced: nothing goes out at join time
        await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
        expect(h.fetchSpy).toHaveBeenCalledTimes(2); // one PUT per router, both contests batched

        const rootA = (await (a as unknown as { rootRecord(): Promise<RootRecord> }).rootRecord()).root.toString();
        const criteriaCidOf = (topic: string) => topic.slice(TOPIC_PREFIX.length);
        for (const put of h.bodies()) {
            expect(put.url).toMatch(/^http:\/\/router-[ab]\.example\/routing\/v1\/providers\/$/);
            expect(put.method).toBe("PUT");
            // Signed, and signed over the bytes actually sent: an unsigned record is a 403 from
            // every router running pkc-http-router (issue #38), i.e. an undiscoverable seeder.
            expect(verifyProvidersBody(put.raw)).toEqual({ valid: true });
            const { ID, Addrs, Keys } = put.body.Providers[0]!.Payload;
            expect(ID).toBe(SEEDER.peerId);
            expect(Addrs).toEqual([PUBLIC_ADDR]); // loopback filtered client-side
            // Both criteria CIDs plus the (shared, deduped) empty-checkpoint root.
            expect(Keys).toEqual(expect.arrayContaining([criteriaCidOf(a.topic), criteriaCidOf(b.topic), rootA]));
            expect(Keys).toHaveLength(3);
        }
        await voter.stop();
    });

    it("limits a 65-contest directory to one in-flight PUT per router, including the second batch", async () => {
        const h = announcerHarness();
        const routers = Array.from({ length: 5 }, (_, i) => `http://router-${i}.example`);
        const voter = new PubsubVoter({ dataPath: false, helia: h.helia, chains: stubChains(), httpRouterUrls: routers });
        let release!: () => void;
        const blocked = new Promise<void>((resolve) => (release = resolve));
        h.fetchSpy.mockImplementation(async () => {
            await blocked;
            return new Response("{}", { status: 200 });
        });
        try {
            const signer = realSigner();
            const contests = await Promise.all(Array.from({ length: 65 }, async (_, i) => {
                const criteria = { ...bizCriteria(), contestId: `board-${i}` };
                const contest = await voter.createContest({ criteria });
                await contest.update();
                await (await voter.createContestVote({ criteria, votes: VOTE, signer })).publish();
                return contest;
            }));
            await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
            expect(h.fetchSpy).toHaveBeenCalledTimes(5);
            expect(new Set(h.bodies().map((put) => put.url))).toHaveLength(5);
            release();
            await vi.advanceTimersByTimeAsync(0);
            const puts = h.bodies();
            // The signature binds each contest, so each has a distinct chunk and root.
            expect(puts).toHaveLength(10);
            for (const router of routers) {
                const batches = puts.filter((p) => p.url === router + "/routing/v1/providers/");
                const keys = batches.flatMap((p) => p.body.Providers[0]!.Payload.Keys);
                expect(batches).toHaveLength(2);
                for (const batch of batches) {
                    expect(batch.body.Providers[0]!.Payload.Keys.length).toBeLessThanOrEqual(100);
                    expect(verifyProvidersBody(batch.raw)).toEqual({ valid: true });
                }
                expect(new Set(keys)).toHaveLength(65 * 3);
                expect(keys).toEqual(expect.arrayContaining(contests.map((contest) => contest.topic.slice(TOPIC_PREFIX.length))));
            }
        } finally {
            release();
            await voter.destroy();
        }
    });

    it("reports the fetch cause code on every joined contest without copying the nested message", async () => {
        const h = announcerHarness();
        const cause = Object.assign(new Error("private diagnostic detail"), { code: "ETIMEDOUT" });
        const failure = new TypeError("fetch failed", { cause });
        h.fetchSpy.mockRejectedValue(failure);
        const voter = new PubsubVoter({ dataPath: false, helia: h.helia, chains: stubChains(), httpRouterUrls: ["http://router.example"] });
        try {
            const reports = [vi.fn(), vi.fn()];
            for (const [i, report] of reports.entries()) {
                const contest = await voter.createContest({ criteria: { ...bizCriteria(), contestId: `board-${i}` } });
                contest.on("error", report);
                await contest.update();
            }
            await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
            expect(h.fetchSpy).toHaveBeenCalledOnce();
            for (const report of reports) {
                expect(report).toHaveBeenCalledOnce();
                expect(report).toHaveBeenCalledWith(expect.objectContaining({
                    message: expect.stringContaining("fetch failed (ETIMEDOUT)"),
                    cause: failure
                }));
                expect(String(report.mock.calls[0]?.[0])).not.toContain("private diagnostic detail");
            }
        } finally {
            await voter.destroy();
        }
    });

    it("a local publish (checkpoint change) triggers a debounced re-announce", async () => {
        const h = announcerHarness();
        const voter = new PubsubVoter({
            dataPath: false,
            helia: h.helia,
            chains: stubChains(),
            httpRouterUrls: ["http://router.example"]
        });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        await contest.update();
        await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
        expect(h.fetchSpy).toHaveBeenCalledTimes(1);

        await (await voter.createContestVote({ criteria: bizCriteria(), votes: VOTE, signer: fakeSigner() })).publish();
        await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
        // The publish (and its background settlement) re-announced at least once more.
        expect(h.fetchSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
        await voter.stop();
    });

    it("a failing router surfaces through each joined contest's error event (announce failures are not silent)", async () => {
        const h = announcerHarness();
        h.fetchSpy.mockImplementation(async () => new Response("", { status: 503 }));
        const voter = new PubsubVoter({
            dataPath: false,
            helia: h.helia,
            chains: stubChains(),
            httpRouterUrls: ["http://router.example"]
        });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        const errors: unknown[] = [];
        contest.on("error", (e) => errors.push(e));
        await contest.update();
        await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
        await vi.waitFor(() => expect(errors.length).toBeGreaterThan(0));
        expect(String(errors[0])).toContain("router.example");
        expect(String(errors[0])).toContain("503");
        await voter.stop();
    });

    it("stop() stops announcing (no periodic re-announce after the last topic leaves)", async () => {
        const h = announcerHarness();
        const voter = new PubsubVoter({ dataPath: false, helia: h.helia, chains: stubChains(), httpRouterUrls: ["http://router.example"] });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        await contest.update();
        await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
        expect(h.fetchSpy).toHaveBeenCalledTimes(1);
        await voter.stop();
        await vi.advanceTimersByTimeAsync(2 * 3_600_000); // two hourly ticks would have fired
        expect(h.fetchSpy).toHaveBeenCalledTimes(1);
    });

    it("no httpRouterUrls (or an empty list) never announces", async () => {
        const h = announcerHarness();
        const voter = new PubsubVoter({ dataPath: false, helia: h.helia, chains: stubChains(), httpRouterUrls: [] });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        await contest.update();
        await vi.advanceTimersByTimeAsync(2 * 3_600_000);
        expect(h.fetchSpy).not.toHaveBeenCalled();
        await voter.stop();
    });

    it("announces only JOINED contests: a created-but-never-updated engine contributes no keys", async () => {
        const h = announcerHarness();
        const voter = new PubsubVoter({ dataPath: false, helia: h.helia, chains: stubChains(), httpRouterUrls: ["http://router.example"] });
        const joined = await voter.createContest({ criteria: bizCriteria() });
        // A second engine exists (createContest built it) but this node never joined its topic —
        // announcing its criteria CID would advertise state we do not serve.
        const bystander = await voter.createContest({ criteria: { ...bizCriteria(), contestId: "pol" } });
        await joined.update();
        await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
        expect(h.fetchSpy).toHaveBeenCalledTimes(1);
        const keys = h.bodies()[0]!.body.Providers[0]!.Payload.Keys;
        const criteriaCidOf = (topic: string) => topic.slice(TOPIC_PREFIX.length);
        expect(keys).toContain(criteriaCidOf(joined.topic));
        expect(keys).not.toContain(criteriaCidOf(bystander.topic));
        expect(keys).toHaveLength(2); // joined criteria CID + its (empty-checkpoint) root, nothing else
        await voter.stop();
    });
});

describe("cold-start fetch backoff bounds", () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    /** One subscriber whose fetch ALWAYS throws — a peer permanently over its inbound-stream cap. */
    function throwingFetchHarness() {
        vi.useFakeTimers();
        vi.spyOn(Math, "random").mockReturnValue(0.5); // deterministic backoff: 200, 400, 800 … ms
        let attempts = 0;
        const fetchService: FetchServiceLike = {
            fetch: async () => {
                attempts += 1;
                throw new Error("stream reset");
            },
            registerLookupFunction: () => {},
            unregisterLookupFunction: () => {}
        };
        const pubsub: PubsubService = {
            publish: async () => ({}),
            subscribe: () => {},
            unsubscribe: () => {},
            getSubscribers: () => [{ toString: () => "peerA" }] as unknown as ReturnType<PubsubService["getSubscribers"]>,
            addEventListener: () => {},
            removeEventListener: () => {},
            topicValidators: new Map()
        };
        const blockstore = { get: async () => new Uint8Array(), put: async (cid: unknown) => cid, has: async () => false };
        const helia = { libp2p: { services: { pubsub, fetch: fetchService } }, blockstore } as unknown as HeliaInstance;
        const voter = new PubsubVoter({ dataPath: false, helia, chains: fakeChains() });
        return { voter, attempts: () => attempts };
    }

    it("abandons the retry quietly when the contest is left mid-backoff (no post-leave fetches)", async () => {
        const h = throwingFetchHarness();
        const contest = await h.voter.createContest({ criteria: bizCriteria() });
        await contest.update();
        await vi.waitFor(() => expect(h.attempts()).toBe(1)); // first attempt threw; the pull is in its backoff sleep
        await h.voter.stop(); // leave() clears the chaser mid-backoff
        await vi.advanceTimersByTimeAsync(60_000); // every scheduled backoff wake-up fires...
        expect(h.attempts()).toBe(1); // ...and finds the contest left: no further fetch, no throw
    });

    it("stops retrying at the fetch deadline; the join itself stays healthy", async () => {
        const h = throwingFetchHarness();
        const contest = await h.voter.createContest({ criteria: bizCriteria() });
        await contest.update();
        await vi.advanceTimersByTimeAsync(40_000); // well past COLD_START_FETCH_DEADLINE_MS (30 s)
        const settled = h.attempts();
        expect(settled).toBeGreaterThan(1); // it did retry while inside the deadline...
        await vi.advanceTimersByTimeAsync(120_000);
        expect(h.attempts()).toBe(settled); // ...and gave up for good once past it
        expect(contest.tally?.ranking).toEqual([]); // the failed pull never poisoned the join
        await h.voter.stop();
    });
});

describe("cold-start provider discovery bounds", () => {
    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    function routedHarness(contentRouting: unknown, dial?: (addrs: unknown, opts?: { signal?: AbortSignal }) => Promise<void>) {
        const fetchedPeers: string[] = [];
        const dialed: string[] = [];
        // Current-generation providers serving no contest: the empty bulk map is a definitive "no
        // record" (no retry, no chase) and costs exactly one request each, so `fetchedPeers` counts
        // providers taken — which is what these bounds are about, not protocol generation.
        const fetchService = rootFetchService({ onFetch: (peer) => fetchedPeers.push(peer) });
        const pubsub: PubsubService = {
            publish: async () => ({}),
            subscribe: () => {},
            unsubscribe: () => {},
            getSubscribers: () => [], // router-only discovery
            addEventListener: () => {},
            removeEventListener: () => {},
            topicValidators: new Map()
        };
        const blockstore = { get: async () => new Uint8Array(), put: async (cid: unknown) => cid, has: async () => false };
        const libp2p = {
            peerId: { toString: () => "self" },
            dial:
                dial ??
                (async (addrs: unknown) => {
                    dialed.push(String(addrs));
                }),
            contentRouting,
            services: { pubsub, fetch: fetchService }
        };
        const helia = { libp2p, blockstore } as unknown as HeliaInstance;
        return { voter: new PubsubVoter({ dataPath: false, helia, chains: fakeChains() }), fetchedPeers, dialed };
    }

    it("caps router-discovered providers at COLD_START_PEERS and skips dialing an address-less provider", async () => {
        // Seven providers announced; only the first four (COLD_START_PEERS) are taken. The first
        // carries no multiaddrs — it is still pulled (it may already be connected), just not dialed.
        const contentRouting = {
            findProviders: async function* () {
                for (let i = 0; i < 7; i++) {
                    yield { id: { toString: () => `prov${i}` }, multiaddrs: i === 0 ? [] : [`/ip4/203.0.113.${i}/tcp/4001`] };
                }
            }
        };
        const h = routedHarness(contentRouting);
        const contest = await h.voter.createContest({ criteria: bizCriteria() });
        await contest.update();
        await vi.waitFor(() => expect(h.fetchedPeers.length).toBe(4));
        expect(h.fetchedPeers.sort()).toEqual(["prov0", "prov1", "prov2", "prov3"]);
        expect(h.dialed).toHaveLength(3); // prov0 has no addrs to dial
        await h.voter.stop();
    });

    it("abandons a hung content router at the discovery timeout (bounded, never wedged)", async () => {
        vi.useFakeTimers();
        // A router that never answers: `next` resolves only by rejecting on the abort signal —
        // exactly how a signal-respecting libp2p content router surfaces the timeout.
        const contentRouting = {
            findProviders: (_cid: unknown, opts: { signal: AbortSignal }) => ({
                [Symbol.asyncIterator]() {
                    return {
                        next: () =>
                            new Promise<never>((_, reject) => {
                                opts.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
                            })
                    };
                }
            })
        };
        const h = routedHarness(contentRouting);
        const contest = await h.voter.createContest({ criteria: bizCriteria() });
        await contest.update(); // join resolves immediately — discovery is fire-and-forget
        await vi.advanceTimersByTimeAsync(10_000); // COLD_START_ROUTER_TIMEOUT_MS fires the abort
        expect(h.fetchedPeers).toEqual([]); // nothing discovered, nothing pulled...
        expect(contest.tally?.ranking).toEqual([]); // ...and the contest is live regardless
        await h.voter.stop();
    });

    it("bounds a HUNG provider dial at COLD_START_DIAL_TIMEOUT_MS so the root pull fires at ~3s, not the 10s router timeout", async () => {
        // Production browser regression: a WSS dial can HANG (neither resolve nor reject). Since the
        // root-record `pull` runs only after the dial await settles, the hang gated the pull for the
        // whole COLD_START_ROUTER_TIMEOUT_MS (10s) — measured 4/32 cold rounds, ~6s loads turning into
        // 8.7–22s. The fix bounds each dial by COLD_START_DIAL_TIMEOUT_MS combined with the router
        // signal (AbortSignal.any), so a hung dial is cut at ~3s and the catch lets `pull` run anyway.
        vi.useFakeTimers();
        // The bundled fake-timers cannot fake AbortSignal.timeout (no entry in its timers table), so
        // drive it off the faked setTimeout — the fix's real AbortSignal.any composition is exercised.
        vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
            const c = new AbortController();
            setTimeout(() => c.abort(new DOMException("dial timeout", "TimeoutError")), ms);
            return c.signal;
        });
        let dialAborted = false;
        // A hung WSS dial: the returned promise settles ONLY when its abort signal fires (honouring
        // the timeout), never on its own — so any pull before the timeout proves the dial was gating.
        const hungDial = (_addrs: unknown, opts?: { signal?: AbortSignal }): Promise<void> =>
            new Promise<void>((_resolve, reject) => {
                const signal = opts?.signal;
                if (signal === undefined) return; // no signal => genuinely never settles
                if (signal.aborted) {
                    dialAborted = true;
                    reject(signal.reason ?? new Error("aborted"));
                    return;
                }
                signal.addEventListener(
                    "abort",
                    () => {
                        dialAborted = true;
                        reject(signal.reason ?? new Error("aborted"));
                    },
                    { once: true }
                );
            });
        const contentRouting = {
            findProviders: async function* () {
                yield { id: { toString: () => "hungProv" }, multiaddrs: ["/dns4/seed.example/tcp/443/wss"] };
            }
        };
        const h = routedHarness(contentRouting, hungDial);
        const contest = await h.voter.createContest({ criteria: bizCriteria() });
        await contest.update(); // fire-and-forget discovery starts the hung dial

        // Before the dial timeout fires the dial is genuinely stuck, so the pull has NOT run — this is
        // the exact failure the fix targets (pull gated on the dial). Proves the dial is really hung.
        await vi.advanceTimersByTimeAsync(2_000);
        expect(dialAborted).toBe(false);
        expect(h.fetchedPeers).toEqual([]);

        // Just past COLD_START_DIAL_TIMEOUT_MS (3s) — and well short of the 10s router timeout — the
        // dial's own timeout aborts it, the catch swallows, and `pull` runs.
        await vi.advanceTimersByTimeAsync(1_500); // total 3.5s
        expect(dialAborted).toBe(true); // the dial was cut by ITS timeout, not left hanging to 10s
        expect(h.fetchedPeers).toEqual(["hungProv"]); // ...and the root pull fired regardless
        await h.voter.stop();
    });

    it("pulls a provider whose dial REJECTS immediately (the catch must not stop the pull)", async () => {
        // The catch-then-pull invariant on the fast path: an undialable provider still gets pulled (it
        // may already be connected). No timers — an instant rejection means the pull happens at once.
        const rejectingDial = (_addrs: unknown): Promise<void> => Promise.reject(new Error("no route to host"));
        const contentRouting = {
            findProviders: async function* () {
                yield { id: { toString: () => "unreachable" }, multiaddrs: ["/ip4/203.0.113.9/tcp/4001"] };
            }
        };
        const h = routedHarness(contentRouting, rejectingDial);
        const contest = await h.voter.createContest({ criteria: bizCriteria() });
        await contest.update();
        await vi.waitFor(() => expect(h.fetchedPeers).toEqual(["unreachable"]));
        await h.voter.stop();
    });
});

describe("tally tie-break through the engine (bucket-boundary block hash seed)", () => {
    /** bizCriteria, but one wallet may vote for two communities — the minimal weight tie. */
    const tieCriteria = () => ({ ...bizCriteria(), maxVotesPerAddress: 2 });
    const TWO_VOTES = [
        { community: { publicKey: VALID_KEY }, vote: 1 },
        { community: { publicKey: OTHER_KEY }, vote: 1 }
    ];

    it("orders a weight tie by the rolling seed sha256(bucketBlockHash ‖ publicKey), reading the boundary block", async () => {
        let blockReads = 0;
        const client = {
            getBlockNumber: async () => 43200n,
            getBlock: async () => {
                blockReads += 1;
                return { hash: `0x${"11".repeat(32)}` };
            },
            readContract: async () => 1n
        };
        const voter = new PubsubVoter({ dataPath: false,
            helia: fakeHelia(),
            chains: () => client as unknown as ChainClient
        });
        await (await voter.createContestVote({ criteria: tieCriteria(), votes: TWO_VOTES, signer: fakeSigner() })).publish();
        const contest = await voter.createContest({ criteria: tieCriteria() });
        const tally = await contest.getTally();
        expect(tally.ranking.map((r) => r.weight)).toEqual([1n, 1n]); // a genuine tie
        expect(blockReads).toBeGreaterThanOrEqual(1); // the seed's one boundary-block read happened

        // Recompute the documented seed independently and assert the REAL order, not just stability.
        const blockHash = new Uint8Array(32).fill(0x11);
        const seedOf = async (publicKey: string): Promise<Uint8Array> => {
            const pk = base58btc.decode(`z${publicKey}`);
            const buf = new Uint8Array(blockHash.length + pk.length);
            buf.set(blockHash, 0);
            buf.set(pk, blockHash.length);
            return (await sha256.digest(buf)).digest;
        };
        const lex = (x: Uint8Array, y: Uint8Array): number => {
            for (let i = 0; i < Math.min(x.length, y.length); i++) {
                if (x[i] !== y[i]) return x[i]! - y[i]!;
            }
            return x.length - y.length;
        };
        const expected = [VALID_KEY, OTHER_KEY];
        const seeds = new Map(await Promise.all(expected.map(async (k) => [k, await seedOf(k)] as const)));
        expected.sort((a, b) => lex(seeds.get(a)!, seeds.get(b)!));
        expect(tally.ranking.map((r) => r.community.publicKey)).toEqual(expected);
    });

    it("surfaces a boundary block with no hash as a tally error event (never a silent mis-order)", async () => {
        const client = {
            getBlockNumber: async () => 43200n,
            getBlock: async () => ({ hash: null }), // a pruned/pending boundary block
            readContract: async () => 1n
        };
        const voter = new PubsubVoter({ dataPath: false,
            helia: fakeHelia(),
            chains: () => client as unknown as ChainClient
        });
        const contest = await voter.createContest({ criteria: tieCriteria() });
        const errors: unknown[] = [];
        contest.on("error", (e) => errors.push(e));
        await contest.update();
        await (await voter.createContestVote({ criteria: tieCriteria(), votes: TWO_VOTES, signer: fakeSigner() })).publish();
        await vi.waitFor(() => expect(errors.length).toBeGreaterThan(0));
        expect(String(errors[0])).toContain("has no hash");
        await voter.stop();
    });
});

describe("peer-root map (advertiser LRU + chase session providers)", () => {
    const PEER_ROOTS_MAX = 256; // src/client/voter.ts PEER_ROOTS_MAX

    /**
     * A voter on a session-capable blockstore with a fixed connection set, its topic validator
     * exposed: delivering root records drives `#notePeerRoot`, and each divergent-root chase
     * reveals the map's contents through the session's `providers` (advertisers ∩ connections).
     */
    async function peerRootHarness(connections: string[]) {
        const sessions: Array<{ root: string; providers: string[] }> = [];
        let broadcastGets = 0;
        const blockstore = {
            get: async () => {
                broadcastGets += 1;
                throw new Error("no block"); // every chase fails fast; only its session opening matters
            },
            put: async (cid: unknown) => cid,
            has: async () => false,
            createSession: (root: CID, options?: { providers?: PeerId[] }) => {
                sessions.push({ root: root.toString(), providers: (options?.providers ?? []).map((p) => p.toString()) });
                return {
                    get: async () => {
                        throw new Error("no block");
                    },
                    addPeer: () => {},
                    close: () => {}
                };
            }
        };
        const pubsub: PubsubService = {
            publish: async () => ({}),
            subscribe: () => {},
            unsubscribe: () => {},
            getSubscribers: () => [],
            addEventListener: () => {},
            removeEventListener: () => {},
            topicValidators: new Map()
        };
        const libp2p = {
            peerId: { toString: () => "self" },
            getConnections: () => connections.map((id) => ({ remotePeer: { toString: () => id } })),
            services: { pubsub, fetch: fakeFetchService() }
        };
        const helia = { libp2p, blockstore } as unknown as HeliaInstance;
        const voter = new PubsubVoter({ dataPath: false, helia, chains: fakeChains() });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        await contest.update();
        const validator = pubsub.topicValidators!.get(contest.topic)!;
        const deliver = async (record: RootRecord, from: string) => {
            const peer = { toString: () => from } as unknown as Parameters<typeof validator>[0];
            await validator(peer, { topic: contest.topic, data: encodeRootMessage(record) });
        };
        /** Wait until `n` chases ran to completion (each failed chase does exactly one broadcast get). */
        const drainChases = async (n: number) => {
            await vi.waitFor(() => expect(broadcastGets).toBe(n));
            await new Promise((resolve) => setTimeout(resolve, 25)); // let the flight leave the in-flight map
        };
        const ownRecord = await (contest as unknown as { rootRecord(): Promise<RootRecord> }).rootRecord();
        return { voter, contest, deliver, drainChases, sessions, ownRecord };
    }

    it("seeds a chase with every still-connected advertiser of that exact root; refresh keeps a peer, overflow evicts the oldest", async () => {
        // p1, p2, p257 are connected; the divergent root RA is what they advertise.
        const h = await peerRootHarness(["p1", "p2", "p257"]);
        const RA = CID.parse("bafyreifn55wc5oqdjhb2pmaevd45kgt3uiifwyiqv5iepru5rnmmvkx6v4");
        const recordA: RootRecord = { version: ROOT_RECORD_VERSION, root: RA, count: 1, sizeBytes: 100 };

        await h.deliver(recordA, "p1"); // map: p1→RA
        await h.drainChases(1);
        expect(h.sessions[0]).toEqual({ root: RA.toString(), providers: ["p1"] });

        await h.deliver(recordA, "p2"); // map: p1, p2 — both advertise RA and both are connected
        await h.drainChases(2);
        expect(h.sessions[1]).toEqual({ root: RA.toString(), providers: ["p1", "p2"] });

        // Fill the map to PEER_ROOTS_MAX with peers advertising OUR root (noted, but no chase).
        for (let i = 3; i <= PEER_ROOTS_MAX; i++) await h.deliver(h.ownRecord, `filler${i}`);
        // Re-advertising refreshes p1's slot: p2 is now the oldest entry.
        await h.deliver(recordA, "p1");
        await h.drainChases(3);
        // p257 lands on the FULL map: the oldest (p2) is evicted — its slot, and only its slot.
        await h.deliver(recordA, "p257");
        await h.drainChases(4);
        // The final chase proves both: p1 survived (refreshed), p2 is gone (evicted), p257 present.
        expect(h.sessions[3]).toEqual({ root: RA.toString(), providers: ["p1", "p257"] });

        await h.voter.stop();
    });
});

describe("facade odds and ends", () => {
    it("update() is idempotent while joined (no duplicate listeners, no re-join)", async () => {
        const h = subscribableHelia();
        const voter = new PubsubVoter({ dataPath: false, helia: h.helia, chains: fakeChains() });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        let updates = 0;
        contest.on("update", () => {
            updates += 1;
        });
        await contest.update();
        expect(h.listenerCount()).toBe(1);
        expect(updates).toBe(1);
        await contest.update(); // second call is a no-op: already subscribed
        expect(h.listenerCount()).toBe(1);
        expect(updates).toBe(1);
        await voter.stop();
    });

    it("a ContestVote exposes its contest's topic", async () => {
        const voter = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains: fakeChains() });
        const vote = await voter.createContestVote({ criteria: bizCriteria(), votes: VOTE, signer: fakeSigner() });
        expect(vote.topic).toBe(await topicFor(bizCriteria()));
        await voter.destroy();
    });
});

describe("Contest.checkEligibility", () => {
    const WALLET = "0x000000000000000000000000000000000000aaaa";

    it("reports the gate score for a wallet the REAL rule admits", async () => {
        const voter = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains: stubChains({ balance: 3n }) });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        const result = await contest.checkEligibility({ address: WALLET });
        expect(result).toMatchObject({ eligible: true, score: 3n });
        // One rule in the gate, so one check — and it carries that rule's own score and identity.
        expect(result.checks).toHaveLength(1);
        expect(result.checks[0]).toMatchObject({ type: "erc5192-min-balance", satisfied: true, score: 3n });
        expect(result.gate).toMatchObject({ kind: "leaf", satisfied: true });
        await voter.destroy();
    });

    it("returns the RULE's own reason when it refuses — no block or bucket wording", async () => {
        const voter = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains: stubChains({ balance: 0n }) });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        const result = await contest.checkEligibility({ address: WALLET });

        expect(result.eligible).toBe(false);
        const { error } = result as { error: string };
        // Verbatim from erc5192-min-balance, so a client renders it without knowing the rule.
        expect(error).toContain("holds none of the gate token");
        // The whole point of moving this into the library: a caller can no longer be tempted to
        // parse blocks out of it, and nothing here invites them to wait for a "voting window".
        expect(error).not.toMatch(/block|window|bucket/i);
        await voter.destroy();
    });

    it("goes through the SAME rule instance the verifier uses, so it shares the gate memo", async () => {
        // One read for the check, and the publish that follows re-uses it rather than paying
        // again — the check is the verifier's read, not an extra one.
        let balanceReads = 0;
        const chains: ChainClientFactory = () =>
            ({
                getBlockNumber: async () => 43200n,
                getBlock: async () => ({ hash: `0x${"11".repeat(32)}` }),
                readContract: async ({ functionName }: { functionName?: string } = {}) => {
                    if (functionName === "supportsInterface") return true;
                    balanceReads += 1;
                    return 1n;
                }
            }) as unknown as ChainClient;

        const voter = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        expect(await contest.checkEligibility({ address: WALLET })).toMatchObject({ eligible: true });
        expect(balanceReads).toBe(1);
        expect(await contest.checkEligibility({ address: WALLET })).toMatchObject({ eligible: true });
        expect(balanceReads).toBe(1); // served from the rule's own memo
        await voter.destroy();
    });

    /**
     * A composite gate: two rules, each answering only about itself, with the criteria composing
     * them. What a client needs back is not "eligible: false" but WHICH requirements are missing —
     * and, under `any`, which failures are noise.
     */
    describe("composite gates", () => {
        const answering = (answers: Record<string, RuleResult>): RuleRegistry =>
            Object.fromEntries(
                Object.entries(answers).map(([type, answer]) => [
                    type,
                    { type, optionsSchema: z.looseObject({ type: z.string() }), evaluate: async () => answer }
                ])
            );
        const gate = (kind: "all" | "any"): Criteria => ({
            ...bizCriteria(),
            gate: { [kind]: [{ rule: { type: "holds-pass" } }, { rule: { type: "not-banned" } }] } as never
        });
        const contestOn = async (criteria: Criteria, rules: RuleRegistry) => {
            const voter = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains: stubChains(), rules });
            return { voter, contest: await voter.createContest({ criteria }) };
        };
        const PASS: RuleResult = { success: true, score: 4n };
        const BANNED: RuleResult = { success: false, error: "this wallet is banned from the board" };
        const NO_PASS: RuleResult = { success: false, error: "this wallet holds none of the gate token", penalize: false };

        it("lists EVERY failing requirement of an `all`, each with its own rule's wording", async () => {
            const { voter, contest } = await contestOn(gate("all"), answering({ "holds-pass": NO_PASS, "not-banned": BANNED }));
            const result = await contest.checkEligibility({ address: WALLET });

            expect(result.eligible).toBe(false);
            if (result.eligible) throw new Error("expected a refusal");
            expect(result.failures.map((f) => f.type)).toEqual(["holds-pass", "not-banned"]);
            expect(result.failures.map((f) => f.error)).toEqual([NO_PASS.error, BANNED.error]);
            // Both rules ran even though the first already settled it — naming each failure is
            // what this call is for, so it never short-circuits the way the forward gate does.
            expect(result.checks).toHaveLength(2);
            expect(result.checks.every((check) => check.satisfied === false)).toBe(true);
            // ...and the joined string still exists for a caller that only renders one.
            expect(result.error).toBe(`${NO_PASS.error}; ${BANNED.error}`);
            await voter.destroy();
        });

        it("reports only the unmet requirement when the other is met", async () => {
            const { voter, contest } = await contestOn(gate("all"), answering({ "holds-pass": PASS, "not-banned": BANNED }));
            const result = await contest.checkEligibility({ address: WALLET });

            if (result.eligible) throw new Error("expected a refusal");
            expect(result.failures.map((f) => f.type)).toEqual(["not-banned"]);
            // The satisfied leaf is still reported — a UI can show the checklist, ticks and all.
            expect(result.checks.map((c) => [c.type, c.satisfied])).toEqual([
                ["holds-pass", true],
                ["not-banned", false]
            ]);
            await voter.destroy();
        });

        it("blames NOTHING for a failed alternative when the wallet qualifies another way", async () => {
            // The reason `failures` is not `checks.filter(failed)`: this wallet holds no Pass, is
            // eligible as a moderator, and must not be told to go and buy a Pass.
            const { voter, contest } = await contestOn(gate("any"), answering({ "holds-pass": NO_PASS, "not-banned": PASS }));
            const result = await contest.checkEligibility({ address: WALLET });

            expect(result).toMatchObject({ eligible: true, score: 4n }); // `any` scores the best route
            expect(result.checks.map((c) => c.satisfied)).toEqual([false, true]);
            await voter.destroy();
        });

        it("names every alternative when an `any` refuses — each is a road not taken", async () => {
            const { voter, contest } = await contestOn(gate("any"), answering({ "holds-pass": NO_PASS, "not-banned": BANNED }));
            const result = await contest.checkEligibility({ address: WALLET });

            if (result.eligible) throw new Error("expected a refusal");
            expect(result.failures.map((f) => f.type)).toEqual(["holds-pass", "not-banned"]);
            // The tree comes back shaped like the criteria, so a client can render the real
            // requirement ("either of these") rather than an undifferentiated list.
            expect(result.gate).toMatchObject({ kind: "any", satisfied: false });
            await voter.destroy();
        });

        it("returns the tree shaped like the criteria, nesting and all", async () => {
            // A flat list cannot express "either of these, and also that one" — which is exactly
            // what a client needs to render a requirement a voter can act on.
            const criteria: Criteria = {
                ...bizCriteria(),
                gate: { all: [{ any: [{ rule: { type: "holds-pass" } }, { rule: { type: "moderator" } }] }, { rule: { type: "not-banned" } }] } as never
            };
            const { voter, contest } = await contestOn(
                criteria,
                answering({ "holds-pass": NO_PASS, moderator: PASS, "not-banned": BANNED })
            );
            const result = await contest.checkEligibility({ address: WALLET });

            if (result.eligible) throw new Error("expected a refusal");
            expect(result.gate).toMatchObject({
                kind: "all",
                satisfied: false,
                children: [
                    { kind: "any", satisfied: true, children: [{ type: "holds-pass", satisfied: false }, { type: "moderator", satisfied: true }] },
                    { kind: "leaf", type: "not-banned", satisfied: false }
                ]
            });
            // The satisfied `any` explains nothing, so only the banned rule is blamed — even
            // though `checks` still reports all three leaves.
            expect(result.failures.map((f) => f.type)).toEqual(["not-banned"]);
            expect(result.checks).toHaveLength(3);
            await voter.destroy();
        });

        it("gives each leaf a distinct ruleId, even for two leaves of the same rule type", async () => {
            // `type` is not a key: a gate may name one rule twice on different options, and a UI
            // keying rows by `type` would collapse them. The id is the leaf's canonical bytes.
            const criteria: Criteria = {
                ...bizCriteria(),
                gate: { all: [{ rule: { ...bizGateRef(), min: 1 } }, { rule: { ...bizGateRef(), min: 5 } }] }
            };
            const { voter, contest } = await contestOn(criteria, {});
            const result = await contest.checkEligibility({ address: WALLET });

            expect(result.checks.map((c) => c.type)).toEqual(["erc5192-min-balance", "erc5192-min-balance"]);
            expect(new Set(result.checks.map((c) => c.ruleId)).size).toBe(2);
            await voter.destroy();
        });

        it("identifies a repeated rule by POSITION, and still reads the chain for it once", async () => {
            // A gate may name one rule in two branches ("any two of these three"), so `ruleId` —
            // the hash of the leaf's canonical ref — is deliberately NOT unique within a result.
            // `leaf` is. And because that same hash namespaces the memo, the repeat is free: the
            // two positions are one question, so they share one answer and one chain read.
            let reads = 0;
            const criteria = {
                ...bizCriteria(),
                gate: {
                    any: [
                        { all: [{ rule: bizGateRef() }, { rule: { ...bizGateRef(), min: 2 } }] },
                        { all: [{ rule: bizGateRef() }, { rule: { ...bizGateRef(), min: 3 } }] }
                    ]
                }
            };
            const voter = new PubsubVoter({
                dataPath: false,
                helia: fakeHelia(),
                chains: stubChains({ balance: 3n, onRead: () => reads++ })
            });
            const contest = await voter.createContest({ criteria: criteria as unknown as Criteria });
            const result = await contest.checkEligibility({ address: WALLET });

            // Leaves 0 and 2 are the same rule on the same options: same id, different positions.
            expect(result.checks.map((c) => c.leaf)).toEqual([0, 1, 2, 3]);
            expect(result.checks[0]?.ruleId).toBe(result.checks[2]?.ruleId);
            expect(new Set(result.checks.map((c) => c.ruleId)).size).toBe(3);
            // The repeat is not free on the FIRST evaluation: `checkEligibility` scores every leaf
            // concurrently, so both positions of the repeated rule miss the memo before either
            // writes to it. It costs one extra read of one question, once per memo epoch.
            const firstPass = reads;
            expect(firstPass).toBeGreaterThan(0);
            // From then on the shared namespace does its job — the same wallet, the same
            // questions, and no further chain reads at all.
            reads = 0;
            await contest.checkEligibility({ address: WALLET });
            expect(reads).toBe(0);
            await voter.destroy();
        });

        it("still answers when one rule's chain read fails but another branch decided it", async () => {
            // A chain read fails for reasons that say nothing about the wallet. This wallet is a
            // moderator; refusing to answer because the Pass contract's RPC timed out would tell
            // an eligible voter they are ineligible, over an outage they cannot act on.
            const flaky: RuleRegistry = {
                "holds-pass": {
                    type: "holds-pass",
                    optionsSchema: z.looseObject({ type: z.string() }),
                    evaluate: async () => {
                        throw new Error("rpc: 429 too many requests");
                    }
                },
                moderator: { type: "moderator", optionsSchema: z.looseObject({ type: z.string() }), evaluate: async () => PASS }
            };
            const criteria: Criteria = {
                ...bizCriteria(),
                gate: { any: [{ rule: { type: "holds-pass" } }, { rule: { type: "moderator" } }] } as never
            };
            const { voter, contest } = await contestOn(criteria, flaky);
            const result = await contest.checkEligibility({ address: WALLET });

            expect(result).toMatchObject({ eligible: true, score: 4n });
            // The unreadable rule reports unknown — never `false`, which a UI would render as a
            // requirement to go and fix something that was never measured.
            expect(result.checks.map((c) => [c.type, c.satisfied])).toEqual([
                ["holds-pass", undefined],
                ["moderator", true]
            ]);
            await voter.destroy();
        });

        it("surfaces the read failure itself when the gate cannot be decided without it", async () => {
            // The other half: no branch answered, so there is no honest verdict to return. The
            // caller gets the infra error rather than a refusal the wallet cannot act on.
            const flaky: RuleRegistry = {
                "holds-pass": {
                    type: "holds-pass",
                    optionsSchema: z.looseObject({ type: z.string() }),
                    evaluate: async () => {
                        throw new Error("rpc: 429 too many requests");
                    }
                },
                "not-banned": { type: "not-banned", optionsSchema: z.looseObject({ type: z.string() }), evaluate: async () => PASS }
            };
            const { voter, contest } = await contestOn(gate("all"), flaky);
            await expect(contest.checkEligibility({ address: WALLET })).rejects.toThrow("rpc: 429 too many requests");
            await voter.destroy();
        });

        it("hands every leaf the contest's one chain, whatever a rule's options say", async () => {
            // A rule does not name a chain: it reads the chain the contest counts in. So a leaf
            // carrying a stray `chain` option is not a second chain to reconcile — it is an
            // unknown option, and the whole class of "this leaf read someone else's history" bug
            // cannot be expressed (DESIGN.md "One clock").
            const seen: number[] = [];
            const chains: ChainClientFactory = ({ chainId }) => {
                seen.push(chainId);
                return stubChains({ balance: 1n })({ chainId });
            };
            const criteria = {
                ...bizCriteria(),
                gate: { all: [{ rule: bizGateRef() }, { rule: { ...bizGateRef(), chain: "eth", min: 2 } }] }
            } as unknown as Criteria;
            const voter = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains });
            const contest = await voter.createContest({ criteria });
            await contest.checkEligibility({ address: WALLET });

            expect(seen).toEqual([bizCriteria().bucketChainId]); // one client, resolved once
            await voter.destroy();
        });
    });

    it("admits a wallet holding at the head but NOT at the current bucket's block", async () => {
        // The regression this whole surface exists for: a Pass acquired mid-window. The head leg
        // admits, so the answer must be `eligible` — the pre-0.3.0 answer was "not yet, wait an
        // hour", which the hand-rolled client check kept saying long after it stopped being true.
        const bucketBlock = 43200;
        const chains: ChainClientFactory = () =>
            ({
                getBlockNumber: async () => BigInt(bucketBlock + 700),
                getBlock: async () => ({ hash: `0x${"11".repeat(32)}` }),
                readContract: async ({ functionName, blockNumber }: { functionName?: string; blockNumber?: bigint } = {}) => {
                    if (functionName === "supportsInterface") return true;
                    return blockNumber !== undefined && blockNumber <= BigInt(bucketBlock) ? 0n : 1n;
                }
            }) as unknown as ChainClient;

        const voter = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        expect(await contest.checkEligibility({ address: WALLET })).toMatchObject({ eligible: true, score: 1n });
        await voter.destroy();
    });
});

describe("weight-rule cache namespacing", () => {
    /**
     * A weight rule that reads its score from the chain and memoizes it through `ctx.cache`,
     * exactly as a real chain-reading rule must (rules/cache.ts). Its only job here is to be
     * observably wrong if it is served another chain's memo.
     */
    const ChainWeightOptionsSchema = z.object({ type: z.literal("chain-weight") });
    const chainWeight: Rule<z.infer<typeof ChainWeightOptionsSchema>> = {
        type: "chain-weight",
        optionsSchema: ChainWeightOptionsSchema,
        async evaluate({ wallet, ctx }) {
            const key = `w/${wallet.address}`;
            const hit = await ctx.cache.get({ key, epoch: 1 });
            if (hit.value !== undefined) return { success: true, score: BigInt(hit.value) };
            const score = await ctx.chain.getBalance({
                address: wallet.address as `0x${string}`,
                blockNumber: BigInt(wallet.sampleBlock)
            });
            ctx.cache.set({ key, epoch: 1, value: score.toString() });
            return { success: true, score };
        }
    };

    /** Same gate ref and byte-identical weight ref; only the chain the CONTEST counts in differs. */
    const criteriaWeighedOn = (chainId: number): Criteria => ({
        ...bizCriteria(),
        bucketChainId: chainId,
        weight: { type: "chain-weight" },
        requires: { rules: ["erc5192-min-balance", "chain-weight"] }
    });

    /** The gate reads `readContract`; the weight reads `getBalance` on the contest's own chain. */
    const chainsByWeight = (weightByChainId: Record<number, bigint>): ChainClientFactory => {
        return ({ chainId }) =>
            ({
                getBlockNumber: async () => 43200n,
                getBlock: async () => ({ hash: `0x${"11".repeat(32)}` }),
                getBalance: async () => weightByChainId[chainId] ?? 0n,
                readContract: async ({ functionName }: { functionName?: string } = {}) => (functionName === "supportsInterface" ? true : 1n)
            }) as unknown as ChainClient;
    };

    it("keys the weight memo by the CONTEST's chain, so two chains never share a score", async () => {
        // Two contests with a byte-identical weight ref, counting in different chains. Keying the
        // memo on the ref alone would make one namespace for both, and the second contest would be
        // served the first's score from a chain it never reads.
        const voter = new PubsubVoter({
            dataPath: false,
            helia: fakeHelia(),
            chains: chainsByWeight({ 1: 5n, 137: 9n }),
            rules: { "chain-weight": chainWeight }
        });

        const onEth = criteriaWeighedOn(1);
        const onPolygon = criteriaWeighedOn(137);
        await (await voter.createContestVote({ criteria: onEth, votes: VOTE, signer: fakeSigner() })).publish();
        await (await voter.createContestVote({ criteria: onPolygon, votes: VOTE, signer: fakeSigner() })).publish();

        // Same wallet, same weight ref, one shared gateStore — and still each contest's own chain.
        // (The gate reads `readContract`, which every stub answers `1n`; only the weight differs.)
        expect((await (await voter.createContest({ criteria: onEth })).getTally()).ranking[0]?.weight).toBe(5n);
        expect((await (await voter.createContest({ criteria: onPolygon })).getTally()).ranking[0]?.weight).toBe(9n);
        await voter.destroy();
    });
});

describe("checkpoint snapshot restore admissibility", () => {
    const tempDataPath = async (): Promise<string> => {
        const { mkdtempSync } = await import("node:fs");
        const { tmpdir } = await import("node:os");
        const { join } = await import("node:path");
        return mkdtempSync(join(tmpdir(), "pubsub-voting-voter-test-"));
    };
    const chainsAt = (head: bigint): ChainClientFactory => {
        const client = {
            getBlockNumber: async () => head,
            getBlock: async () => ({ hash: `0x${"11".repeat(32)}` }),
            readContract: async () => 1n
        };
        return () => client as unknown as ChainClient;
    };

    it.each(["armed", "reading"])("flushes verified state without a fresh head on leave (#70, timer %s)", async (timer) => {
        const dataPath = await tempDataPath();
        const criteria = bizCriteria();
        const chains = chainsAt(43200n);
        const voter = new PubsubVoter({ dataPath, helia: fakeHelia(), chains });
        const vote = await voter.createContestVote({ criteria, votes: VOTE, signer: realSigner() });
        let release!: () => void;
        const held = new Promise<bigint>((resolve) => (release = () => resolve(43200n)));
        vi.useFakeTimers();
        try {
            await vote.publish();
            await vi.advanceTimersByTimeAsync(0);
            expect(vote.publishingState).toBe("verified-locally");
            const head = vi.spyOn(chains({ chainId: criteria.bucketChainId })!, "getBlockNumber").mockReturnValue(held);
            // Age the last sample past one heartbeat without firing the debounce.
            vi.setSystemTime(Date.now() + 700_000);
            if (timer === "reading") {
                await vi.advanceTimersByTimeAsync(10_000);
                expect(head).toHaveBeenCalledOnce();
            }
            const closed = vi.fn();
            const closing = voter.destroy().then(closed);
            try {
                await vi.advanceTimersByTimeAsync(0);
                expect(closed).toHaveBeenCalledOnce();
            } finally {
                release();
                await closing;
            }
        } finally {
            vi.useRealTimers();
        }
        const next = new PubsubVoter({ dataPath, helia: fakeHelia(), chains: chainsAt(43200n) });
        const contest = await next.createContest({ criteria });
        await contest.update();
        expect(contest.tally?.ranking[0]?.weight).toBe(1n);
        await next.destroy();
    });

    it("destroy interrupts a custom transport's pending restore head without losing the snapshot (#70)", async () => {
        const dataPath = await tempDataPath();
        const criteria = bizCriteria();
        const first = new PubsubVoter({ dataPath, helia: fakeHelia(), chains: chainsAt(43200n) });
        const vote = await first.createContestVote({ criteria, votes: VOTE, signer: realSigner() });
        await vote.publish();
        await vi.waitFor(() => expect(vote.publishingState).toBe("verified-locally"));
        await first.destroy();

        const { createPublicClient, custom } = await import("viem");
        let release!: (head: string) => void;
        const held = new Promise<string>((resolve) => (release = resolve));
        const request = vi.fn((_args: { method: string }) => held);
        const client = createPublicClient({ transport: custom({ request }), cacheTime: 0 });
        const second = new PubsubVoter({ dataPath, helia: fakeHelia(), chains: () => client });
        const reading = await second.createContest({ criteria });
        const failed = vi.fn();
        void reading.update().catch(failed);
        await vi.waitFor(() => expect(request.mock.calls[0]?.[0].method).toBe("eth_blockNumber"));
        const closed = vi.fn();
        const closing = second.destroy().then(closed);
        try {
            await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce());
            expect(failed).toHaveBeenCalledWith(expect.any(VoterDestroyedError));
        } finally {
            release("0xa8c0");
            await closing;
        }
        const third = new PubsubVoter({ dataPath, helia: fakeHelia(), chains: chainsAt(43200n) });
        const restored = await third.createContest({ criteria });
        await restored.update();
        expect(restored.tally?.ranking[0]?.weight).toBe(1n);
        await third.destroy();
    });

    it("skips a restored bundle dated past our own chain head (transiently unevaluable, not admitted blind)", async () => {
        const dataPath = await tempDataPath();
        const signer = realSigner();

        // Session 1 persists a vote sampled at bucket 40.
        const voterA = new PubsubVoter({ dataPath, helia: fakeHelia(), chains: chainsAt(40n * 43200n) });
        await (await voterA.createContestVote({ criteria: bizCriteria(), votes: VOTE, signer: signer })).publish();
        const contestA = await voterA.createContest({ criteria: bizCriteria() });
        await vi.waitFor(async () => expect((await contestA.getTally()).ranking[0]?.chainVerified).toBe(true));
        await voterA.destroy();

        // Session 2's chain head is far BEHIND the snapshot (a lagging or wrong RPC): the bundle's
        // sample bucket is not yet reachable, so the restore must skip it rather than admit a
        // bundle no verifier could evaluate.
        const voterB = new PubsubVoter({ dataPath, helia: fakeHelia(), chains: chainsAt(43200n) });
        const contestB = await voterB.createContest({ criteria: bizCriteria() });
        await contestB.update();
        expect(contestB.tally?.ranking).toEqual([]);
        await voterB.destroy();
    });

    it("a re-join restores idempotently (already-admitted bundles are not doubled)", async () => {
        const dataPath = await tempDataPath();
        const signer = realSigner();
        const chains = chainsAt(40n * 43200n);

        const voterA = new PubsubVoter({ dataPath, helia: fakeHelia(), chains });
        await (await voterA.createContestVote({ criteria: bizCriteria(), votes: VOTE, signer: signer })).publish();
        const contestA = await voterA.createContest({ criteria: bizCriteria() });
        await vi.waitFor(async () => expect((await contestA.getTally()).ranking[0]?.chainVerified).toBe(true));
        await voterA.destroy();

        const voterB = new PubsubVoter({ dataPath, helia: fakeHelia(), chains });
        const contestB = await voterB.createContest({ criteria: bizCriteria() });
        await contestB.update();
        expect(contestB.tally?.ranking).toHaveLength(1);
        await contestB.stop();
        await contestB.update(); // the re-join re-runs the restore against already-admitted state
        expect(contestB.tally?.ranking).toHaveLength(1); // same vote, not doubled
        expect(contestB.tally?.ranking[0]?.weight).toBe(1n);
        await voterB.destroy();
    });
});

/**
 * The voter-wide gating-chain head coalescer ({@link makeHeadReader}) — the fix for the cold-start
 * `getBlockNumber` storm. Every tally recompute refreshes its expiry bucket off the gating chain's
 * head, and a directory cold start drives ~4 recomputes per contest (the chased-bundle admit plus
 * two deferred-check settlements) across dozens of contests that all share ONE gating-chain client.
 * Before the coalescer each recompute posted its own `eth_blockNumber`; measured on the production
 * 5chan cold start (63 contests, Chromium), 252 head-read requests collapse to 66 actual
 * `getBlockNumber` (−74%) — a real cut in redundant RPC and main-thread churn (not a first-tally
 * latency win: the first read stays on the critical path). `getBlockNumber` is a pure current-head
 * read, so callers overlapping in time genuinely want one answer: coalescing each concurrent burst to
 * a single in-flight read is safe. It deliberately does NOT cache across time — a read that has settled
 * is never reused — so a later recompute still sees a head that has since moved (the expiry tests above
 * pin that decay). These tests pin the in-flight coalescing, the read-fresh-after-settle rule, the
 * never-share-a-rejection rule, per-client keying, and the end-to-end "concurrent recomputes, one
 * read" behaviour through the public voter.
 */
describe("makeHeadReader (voter-wide gating-chain head coalescer)", () => {
    /** A chain client whose `getBlockNumber` is counted and stays in flight until released. */
    function countingChain(): { client: ChainClient; reads: () => number; releaseAll: () => void; pending: () => number } {
        let reads = 0;
        const releasers: Array<() => void> = [];
        const client = {
            getBlockNumber: async () => {
                reads += 1;
                // Stay in flight until released, so a test can observe concurrent callers coalescing
                // onto the SAME unresolved read instead of each starting its own.
                await new Promise<void>((resolve) => releasers.push(resolve));
                return 43200n;
            }
        };
        return {
            client: client as unknown as ChainClient,
            reads: () => reads,
            releaseAll: () => releasers.splice(0).forEach((r) => r()),
            pending: () => releasers.length
        };
    }

    it("coalesces concurrent callers onto a single in-flight read", async () => {
        const { client, reads, releaseAll } = countingChain();
        const readHead = makeHeadReader();
        // Two callers arrive while the first read is still in flight — they must share it.
        const a = readHead(client);
        const b = readHead(client);
        expect(reads()).toBe(1);
        releaseAll();
        expect(await a).toBe(43200n);
        expect(await b).toBe(43200n);
        expect(reads()).toBe(1);
    });

    it("reads fresh once the prior read has settled (no stale caching across time)", async () => {
        const { client, reads, releaseAll } = countingChain();
        const readHead = makeHeadReader();

        const first = readHead(client);
        releaseAll();
        await first;
        expect(reads()).toBe(1);

        // The prior read has settled, so its slot is cleared: a new (non-overlapping) caller must
        // read the head afresh — the head is allowed to have moved on since.
        const second = readHead(client);
        releaseAll();
        await second;
        expect(reads()).toBe(2);
    });

    it("never shares a rejection: a failed read is re-attempted on the next call", async () => {
        let reads = 0;
        let failNext = true;
        const client = {
            getBlockNumber: async () => {
                reads += 1;
                if (failNext) {
                    failNext = false;
                    throw new Error("rpc down");
                }
                return 43200n;
            }
        } as unknown as ChainClient;
        const readHead = makeHeadReader();

        await expect(readHead(client)).rejects.toThrow("rpc down");
        // The failed read cleared its slot, so the very next call reads again and succeeds.
        expect(await readHead(client)).toBe(43200n);
        expect(reads).toBe(2);
    });

    it("keys the in-flight slot per client instance", async () => {
        const one = countingChain();
        const two = countingChain();
        const readHead = makeHeadReader();
        void readHead(one.client);
        void readHead(two.client);
        // Distinct clients never share a slot — each chain reads its own head.
        expect(one.reads()).toBe(1);
        expect(two.reads()).toBe(1);
        one.releaseAll();
        two.releaseAll();
    });

    it("collapses a concurrent burst of tally recomputes on one contest to a single head read", async () => {
        // Count head reads at the client seam. `readContract` returns 1 (constant weight / gate pass);
        // `getBlock` feeds the tie-break path (never hit here — one row, no tie).
        let heads = 0;
        const client = {
            getBlockNumber: async () => {
                heads += 1;
                return 43200n;
            },
            getBlock: async () => ({ hash: `0x${"11".repeat(32)}` }),
            readContract: async () => 1n
        };
        const voter = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains: () => client as unknown as ChainClient });
        await (await voter.createContestVote({ criteria: bizCriteria(), votes: VOTE, signer: fakeSigner() })).publish();
        const contest = await voter.createContest({ criteria: bizCriteria() });
        // Let the background gate read settle first, so no in-flight settlement recompute races the
        // measurement below.
        await vi.waitFor(async () => expect((await contest.getTally()).ranking[0]?.chainVerified).toBe(true));

        const before = heads;
        // Three CONCURRENT recomputes: before the coalescer each fired its own getBlockNumber; now
        // the two that arrive while the first read is in flight share it — one read for the burst.
        await Promise.all([contest.getTally(), contest.getTally(), contest.getTally()]);
        expect(heads - before).toBe(1);
        await voter.destroy();
    });

    it("shares the head read across contests on the same gating chain", async () => {
        let heads = 0;
        const client = {
            getBlockNumber: async () => {
                heads += 1;
                return 43200n;
            },
            getBlock: async () => ({ hash: `0x${"11".repeat(32)}` }),
            readContract: async () => 1n
        };
        // Two DISTINCT contests (different contestId ⇒ different topic/engine) over the SAME chain
        // client — the 5chan directory shape. A concurrent tally burst across them must cost one
        // shared head read, not one per contest.
        const criteriaA = bizCriteria();
        const criteriaB = { ...bizCriteria(), contestId: "biz2", name: "/biz2/" };
        const voter = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains: () => client as unknown as ChainClient });
        await (await voter.createContestVote({ criteria: criteriaA, votes: VOTE, signer: fakeSigner() })).publish();
        await (await voter.createContestVote({ criteria: criteriaB, votes: VOTE, signer: fakeSigner() })).publish();
        const contestA = await voter.createContest({ criteria: criteriaA });
        const contestB = await voter.createContest({ criteria: criteriaB });
        await vi.waitFor(async () => {
            expect((await contestA.getTally()).ranking[0]?.chainVerified).toBe(true);
            expect((await contestB.getTally()).ranking[0]?.chainVerified).toBe(true);
        });

        const before = heads;
        // Fire both recomputes in the same tick: the second reaches readHead while the first read
        // (issued synchronously before either awaits) is still in flight, so they share it.
        await Promise.all([contestA.getTally(), contestB.getTally()]);
        expect(heads - before).toBe(1);
        await voter.destroy();
    });
});


/** The gossip forward-gate the pubsub service registers per topic (a test drives it directly). */
type TopicValidator = (peer: PeerId, message: { topic: string; data: Uint8Array }) => Promise<unknown>;

describe("publisher verification states", () => {
    it.each(["interrupted", "recovered"])("protects a pending restore from an incoming checkpoint (%s)", async (state) => {
        const { mkdtempSync } = await import("node:fs");
        const { tmpdir } = await import("node:os");
        const { join } = await import("node:path");
        const dataPath = mkdtempSync(join(tmpdir(), "pubsub-voting-restore-"));
        const criteria = bizCriteria();
        vi.useFakeTimers();
        try {
            // A's verified vote is the only durable copy. A second wallet B is online.
            const source = new PubsubVoter({ dataPath, helia: fakeHelia(), chains: stubChains() });
            const a = await (await source.createContestVote({ criteria, votes: VOTE, signer: realSigner() })).publish();
            await vi.advanceTimersByTimeAsync(0);
            expect((await source.createContest({ criteria })).checksFor(a.cid)?.chainVerified).toBe(true);
            await source.destroy();
            const peer = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains: stubChains() });
            const signer = realSigner(SECOND_TEST_PRIVATE_KEY);
            const b = await (await peer.createContestVote({ criteria, votes: OTHER_VOTE, signer })).publish();
            await vi.advanceTimersByTimeAsync(0);
            const cp = await encodeCheckpoint([b.bundle]);
            await peer.destroy();

            // Stall the first blockstore write during A's restore. No backlog exists yet.
            const { helia, blocks, validators } = checkpointHelia();
            let release!: () => void;
            const pending = new Promise<void>((resolve) => (release = resolve));
            const put = vi.spyOn(helia.blockstore, "put").mockImplementationOnce(async () => {
                await pending;
                throw new Error("temporary blockstore failure");
            });
            const voter = new PubsubVoter({ dataPath, helia, chains: stubChains() });
            const contest = await voter.createContest({ criteria });
            const errors: unknown[] = [];
            contest.on("error", (e) => errors.push(e));
            const joining = contest.update();
            await vi.advanceTimersByTimeAsync(0);
            expect(put.mock.calls[0]?.[0].toString()).toBe(a.cid.toString());

            // The live subscription is already active. Deliver a peer's ordinary checkpoint.
            for (const block of cp.blocks) blocks.set(block.cid.toString(), block.bytes);
            const record = { version: ROOT_RECORD_VERSION, root: cp.root, count: 1, sizeBytes: 300 };
            const from = { toString: () => "peer" } as PeerId;
            await validators.get(contest.topic)!(from, { topic: contest.topic, data: encodeRootMessage(record) });
            await vi.advanceTimersByTimeAsync(0);
            expect(contest.checksFor(b.cid)?.chainVerified).toBe(true);
            // Fire the debounce before the transient failure puts A in the retry backlog.
            await vi.advanceTimersByTimeAsync(10_000);
            release();
            await joining;
            expect(errors.filter((e) => e instanceof SnapshotError && e.failure === "restore-incomplete")).toHaveLength(1);
            if (state === "recovered") {
                await vi.advanceTimersByTimeAsync(30_000);
                expect(contest.checksFor(a.cid)?.chainVerified).toBe(true);
            }
            await voter.destroy();

            // Until retry succeeds, the old blob is the only complete snapshot we have.
            const reader = new PubsubVoter({ dataPath, helia: fakeHelia(), chains: stubChains() });
            try {
                const restored = await reader.createContest({ criteria });
                await restored.update();
                expect(restored.tally?.ranking.map((row) => row.community.publicKey).sort()).toEqual(
                    state === "recovered" ? [VALID_KEY, OTHER_KEY].sort() : [VALID_KEY]
                );
            } finally {
                await reader.destroy();
            }
        } finally {
            vi.useRealTimers();
        }
    });

    /** A Helia whose blockstore is a real map, so a peer's checkpoint blocks can be made readable. */
    function checkpointHelia(): { helia: HeliaInstance; blocks: Map<string, Uint8Array>; validators: Map<string, TopicValidator> } {
        const blocks = new Map<string, Uint8Array>();
        const topicValidators = new Map<string, TopicValidator>();
        const pubsub = {
            publish: async () => ({ recipients: [] as PeerId[] }),
            subscribe: () => {},
            unsubscribe: () => {},
            getSubscribers: () => [],
            addEventListener: () => {},
            removeEventListener: () => {},
            topicValidators
        } as unknown as PubsubService;
        const blockstore = {
            get: async (cid: CID) => {
                const bytes = blocks.get(cid.toString());
                if (bytes === undefined) throw new Error(`no block ${cid.toString()}`);
                return bytes;
            },
            put: async (cid: CID, bytes: Uint8Array) => {
                blocks.set(cid.toString(), bytes);
                return cid;
            },
            has: async (cid: CID) => blocks.has(cid.toString())
        };
        const helia = { libp2p: { services: { pubsub, fetch: fakeFetchService() } }, blockstore } as unknown as HeliaInstance;
        return { helia, blocks, validators: topicValidators };
    }

    /**
     * A chain with a caller-moved head (so two attempts on one ballot land in different buckets
     * and sign different bytes) whose `balanceOf` answer is looked up per block — an empty map
     * means ineligible everywhere. `supportsInterface` always declares.
     */
    function blockKeyedChains(head: () => bigint, balances: Map<bigint, bigint>): ChainClientFactory {
        const client = {
            getBlockNumber: async () => head(),
            getBlock: async () => ({ hash: `0x${"11".repeat(32)}` }),
            readContract: async ({ functionName, blockNumber }: { functionName?: string; blockNumber?: bigint } = {}) =>
                functionName === "supportsInterface" ? true : (balances.get(blockNumber ?? 0n) ?? 0n)
        };
        return () => client as unknown as ChainClient;
    }

    /** Like {@link gatedChains}, but with a caller-moved head so two attempts can sign different bytes. */
    function gatedChainsAt(head: () => bigint): { chains: ChainClientFactory; release: () => void } {
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        const client = {
            getBlockNumber: async () => head(),
            getBlock: async () => ({ hash: `0x${"11".repeat(32)}` }),
            readContract: async ({ functionName }: { functionName?: string } = {}) => {
                if (functionName === "supportsInterface") return true;
                await gate;
                return 1n;
            }
        };
        return { chains: () => client as unknown as ChainClient, release };
    }

    /** A signer that holds its SECOND `signBallot` open, parking a re-publish inside `signVote`. */
    function signerHeldOnSecondBallot(): { signer: VoteSigner; releaseSign: () => void } {
        const inner = fakeSigner();
        let releaseSign!: () => void;
        const gate = new Promise<void>((resolve) => (releaseSign = resolve));
        let calls = 0;
        return {
            signer: {
                address: () => inner.address(),
                signBallot: async (typedData) => {
                    calls += 1;
                    if (calls === 2) await gate;
                    return inner.signBallot(typedData);
                }
            },
            releaseSign
        };
    }

    /** A second, foreign bundle — only there to make a peer's checkpoint differ from our own. */
    function foreignBundle() {
        return {
            address: `0x${"ab".repeat(20)}`,
            votes: [{ community: { publicKey: OTHER_KEY }, vote: 1 }],
            blockNumber: 43200,
            signature: { signature: `0x${"11".repeat(65)}`, type: "eip712" as const }
        };
    }

    it("walks published → verified-locally once the deferred gate read settles clean", async () => {
        const { chains, release } = gatedChains();
        const voter = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        await contest.update();
        const vote = await voter.createContestVote({ criteria: bizCriteria(), votes: VOTE, signer: fakeSigner() });
        const states: PublishingState[] = [];
        vote.on("publishingstatechange", (state) => states.push(state));

        const { cid } = await vote.publish();
        // publish() resolves on the OFFLINE checks — the gate read is still held open here, and
        // "published" says exactly that much: broadcast, nothing more.
        expect(vote.publishingState).toBe("published");
        expect(contest.checksFor(cid)).toEqual({ chainVerified: false });

        release();
        await vi.waitFor(() => expect(vote.publishingState).toBe("verified-locally"));
        expect(states).toEqual(["signing", "publishing", "published", "verified-locally"]);
        expect(contest.checksFor(cid)).toEqual({ chainVerified: true });
        expect(vote.checks).toEqual({ chainVerified: true });
        // Nobody else has served it back to us, so tier 3 stays empty.
        expect(contest.checkpointPeersFor(cid)).toEqual([]);
        await contest.stop();
    });

    it("reports no checks at all for an evicted bundle (never a pending-looking `false`)", async () => {
        vi.useFakeTimers();
        const voter = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains: stubChains({ balance: 0n }) });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        await contest.update();
        const vote = await voter.createContestVote({ criteria: bizCriteria(), votes: VOTE, signer: fakeSigner() });
        const { cid } = await vote.publish();
        expect(contest.checksFor(cid)).toEqual({ chainVerified: false });

        await vi.advanceTimersByTimeAsync(GATE_GRACE_MS + GATE_RETRY_MS * 2);
        await vi.waitFor(() => expect(vote.publishingState).toBe("failed"));
        // Gone from the working set: `undefined` means "not held", which a caller must not
        // confuse with `{ chainVerified: false }` — that one means "not read YET".
        expect(contest.checksFor(cid)).toBeUndefined();
        expect(contest.checkpointPeersFor(cid)).toEqual([]);
        await contest.stop();
        vi.useRealTimers();
    });

    it("reaches verified-by-peer, naming the peer whose checkpoint carried our own vote", async () => {
        vi.useFakeTimers();
        const { helia, blocks, validators } = checkpointHelia();
        const voter = new PubsubVoter({ dataPath: false, helia, chains: stubChains({ balance: 1n }) });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        await contest.update();
        const vote = await voter.createContestVote({ criteria: bizCriteria(), votes: VOTE, signer: fakeSigner() });
        const { bundle, cid } = await vote.publish();
        await vi.waitFor(() => expect(vote.publishingState).toBe("verified-locally"));
        expect(contest.checkpointPeersFor(cid)).toEqual([]);

        // A peer advertises a checkpoint holding OUR bundle (plus a foreign one, so its root
        // differs from ours and the hint is actually chased rather than suppressed as a match).
        const { root, blocks: cpBlocks } = await encodeCheckpoint([bundle, foreignBundle()]);
        for (const block of cpBlocks) blocks.set(block.cid.toString(), block.bytes);
        const record: RootRecord = { version: ROOT_RECORD_VERSION, root, count: 2, sizeBytes: 0 };
        const validator = validators.get(contest.topic)!;
        await validator({ toString: () => "peerA" } as unknown as PeerId, {
            topic: contest.topic,
            data: encodeRootMessage(record)
        } as never);
        await vi.advanceTimersByTimeAsync(1);

        // Our own bundle is already held, so the chase never ADMITS it — attribution can only
        // come from what the checkpoint contained.
        await vi.waitFor(() => expect(contest.checkpointPeersFor(cid)).toEqual(["peerA"]));
        expect(vote.publishingState).toBe("verified-by-peer");
        await contest.stop();
        vi.useRealTimers();
    });

    it("attributes a peer whose advertised root IS ours — the converged case, which is never chased", async () => {
        vi.useFakeTimers();
        const { helia, validators } = checkpointHelia();
        const voter = new PubsubVoter({ dataPath: false, helia, chains: stubChains({ balance: 1n }) });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        await contest.update();
        const vote = await voter.createContestVote({ criteria: bizCriteria(), votes: VOTE, signer: fakeSigner() });
        const { cid } = await vote.publish();
        await vi.waitFor(() => expect(vote.publishingState).toBe("verified-locally"));

        // A peer advertises OUR OWN root back at us — the steady state once a topic has
        // converged. `#handleRootRecord` suppresses the heartbeat and chases nothing, so if
        // attribution only rode the chase path this case would never be credited at all.
        const ownRecord = await (contest as unknown as { rootRecord(): Promise<RootRecord> }).rootRecord();
        const validator = validators.get(contest.topic)!;
        await validator({ toString: () => "peerB" } as unknown as PeerId, {
            topic: contest.topic,
            data: encodeRootMessage(ownRecord)
        } as never);
        await vi.advanceTimersByTimeAsync(1);

        await vi.waitFor(() => expect(contest.checkpointPeersFor(cid)).toEqual(["peerB"]));
        expect(vote.publishingState).toBe("verified-by-peer");
        await contest.stop();
        vi.useRealTimers();
    });

    it.each(["accept", "evict"] as const)("isolates throwing listeners while settling a ballot (%s)", async (outcome) => {
        vi.useFakeTimers();
        const voter = new PubsubVoter({
            dataPath: false, helia: fakeHelia(), chains: stubChains({ balance: outcome === "accept" ? 1n : 0n })
        });
        try {
            const criteria = bizCriteria();
            const contest = await voter.createContest({ criteria });
            const ballot = await voter.createContestVote({ criteria, votes: VOTE, signer: realSigner() });
            const state = outcome === "accept" ? "verified-locally" : "failed";
            const stateError = new Error("state observer failed");
            const voteError = new Error("vote error observer failed");
            const reported: unknown[] = [];
            const states: PublishingState[] = [];
            const errors: unknown[] = [];
            contest.on("error", () => { throw new Error("contest error observer failed"); });
            contest.on("error", (e) => reported.push(e));
            ballot.on("publishingstatechange", (s) => { if (s === state) throw stateError; });
            ballot.on("publishingstatechange", (s) => states.push(s));
            ballot.on("error", () => { throw voteError; });
            ballot.on("error", (e) => errors.push(e));

            await contest.update();
            const { cid } = await ballot.publish();
            await vi.advanceTimersByTimeAsync(0);
            expect(contest.tally?.ranking).toHaveLength(1);
            if (outcome === "evict") await vi.advanceTimersByTimeAsync(GATE_GRACE_MS + GATE_RETRY_MS * 2);
            expect(contest.tally?.ranking).toHaveLength(outcome === "accept" ? 1 : 0);
            expect(contest.checksFor(cid)?.chainVerified).toBe(outcome === "accept" ? true : undefined);
            expect(states.at(-1)).toBe(state);
            expect(reported).toContain(stateError);
            if (outcome === "accept") {
                expect(contest.tally?.ranking[0]?.chainVerified).toBe(true);
                expect(errors).toEqual([]);
                expect(reported).toEqual([stateError]);
            } else {
                expect(errors).toEqual([expect.any(VoteEvictedError)]);
                expect(reported).toEqual([stateError, voteError, errors[0]]);
            }
        } finally {
            await voter.destroy();
            vi.useRealTimers();
        }
    });

    it("reports a throwing update listener without interrupting the next observer or rejecting update()", async () => {
        const voter = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains: stubChains() });
        try {
            const contest = await voter.createContest({ criteria: bizCriteria() });
            const error = new Error("render failed");
            const observed = vi.fn();
            const report = vi.fn();
            contest.on("update", () => { throw error; });
            contest.on("update", observed);
            contest.on("error", report);
            await contest.update();
            expect(observed).toHaveBeenCalledOnce();
            expect(report).toHaveBeenCalledWith(error);
        } finally {
            await voter.destroy();
        }
    });

    it.each(["accept", "evict"] as const)("reports the shared verdict to both ballots with the same CID (%s)", async (outcome) => {
        vi.useFakeTimers();
        const { chains, release } = gatedChainsAt(() => 43200n);
        const voter = new PubsubVoter({
            dataPath: false,
            helia: fakeHelia(),
            chains: outcome === "accept" ? chains : stubChains({ balance: 0n })
        });
        try {
            const criteria = bizCriteria();
            const contest = await voter.createContest({ criteria });
            const first = await voter.createContestVote({ criteria, votes: VOTE, signer: fakeSigner() });
            const second = await voter.createContestVote({ criteria, votes: VOTE, signer: fakeSigner() });
            // A listener on one ballot must not break delivery to its sibling.
            const listenerError = new Error("first listener failed");
            const report = vi.fn();
            contest.on("error", report);
            await contest.update();
            first.on("publishingstatechange", (state) => {
                if (state === "verified-locally") throw listenerError;
            });
            const errors: unknown[] = [];
            first.on("error", (error) => {
                errors.push(error);
                throw listenerError;
            });
            second.on("error", (error) => errors.push(error));
            const { cid } = await first.publish();
            expect((await second.publish()).cid.equals(cid)).toBe(true);
            expect(first.publishingState).toBe("published");
            release();
            await vi.advanceTimersByTimeAsync(outcome === "accept" ? 0 : GATE_GRACE_MS + GATE_RETRY_MS * 2);
            expect(contest.checksFor(cid)?.chainVerified).toBe(outcome === "accept" ? true : undefined);
            const state = outcome === "accept" ? "verified-locally" : "failed";
            expect([first.publishingState, second.publishingState]).toEqual([state, state]);
            expect(report).toHaveBeenCalledWith(listenerError);
            expect(errors.filter((error) => error instanceof VoteEvictedError)).toHaveLength(outcome === "accept" ? 0 : 2);
        } finally {
            await voter.destroy();
            vi.useRealTimers();
        }
    });

    it("reports the first peer checkpoint to both ballots with the same CID", async () => {
        vi.useFakeTimers();
        const { helia, validators } = checkpointHelia();
        const voter = new PubsubVoter({ dataPath: false, helia, chains: stubChains() });
        try {
            const criteria = bizCriteria();
            const contest = await voter.createContest({ criteria });
            const first = await voter.createContestVote({ criteria, votes: VOTE, signer: fakeSigner() });
            const second = await voter.createContestVote({ criteria, votes: VOTE, signer: fakeSigner() });
            const { cid } = await first.publish();
            expect((await second.publish()).cid.equals(cid)).toBe(true);
            await vi.advanceTimersByTimeAsync(0);
            first.on("publishingstatechange", (state) => {
                if (state === "verified-by-peer") throw new Error("peer listener failed");
            });
            const record = await (contest as unknown as { rootRecord(): Promise<RootRecord> }).rootRecord();
            await validators.get(contest.topic)!({ toString: () => "peer" } as PeerId, {
                topic: contest.topic,
                data: encodeRootMessage(record)
            });
            await vi.advanceTimersByTimeAsync(0);
            expect(contest.checkpointPeersFor(cid)).toEqual(["peer"]);
            expect([first.publishingState, second.publishingState]).toEqual(["verified-by-peer", "verified-by-peer"]);
        } finally {
            await voter.destroy();
            vi.useRealTimers();
        }
    });

    it.each(["same", "different"])("a failed retry keeps contest eviction feedback without a second ballot error (%s object)", async (owner) => {
        vi.useFakeTimers();
        const helia = fakeHelia();
        const pubsub = helia.libp2p.services.pubsub as PubsubService;
        const voter = new PubsubVoter({ dataPath: false, helia, chains: stubChains({ balance: 0n }) });
        try {
            const criteria = bizCriteria();
            const contest = await voter.createContest({ criteria });
            const contestError = vi.fn();
            contest.on("error", contestError);
            await contest.update();
            const first = await voter.createContestVote({ criteria, votes: VOTE, signer: fakeSigner() });
            const second = owner === "same" ? first : await voter.createContestVote({ criteria, votes: VOTE, signer: fakeSigner() });
            const secondError = vi.fn();
            second.on("error", secondError);
            await first.publish();
            vi.spyOn(pubsub, "publish").mockRejectedValueOnce(new Error("NoPeersSubscribedToTopic"));
            await expect(second.publish()).rejects.toThrow("NoPeersSubscribedToTopic");
            await vi.advanceTimersByTimeAsync(GATE_GRACE_MS + GATE_RETRY_MS * 2);
            expect(first.publishingState).toBe("failed");
            expect(secondError).toHaveBeenCalledTimes(1);
            expect(contestError).toHaveBeenCalledTimes(1);
            expect(contestError).toHaveBeenCalledWith(expect.any(VoteEvictedError));
        } finally {
            await voter.destroy();
            vi.useRealTimers();
        }
    });

    it("does not fail a re-publish when the attempt it superseded is evicted", async () => {
        vi.useFakeTimers();
        let head = 43200n;
        // Ineligible at every block, so BOTH attempts walk the grace window — but they enter it
        // 90 s apart, which is the whole point: the first is evicted while the second is still
        // provisional, so the CRDT is still holding the first as its fallback winner and the
        // background verifier still owns its eviction callback.
        const chains = blockKeyedChains(() => head, new Map());
        const voter = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        await contest.update();
        const vote = await voter.createContestVote({ criteria: bizCriteria(), votes: VOTE, signer: fakeSigner() });
        const errors: unknown[] = [];
        vote.on("error", (error) => errors.push(error));

        const first = await vote.publish();
        expect(vote.publishingState).toBe("published");

        await vi.advanceTimersByTimeAsync(GATE_GRACE_MS * 0.75); // still inside the first's grace
        head = 86401n; // the next bucket, a block past its boundary
        const second = await vote.publish();
        expect(second.cid.equals(first.cid)).toBe(false);
        expect(vote.publishingState).toBe("published");

        // The first attempt's grace window closes; the second's has 90 s left to run.
        await vi.advanceTimersByTimeAsync(GATE_GRACE_MS * 0.25 + GATE_RETRY_MS * 2);
        await vi.waitFor(() => expect(contest.checksFor(first.cid)).toBeUndefined());
        expect(contest.checksFor(second.cid)).toEqual({ chainVerified: false });

        // That eviction belongs to an attempt this object no longer owns. Reporting it would tell
        // the publisher that its LIVE vote was rejected, which is the opposite of what happened.
        expect(vote.publishingState).toBe("published");
        expect(errors).toEqual([]);

        // The attempt that DOES own the object is still evictable on its own schedule — scoping
        // the callback must not swallow the report the publisher is actually owed.
        await vi.advanceTimersByTimeAsync(GATE_GRACE_MS + GATE_RETRY_MS * 2);
        await vi.waitFor(() => expect(vote.publishingState).toBe("failed"));
        expect(errors).toHaveLength(1);
        expect((errors[0] as VoteEvictedError).bundle.blockNumber).toBe(86400);
        await contest.stop();
        vi.useRealTimers();
    });

    it("ignores the superseded attempt's clean verdict landing while the next attempt is still signing", async () => {
        let head = 43200n;
        const { chains, release } = gatedChainsAt(() => head);
        const { signer, releaseSign } = signerHeldOnSecondBallot();
        const voter = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        await contest.update();
        const vote = await voter.createContestVote({ criteria: bizCriteria(), votes: VOTE, signer });
        const states: PublishingState[] = [];
        vote.on("publishingstatechange", (state) => states.push(state));

        const first = await vote.publish(); // gate read still held open: "published", nothing more

        head = 86401n;
        const republish = vote.publish();
        // Parked inside `signVote`: the attempt has advanced, but `#cid` still holds the PREVIOUS
        // attempt's value — the window where a CID check cannot tell the two attempts apart.
        await vi.waitFor(() => expect(vote.publishingState).toBe("signing"));

        release(); // the FIRST attempt's deferred checks come back clean
        await vi.waitFor(() => expect(contest.checksFor(first.cid)).toEqual({ chainVerified: true }));
        expect(vote.publishingState).toBe("signing");

        releaseSign();
        const second = await republish;
        await vi.waitFor(() => expect(vote.publishingState).toBe("verified-locally"));
        expect(contest.checksFor(second.cid)).toEqual({ chainVerified: true });
        // No stray "verified-locally" between the second attempt's "signing" and "publishing":
        // the old bundle's verdict is the old attempt's, and it says nothing about these bytes.
        expect(states).toEqual(["signing", "publishing", "published", "signing", "publishing", "published", "verified-locally"]);
        await contest.stop();
    });

    it("reaches verified-locally when the same ballot is re-published while its name check is still retrying", async () => {
        // Same votes in the same bucket sign the same bytes, so the re-publish is the SAME CID.
        // Re-recording it resets its checks to pending while the background verifier still holds
        // the item, past its gate stage, so the gate pass has to be reported again.
        vi.useFakeTimers();
        let registryDown = true;
        const resolver: NameResolver = {
            key: "flaky",
            provider: "test",
            canResolve: ({ name }) => name.endsWith(".bso"),
            normalize: ({ name }) => name.toLowerCase(),
            resolve: async () => {
                if (registryDown) throw new Error("registry briefly down");
                return { publicKey: VALID_KEY };
            }
        };
        const voter = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains: stubChains(), nameResolvers: [resolver] });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        contest.on("error", () => {}); // the name stage's retries surface here
        await contest.update();
        const vote = await voter.createContestVote({ criteria: bizCriteria(), votes: NAMED_VOTE, signer: fakeSigner() });

        const first = await vote.publish(); // preflight fails open: the name check is deferred
        await vi.waitFor(() => expect(contest.checksFor(first.cid)).toEqual({ chainVerified: true, nameResolved: false }));

        registryDown = false;
        const second = await vote.publish(); // preflight resolves this time
        expect(second.cid.equals(first.cid)).toBe(true);

        await vi.advanceTimersByTimeAsync(60_000); // past the name stage's retry backoff
        await vi.waitFor(() => expect(contest.checksFor(second.cid)).toEqual({ chainVerified: true, nameResolved: true }));
        expect(vote.publishingState).toBe("verified-locally");
        await contest.stop();
        vi.useRealTimers();
    });

    it("trackOwnBundle is idempotent and attributes nothing for a bundle this contest does not hold", async () => {
        vi.useFakeTimers();
        const { helia } = checkpointHelia();
        const voter = new PubsubVoter({ dataPath: false, helia, chains: stubChains({ balance: 1n }) });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        await contest.update();
        const vote = await voter.createContestVote({ criteria: bizCriteria(), votes: VOTE, signer: fakeSigner() });
        const { cid } = await vote.publish();
        await vi.waitFor(() => expect(vote.publishingState).toBe("verified-locally"));

        // Registering our own publish again changes nothing (a restored client cannot know
        // whether this session already signed the bundle, so calling is always safe).
        contest.trackOwnBundle(cid);
        contest.trackOwnBundle(cid);
        expect(contest.checkpointPeersFor(cid)).toEqual([]);

        // A CID this contest never admitted is registrable but attributes nothing — attribution
        // is driven by what a decoded checkpoint actually contained, not by the claim.
        const stranger = (await blockForBytes(new TextEncoder().encode("not a bundle we hold"))).cid;
        contest.trackOwnBundle(stranger);
        expect(contest.checkpointPeersFor(stranger)).toEqual([]);
        await contest.stop();
        vi.useRealTimers();
    });
});

/**
 * The served checkpoint must drop decayed bundles on its own (issue #52). `rootRecord()` filters by
 * expiry, but it used to read the bucket from a cache that only a join, a tally recompute or a
 * signing refreshed — on a quiet node nothing does, so a seeder kept advertising, serving and
 * heartbeating bundles that were weeks past `voteExpiryBuckets` (every cold joiner chased and
 * decoded them, then pruned them at join and ended with an empty tally). Mirrors the production
 * observation: one vote, no gossip, the chain head advancing past the window.
 */
describe("served checkpoint expiry (issue #52)", () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    const INTERVAL_MS = 600_000; // heartbeat base interval under the pinned Math.random (see above)
    const bucketBlock = (n: number): bigint => BigInt(n * 43200);
    const ownRecord = (contest: unknown) => (contest as { rootRecord(): Promise<FetchRootRecord> }).rootRecord();

    /** One joined contest holding one fully verified own vote at bucket 1, on a chain whose head moves. */
    async function quietNode(helia = fakeHelia()) {
        let block = bucketBlock(1);
        const voter = new PubsubVoter({ dataPath: false, helia, chains: advancingChains(() => block) });
        const contest = await voter.createContest({ criteria: bizCriteria() });
        await contest.update();
        const vote = await voter.createContestVote({ criteria: bizCriteria(), votes: VOTE, signer: fakeSigner() });
        await vote.publish();
        await vi.waitFor(() => expect(vote.publishingState).toBe("verified-locally"));
        expect((await ownRecord(contest)).count).toBe(1); // served while live
        return { voter, contest, setBlock: (b: bigint) => (block = b) };
    }

    it("rootRecord() stops serving a decayed bundle within one heartbeat interval, with no reads in between", async () => {
        vi.useFakeTimers();
        vi.spyOn(Math, "random").mockReturnValue(0.5);
        const n = await quietNode();
        // bizCriteria: voteExpiryBuckets 30 — a bucket-1 vote is dead once the bucket exceeds 31.
        n.setBlock(bucketBlock(32));
        // Within the interval the served record may still carry the bundle (the staleness bound);
        // a cold joiner's fetch after it must not — with no gossip, tally read or publish between.
        await vi.advanceTimersByTimeAsync(INTERVAL_MS * 1.5);
        expect((await ownRecord(n.contest)).count).toBe(0);
        await n.voter.stop();
    });

    it("the heartbeat prunes decayed bundles and publishes the emptied root", async () => {
        vi.useFakeTimers();
        vi.spyOn(Math, "random").mockReturnValue(0.5);
        const { helia, publish } = spyableHelia();
        const n = await quietNode(helia);
        const roots = () =>
            publish.mock.calls
                .map((call) => {
                    try {
                        return decodeVoteMessage((call as [string, Uint8Array])[1]);
                    } catch {
                        return undefined;
                    }
                })
                .filter((m): m is { kind: "root"; record: RootRecord } => m?.kind === "root");
        // Observe the prune through the tally the heartbeat's own state change emits — not through
        // getTally(), which refreshes and prunes on its own and would mask a heartbeat that did not.
        const emitted: number[] = [];
        n.contest.on("update", () => emitted.push(n.contest.tally?.ranking.length ?? -1));
        n.setBlock(bucketBlock(32));
        // The publish suppressed one interval; the tick after that must heartbeat the EMPTY root.
        await vi.advanceTimersByTimeAsync(INTERVAL_MS * 2);
        const last = roots().at(-1);
        expect(last?.record.count).toBe(0);
        // ...and the node's own view agrees: the decayed bundle is pruned, not merely filtered.
        expect(emitted.at(-1)).toBe(0);
        await n.voter.stop();
    });

    it("shares one head sample per chain per interval across contests (read budget)", async () => {
        vi.useFakeTimers();
        // Alternate jitter so the two contests' ticks land at different times (525 s and 675 s):
        // without a shared sample each tick would be its own head read.
        let flip = false;
        vi.spyOn(Math, "random").mockImplementation(() => ((flip = !flip) ? 0.25 : 0.75));
        let reads = 0;
        const block = bucketBlock(1);
        const client = {
            getBlockNumber: async () => {
                reads += 1;
                return block;
            },
            getBlock: async () => ({ hash: `0x${"11".repeat(32)}` }),
            readContract: async () => 1n
        };
        const voter = new PubsubVoter({ dataPath: false, helia: fakeHelia(), chains: () => client as unknown as ChainClient });
        for (const criteria of [bizCriteria(), { ...bizCriteria(), contestId: "other" }]) {
            const contest = await voter.createContest({ criteria });
            await contest.update();
            const vote = await voter.createContestVote({ criteria, votes: VOTE, signer: fakeSigner() });
            await vote.publish();
            await vi.waitFor(() => expect(vote.publishingState).toBe("verified-locally"));
        }
        reads = 0;
        // Both contests tick (at different times) within one interval of each other.
        await vi.advanceTimersByTimeAsync(INTERVAL_MS * 1.2);
        expect(reads).toBe(1);
        await voter.stop();
    });
});
