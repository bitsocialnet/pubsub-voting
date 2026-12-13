import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { decodeFunctionData, encodeAbiParameters, namehash, type Hex } from "viem";
import { BsoResolver } from "@bitsocial/bso-resolver";
import { createLogger } from "@pkcprotocol/pkc-logger";
import type { NameResolver } from "../chain/types.js";
import { makeNameResolverLogs, nameSpellingProblem, resolveNameThroughCache } from "./name-resolution-cache.js";
import { preflightCommunityNames } from "./name-preflight.js";

/**
 * The RESOLVER CONTRACT, offline: the real `@bitsocial/bso-resolver` `BsoResolver` — the exact
 * object a host injects as `PubsubVoterOptions.nameResolvers` — must be assignable to this
 * library's structurally-declared `NameResolver` and resolve through the pipeline's one
 * resolution path. The other suites use fakes shaped like a resolver; none of them noticed when
 * the real one started REQUIRING a `log` (0.1.0) and the library passed none, which failed every
 * named vote (issue #73). This file fails instead: at `typecheck:tests` when the shapes drift,
 * at runtime when a call the resolver needs is missing.
 *
 * Offline: the resolver's provider is a loopback JSON-RPC stub that answers the registry's
 * `text(node, "bitsocial")` read (BSIP-13 registry, Ethereum mainnet) from a fixed table.
 */

const REGISTRY = "0x85085e9074542f7608d6b54f1151448f0f54b011";
const KEY = "12D3KooWSbU6p2epQ1AQrfMztyCJAMJKtfDC4NEKonFULnkqEBvU";
const RECORDS: Record<Hex, string> = { [namehash("memes.bso")]: KEY };

const textAbi = [
    {
        name: "text",
        type: "function",
        stateMutability: "view",
        inputs: [
            { name: "node", type: "bytes32" },
            { name: "key", type: "string" }
        ],
        outputs: [{ name: "", type: "string" }]
    }
] as const;

interface RpcRequest {
    id: number;
    method: string;
    params: [{ to: string; data: Hex }, ...unknown[]];
}

describe("@bitsocial/bso-resolver contract (offline)", () => {
    let server: Server;
    let resolver: BsoResolver;
    const calls: string[] = [];
    const root = createLogger();
    const logs = makeNameResolverLogs(root.child({ namespace: "pubsub-voting" }));

    beforeAll(async () => {
        server = createServer((req, res) => {
            let body = "";
            req.on("data", (chunk: Buffer) => (body += chunk.toString()));
            req.on("end", () => {
                const rpc = JSON.parse(body) as RpcRequest;
                calls.push(rpc.method);
                const [call] = rpc.params;
                if (rpc.method !== "eth_call" || call.to.toLowerCase() !== REGISTRY) {
                    res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "unexpected call" } }));
                    return;
                }
                const { args } = decodeFunctionData({ abi: textAbi, data: call.data });
                const record = args[1] === "bitsocial" ? (RECORDS[args[0]] ?? "") : "";
                const result = encodeAbiParameters([{ type: "string" }], [record]);
                res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
            });
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const { port } = server.address() as AddressInfo;
        // `batch: false` keeps the read a plain `eth_call` on the registry (no multicall3 hop).
        resolver = new BsoResolver({ key: "bso-stub", provider: `http://127.0.0.1:${port}`, batch: false });
    });

    afterAll(async () => {
        await resolver.destroy({ log: logs(resolver) });
        await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    it("a real BsoResolver is a NameResolver (the injected seam's type)", () => {
        // The assignment IS the test: `typecheck:tests` fails if the shapes drift apart.
        const injected: NameResolver = resolver;
        expect(injected.key).toBe("bso-stub");
        expect(injected.canResolve({ name: "memes.bso" })).toBe(true);
        expect(injected.canResolve({ name: "memes.eth" })).toBe(false); // 0.2.0: `.bso` only
    });

    it("resolves a registered name through the pipeline's resolution path", async () => {
        const record = await resolveNameThroughCache({ resolvers: [resolver], name: "memes.bso", cache: undefined, logs });
        expect(record?.publicKey).toBe(KEY);
        expect(calls).toContain("eth_call"); // it reached the registry — past the resolver's `log` assertion
    });

    // Issue #81: why the spelling is checked BEFORE resolving. The real resolver throws for a
    // non-normalized name, and a throw is what the pipeline reads as an outage.
    it("normalizes offline, and throws from resolve() for a spelling it does not accept", async () => {
        expect(resolver.normalize({ name: "memes.bso" })).toBe("memes.bso");
        expect(resolver.normalize({ name: "Memes.bso" })).toBe("memes.bso");
        await expect(resolver.resolve({ name: "Memes.bso", log: logs(resolver) })).rejects.toThrow();
        expect(nameSpellingProblem({ resolvers: [resolver], name: "Memes.bso" })).toBe(
            'community name "Memes.bso" is not in normalized form (normalized: "memes.bso")'
        );
        expect(nameSpellingProblem({ resolvers: [resolver], name: "memes.bso" })).toBeUndefined();
    });

    it("the publish preflight refuses a non-normalized name against the real resolver", async () => {
        const result = await preflightCommunityNames({
            votes: [{ community: { name: "Memes.bso", publicKey: KEY }, vote: 1 }],
            nameResolvers: [resolver],
            cache: undefined
        });
        expect(result).toMatchObject({ ok: false, communityName: "Memes.bso" });
    });

    it("an unregistered name is `undefined` (no record), not a throw", async () => {
        expect(await resolveNameThroughCache({ resolvers: [resolver], name: "ghost.bso", cache: undefined, logs })).toBeUndefined();
    });

    it("the publish preflight settles a name against the real resolver with no logger configured", async () => {
        // No `nameResolverLogs`: the default private root must still satisfy the resolver. A missing
        // `log` would throw inside `resolve`, which the preflight reads as an outage (`settled: false`).
        const result = await preflightCommunityNames({
            votes: [{ community: { name: "memes.bso", publicKey: KEY }, vote: 1 }],
            nameResolvers: [resolver],
            cache: undefined
        });
        expect(result).toEqual({ ok: true, settled: true });
    });

    it("hands each resolver the child logger `pubsub-voting:name-resolver:<key>`", () => {
        expect(logs(resolver).namespace).toBe("pubsub-voting:name-resolver:bso-stub");
        expect(logs(resolver)).toBe(logs(resolver)); // one stable child per key
    });
});
