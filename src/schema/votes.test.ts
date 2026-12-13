import { describe, it, expect } from "vitest";
import { CommunitySchema, VoteSchema, VotesBundleSchema } from "./votes.js";

// Two real, decodable base58btc IPNS keys (12D3KooW…), the identity form pkc-js's `isIpns` accepts.
const KEY = "12D3KooWEyoppNCUx8Yx66oV9fVnrJmG92pTuY6zbLDaz8T5XCiL";
const KEY_B = "12Czge2qhmFg7TPsvfRDyZiWbwho51g5fgqc6LoVD6nTUWbodZXw";

describe("CommunitySchema", () => {
    it("accepts a B58 IPNS publicKey with no name", () => {
        expect(CommunitySchema.parse({ publicKey: KEY })).toEqual({ publicKey: KEY });
    });

    it("accepts an optional name when it is a resolvable domain with a TLD", () => {
        expect(CommunitySchema.parse({ name: "memes.bso", publicKey: KEY })).toEqual({
            name: "memes.bso",
            publicKey: KEY
        });
        // The TLD is not pinned to .bso — a future naming system may add others.
        expect(CommunitySchema.safeParse({ name: "business.eth", publicKey: KEY }).success).toBe(true);
    });

    it("rejects a name without a TLD — names must be resolvable domains, not free labels", () => {
        expect(CommunitySchema.safeParse({ name: "memes", publicKey: KEY }).success).toBe(false);
        expect(CommunitySchema.safeParse({ name: "memes.", publicKey: KEY }).success).toBe(false);
        expect(CommunitySchema.safeParse({ name: ".bso", publicKey: KEY }).success).toBe(false);
        expect(CommunitySchema.safeParse({ name: "me mes.bso", publicKey: KEY }).success).toBe(false);
    });

    it("bounds the name at 253 UTF-8 bytes, not 253 UTF-16 code units (BSIP-18)", () => {
        const utf8Bytes = (s: string) => new TextEncoder().encode(s).length;
        // ASCII: one byte per code unit, so the boundary is the same either way.
        const ascii253 = `${"a".repeat(249)}.bso`;
        expect(ascii253.length).toBe(253);
        expect(CommunitySchema.safeParse({ name: ascii253, publicKey: KEY }).success).toBe(true);
        expect(CommunitySchema.safeParse({ name: `a${ascii253}`, publicKey: KEY }).success).toBe(false);
        // Non-ASCII: "é" is one UTF-16 code unit but two UTF-8 bytes. 100 code units, 196 bytes…
        const under = `${"é".repeat(96)}.bso`;
        expect(utf8Bytes(under)).toBe(196);
        expect(CommunitySchema.safeParse({ name: under, publicKey: KEY }).success).toBe(true);
        // …while 200 code units are 396 bytes: well under 253 code units, well over 253 bytes.
        const over = `${"é".repeat(196)}.bso`;
        expect(over.length).toBe(200);
        expect(utf8Bytes(over)).toBe(396);
        expect(CommunitySchema.safeParse({ name: over, publicKey: KEY }).success).toBe(false);
        // Exactly 253 bytes is the last valid length: 124 × 2 + ".bso" = 252, plus one ASCII byte.
        const exact = `a${"é".repeat(124)}.bso`;
        expect(utf8Bytes(exact)).toBe(253);
        expect(CommunitySchema.safeParse({ name: exact, publicKey: KEY }).success).toBe(true);
        expect(CommunitySchema.safeParse({ name: `a${exact}`, publicKey: KEY }).success).toBe(false);
    });

    it("rejects a domain in the publicKey slot — identity must be the B58 key, not a re-pointable domain", () => {
        expect(CommunitySchema.safeParse({ publicKey: "business.eth" }).success).toBe(false);
    });

    it("rejects a non-decodable publicKey", () => {
        expect(CommunitySchema.safeParse({ publicKey: "not-a-key" }).success).toBe(false);
        expect(CommunitySchema.safeParse({ publicKey: "" }).success).toBe(false);
    });

    it("rejects a bare EVM address in the publicKey slot", () => {
        expect(CommunitySchema.safeParse({ publicKey: "0x000000000000000000000000000000000000b0a4" }).success).toBe(false);
    });

    it("gates VoteSchema through the same community validation", () => {
        expect(VoteSchema.safeParse({ community: { publicKey: "business.eth" }, vote: 1 }).success).toBe(false);
        expect(VoteSchema.parse({ community: { publicKey: KEY }, vote: 1 })).toEqual({ community: { publicKey: KEY }, vote: 1 });
    });
});

describe("VotesBundleSchema pairwise-distinct communities", () => {
    const bundle = (votes: Array<{ community: { name?: string; publicKey: string }; vote: number }>) => ({
        address: "0x0000000000000000000000000000000000000001",
        votes,
        blockNumber: 43200,
        signature: { signature: "0xsig", type: "eip712" }
    });

    it("accepts distinct communities (and the empty withdrawal bundle)", () => {
        expect(
            VotesBundleSchema.safeParse(
                bundle([
                    { community: { publicKey: KEY }, vote: 1 },
                    { community: { publicKey: KEY_B }, vote: 1 }
                ])
            ).success
        ).toBe(true);
        expect(VotesBundleSchema.safeParse(bundle([])).success).toBe(true);
    });

    it("rejects the same community.publicKey twice — a wallet cannot stack its approval cap on one community", () => {
        expect(
            VotesBundleSchema.safeParse(
                bundle([
                    { community: { publicKey: KEY }, vote: 1 },
                    { community: { publicKey: KEY }, vote: 1 }
                ])
            ).success
        ).toBe(false);
    });

    it("rejects duplicates even when the name differs — identity is publicKey, so a name cannot split a community apart", () => {
        // Named vs unnamed…
        expect(
            VotesBundleSchema.safeParse(
                bundle([
                    { community: { name: "memes.bso", publicKey: KEY }, vote: 1 },
                    { community: { publicKey: KEY }, vote: 1 }
                ])
            ).success
        ).toBe(false);
        // …and two different names on the same key (legal in the registry — one community
        // may hold several names — but still one community, so still a duplicate here).
        expect(
            VotesBundleSchema.safeParse(
                bundle([
                    { community: { name: "memes.bso", publicKey: KEY }, vote: 1 },
                    { community: { name: "funny.bso", publicKey: KEY }, vote: 1 }
                ])
            ).success
        ).toBe(false);
    });

    it("allows the same name on distinct keys at the wire layer — which pair is real is decided by name resolution at tally time", () => {
        expect(
            VotesBundleSchema.safeParse(
                bundle([
                    { community: { name: "memes.bso", publicKey: KEY }, vote: 1 },
                    { community: { name: "memes.bso", publicKey: KEY_B }, vote: 1 }
                ])
            ).success
        ).toBe(true);
    });
});
