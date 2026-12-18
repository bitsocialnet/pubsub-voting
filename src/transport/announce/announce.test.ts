import { describe, it, expect, vi } from "vitest";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { multiaddr } from "@multiformats/multiaddr";
import { CID } from "multiformats/cid";
import * as raw from "multiformats/codecs/raw";
import { identity } from "multiformats/hashes/identity";
import { makeAnnouncer } from "./node.js";
import { makeAnnouncer as makeBrowserAnnouncer } from "./browser.js";
import { requireAnnounceKey } from "./signer.js";
import { createTestPeer, rawPayload, verifyProvidersBody, type VerifyResult } from "./router-verifier.test-fixtures.js";
import { MissingPrivateKeyError } from "../../errors.js";
import type { AnnouncerLibp2p, AnnouncerOptions } from "./types.js";

/** One received announce, as the mock router recorded it. */
interface ReceivedPut {
    method: string;
    url: string;
    /** The body EXACTLY as it arrived — what the signature covers (see router-verifier fixture). */
    raw: string;
    body: {
        Providers: Array<{
            Schema: string;
            Protocol?: string;
            Signature?: string;
            Payload: { ID: string; Addrs: string[]; Keys: string[]; Timestamp?: number; AdvisoryTTL?: number };
        }>;
    };
    /** The production router's verdict on this record, mirrored by the fixture verifier. */
    verification: ReturnType<typeof verifyProvidersBody>;
}

/**
 * A local mock Delegated Routing V1 router: records every PUT, verifies its record the way the
 * production router does — signature verification is not optional there and there is no mode
 * here that skips it — and answers 403 on a record it refuses (the exact answer issue #38's
 * seeder was getting), or per `status` otherwise.
 */
async function startMockRouter(opts: { status?: number; hang?: boolean } = {}): Promise<{
    url: string;
    puts: ReceivedPut[];
    stop: () => Promise<void>;
}> {
    const puts: ReceivedPut[] = [];
    const server = http.createServer((req, res) => {
        let raw = "";
        req.on("data", (d) => (raw += d));
        req.on("end", () => {
            const verification: VerifyResult = raw ? verifyProvidersBody(raw) : { valid: false, error: "empty body" };
            puts.push({
                method: req.method ?? "",
                url: req.url ?? "",
                raw,
                body: raw ? JSON.parse(raw) : undefined,
                verification
            });
            if (opts.hang) return; // never answer — the client's per-router timeout must fire
            if (!verification.valid) {
                res.writeHead(403, { "content-type": "application/json" });
                res.end(JSON.stringify({ Error: `record verification failed: ${verification.error}` }));
                return;
            }
            res.writeHead(opts.status ?? 200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ProvideResults: [] }));
        });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    return {
        url: `http://127.0.0.1:${port}/`,
        puts,
        stop: () =>
            new Promise<void>((resolve) => {
                server.closeAllConnections?.();
                server.close(() => resolve());
            })
    };
}

/** Poll until `cond` holds (the announcer's ticks are async fire-and-forget). */
async function waitUntil(cond: () => boolean, timeoutMs = 2_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!cond()) {
        if (Date.now() > deadline) throw new Error("waitUntil: condition not met in time");
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
}

const PUBLIC_ADDR = "/ip4/203.0.113.5/tcp/4001";
const DNS_ADDR = "/dns4/example.libp2p.direct/tcp/443/tls/ws";

/**
 * The announcing node's identity, shared by every test in this file: a REAL ed25519 key whose peer
 * id embeds its public key, because a router recovers the verifying key from `Payload.ID` alone —
 * a made-up peer id string can no longer stand in.
 */
const PEER = createTestPeer();

/** A valid CID per label (the label itself, as an identity-hashed raw block). */
const cidOf = (label: string): string => CID.createV1(raw.code, identity.digest(new TextEncoder().encode(label))).toString();

/**
 * A fake libp2p carrying a peer id + address set, capturing the `self:peer:update` listener. The
 * signing key sits on `components.privateKey`, where a running libp2p node actually keeps it (the
 * public `Libp2p` interface exposes only the derived peer id).
 */
function fakeLibp2p(addrs: string[] = [PUBLIC_ADDR, "/ip4/127.0.0.1/tcp/4001"]): AnnouncerLibp2p & {
    fireAddressChange: () => void;
    listenerCount: () => number;
} {
    const listeners = new Set<() => void>();
    return {
        peerId: { toString: () => PEER.peerId },
        components: { privateKey: PEER.privateKey },
        getMultiaddrs: () => addrs.map((a) => multiaddr(a)),
        addEventListener: (_type, listener) => listeners.add(listener),
        removeEventListener: (_type, listener) => listeners.delete(listener),
        fireAddressChange: () => listeners.forEach((l) => l()),
        listenerCount: () => listeners.size
    };
}

/** Announcer with fast test cadences; callers override per test. */
function testAnnouncer(overrides: Partial<AnnouncerOptions> & Pick<AnnouncerOptions, "routerUrls">) {
    return makeAnnouncer({
        libp2p: fakeLibp2p(),
        keys: async () => [cidOf("bafyCriteria")],
        debounceMs: 25,
        intervalMs: 60_000,
        timeoutMs: 1_000,
        ...overrides
    });
}

describe("makeAnnouncer (node)", () => {
    it("PUTs the record Kubo sends to every router, all keys in one request, normalizing trailing slashes", async () => {
        const a = await startMockRouter();
        const b = await startMockRouter();
        try {
            const announcer = testAnnouncer({
                routerUrls: [a.url, b.url.replace(/\/$/, "")], // with and without trailing slash
                keys: async () => [cidOf("bafyCriteria1"), cidOf("bafyRoot1"), cidOf("bafyCriteria2"), cidOf("bafyRoot2")]
            });
            announcer.start();
            announcer.notifyChange();
            await waitUntil(() => a.puts.length >= 1 && b.puts.length >= 1);
            announcer.stop();
            for (const router of [a, b]) {
                expect(router.puts).toHaveLength(1);
                const put = router.puts[0]!;
                expect(put.method).toBe("PUT");
                expect(put.url).toBe("/routing/v1/providers/");
                expect(put.body.Providers).toHaveLength(1);
                const { Schema, Protocol, Payload } = put.body.Providers[0]!;
                // pkc-http-router stores and serves the protocol; boxo-based routers take only "bitswap"
                expect(Schema).toBe("bitswap");
                expect(Protocol).toBe("transport-bitswap");
                expect(Payload.AdvisoryTTL).toBe(86_400_000_000_000); // 24h in nanoseconds
                expect(Payload.ID).toBe(PEER.peerId);
                expect(Payload.Keys).toEqual([cidOf("bafyCriteria1"), cidOf("bafyRoot1"), cidOf("bafyCriteria2"), cidOf("bafyRoot2")]);
                expect(Payload.Addrs).toEqual([PUBLIC_ADDR]); // loopback filtered client-side
            }
        } finally {
            await a.stop();
            await b.stop();
        }
    });

    it("splits more than 100 keys into requests of at most 100, each one signed", async () => {
        const router = await startMockRouter();
        try {
            const keys = Array.from({ length: 250 }, (_, i) => cidOf(`key ${i}`));
            const announcer = testAnnouncer({ routerUrls: [router.url], keys: async () => keys });
            announcer.start();
            announcer.notifyChange();
            await waitUntil(() => router.puts.length >= 3);
            announcer.stop();
            const sent = router.puts.map((put) => put.body.Providers[0]!.Payload.Keys);
            expect(sent.map((k) => k.length)).toEqual([100, 100, 50]);
            expect(sent.flat()).toEqual(keys);
            for (const put of router.puts) expect(put.verification).toEqual({ valid: true });
        } finally {
            await router.stop();
        }
    });

    it("announces public and DNS addrs only, when there are any", async () => {
        const router = await startMockRouter();
        try {
            const libp2p = fakeLibp2p([
                `${PUBLIC_ADDR}/p2p/${PEER.peerId}`,
                DNS_ADDR,
                "/ip4/127.0.0.1/tcp/4001",
                "/ip4/192.168.1.2/tcp/4001",
                "/ip4/100.64.0.2/tcp/4001",
                "/ip6/fd00::1/tcp/4001"
            ]);
            const announcer = testAnnouncer({ routerUrls: [router.url], libp2p });
            announcer.start();
            announcer.notifyChange();
            await waitUntil(() => router.puts.length >= 1);
            announcer.stop();
            expect(router.puts[0]!.body.Providers[0]!.Payload.Addrs).toEqual([PUBLIC_ADDR, DNS_ADDR]);
        } finally {
            await router.stop();
        }
    });

    it("announces again after a stop and a new start (the last topic left, then one joined)", async () => {
        const router = await startMockRouter();
        try {
            const onError = vi.fn();
            const announcer = testAnnouncer({ routerUrls: [router.url], onError });
            announcer.start();
            announcer.notifyChange();
            await waitUntil(() => router.puts.length >= 1);
            announcer.stop();
            announcer.start();
            announcer.notifyChange();
            await waitUntil(() => router.puts.length >= 2);
            announcer.stop();
            expect(onError).not.toHaveBeenCalled();
        } finally {
            await router.stop();
        }
    });

    it("coalesces a burst of notifyChange into one announce, then accepts the next trigger", async () => {
        const router = await startMockRouter();
        try {
            const announcer = testAnnouncer({ routerUrls: [router.url] });
            announcer.start();
            for (let i = 0; i < 5; i++) announcer.notifyChange();
            await waitUntil(() => router.puts.length >= 1);
            await new Promise((resolve) => setTimeout(resolve, 100)); // no straggler ticks
            expect(router.puts).toHaveLength(1);
            announcer.notifyChange();
            await waitUntil(() => router.puts.length >= 2);
            announcer.stop();
        } finally {
            await router.stop();
        }
    });

    it("re-announces on the periodic interval without any change trigger", async () => {
        const router = await startMockRouter();
        try {
            const announcer = testAnnouncer({ routerUrls: [router.url], intervalMs: 30 });
            announcer.start();
            await waitUntil(() => router.puts.length >= 2);
            announcer.stop();
        } finally {
            await router.stop();
        }
    });

    it("re-announces when the address set changes (self:peer:update)", async () => {
        const router = await startMockRouter();
        try {
            const libp2p = fakeLibp2p();
            const announcer = testAnnouncer({ routerUrls: [router.url], libp2p });
            announcer.start();
            expect(libp2p.listenerCount()).toBe(1);
            libp2p.fireAddressChange();
            await waitUntil(() => router.puts.length >= 1);
            announcer.stop();
            expect(libp2p.listenerCount()).toBe(0);
        } finally {
            await router.stop();
        }
    });

    it("announces wildcard sentinels when only private interface addrs exist (NAT/Docker-bridge, no config)", async () => {
        const router = await startMockRouter();
        try {
            const announcer = testAnnouncer({
                routerUrls: [router.url],
                libp2p: fakeLibp2p(["/ip4/127.0.0.1/tcp/4001", "/ip4/192.168.1.7/tcp/4001"])
            });
            announcer.start();
            announcer.notifyChange();
            await waitUntil(() => router.puts.length >= 1);
            announcer.stop();
            expect(router.puts[0]!.body.Providers[0]!.Payload.Addrs).toEqual(["/ip4/0.0.0.0/tcp/4001"]);
        } finally {
            await router.stop();
        }
    });

    it("announces nothing when only loopback addrs exist (not listening on any rewritable interface)", async () => {
        const router = await startMockRouter();
        try {
            const announcer = testAnnouncer({
                routerUrls: [router.url],
                libp2p: fakeLibp2p(["/ip4/127.0.0.1/tcp/4001", "/ip6/::1/tcp/4001"])
            });
            announcer.start();
            announcer.notifyChange();
            await new Promise((resolve) => setTimeout(resolve, 150));
            announcer.stop();
            expect(router.puts).toHaveLength(0);
        } finally {
            await router.stop();
        }
    });

    it("announces nothing when there are no keys (no joined contests)", async () => {
        const router = await startMockRouter();
        try {
            const announcer = testAnnouncer({ routerUrls: [router.url], keys: async () => [] });
            announcer.start();
            announcer.notifyChange();
            await new Promise((resolve) => setTimeout(resolve, 150));
            announcer.stop();
            expect(router.puts).toHaveLength(0);
        } finally {
            await router.stop();
        }
    });

    it("isolates a failing router: the healthy one still receives, the failure only reaches onError", async () => {
        const failing = await startMockRouter({ status: 503 });
        const healthy = await startMockRouter();
        try {
            const onError = vi.fn();
            const announcer = testAnnouncer({ routerUrls: [failing.url, healthy.url], onError });
            announcer.start();
            announcer.notifyChange();
            await waitUntil(() => healthy.puts.length >= 1 && onError.mock.calls.length >= 1);
            announcer.stop();
            expect(onError).toHaveBeenCalledWith(failing.url, expect.any(Error));
        } finally {
            await failing.stop();
            await healthy.stop();
        }
    });

    it("a hung router hits the per-router timeout instead of blocking the tick", async () => {
        const hung = await startMockRouter({ hang: true });
        const healthy = await startMockRouter();
        try {
            const onError = vi.fn();
            const announcer = testAnnouncer({ routerUrls: [hung.url, healthy.url], timeoutMs: 100, onError });
            announcer.start();
            announcer.notifyChange();
            await waitUntil(() => healthy.puts.length >= 1 && onError.mock.calls.length >= 1);
            announcer.stop();
            expect(onError.mock.calls[0]![0]).toBe(hung.url);
        } finally {
            await hung.stop();
            await healthy.stop();
        }
    });

    it("notifyChange before start is inert, and stop cancels a pending debounce", async () => {
        const router = await startMockRouter();
        try {
            const announcer = testAnnouncer({ routerUrls: [router.url], debounceMs: 50 });
            announcer.notifyChange(); // not started — inert
            announcer.start();
            announcer.notifyChange();
            announcer.stop(); // cancels the armed debounce before it fires
            await new Promise((resolve) => setTimeout(resolve, 150));
            expect(router.puts).toHaveLength(0);
        } finally {
            await router.stop();
        }
    });
});

/**
 * ROOT CAUSE (issue #38): the announcer PUT its provider record UNSIGNED, on the premise that the
 * production router — pkc-http-router, the implementation every configured router is assumed to
 * run — read only `Payload.{ID, Addrs, Keys, AdvisoryTTL}`. That premise went stale when the
 * router added IPIP-0526 verification, on by default: four of a production seeder's six routers
 * answered 403 to every announce, so the seeder was absent from them and a browser querying only
 * those could not find it.
 * FIX: sign the record, and stamp the `Payload.Timestamp` the verifier also requires. These tests
 * check both against a faithful mirror of the router's verifier — including the trap the fix has
 * to avoid, that the signature covers the Payload bytes as they appear IN THE REQUEST BODY, not a
 * re-serialization of them.
 */
describe("signed provider records (IPIP-0526, as pkc-http-router verifies them)", () => {
    it("PUTs a record the router accepts, signed over the exact Payload bytes on the wire", async () => {
        const router = await startMockRouter();
        try {
            const onError = vi.fn();
            const announcer = testAnnouncer({ routerUrls: [router.url], onError });
            announcer.start();
            announcer.notifyChange();
            await waitUntil(() => router.puts.length >= 1);
            announcer.stop();

            const put = router.puts[0]!;
            // The router's own verdict — signature over sha256 of the raw payload bytes, key
            // recovered from Payload.ID, timestamp inside the replay bounds.
            expect(put.verification).toEqual({ valid: true });
            const provider = put.body.Providers[0]!;
            expect(provider.Signature).toMatch(/^m/); // multibase base64, the reference encoding
            expect(provider.Payload.ID).toBe(PEER.peerId);
            // What was signed is the byte range the router locates in the body, not a re-encode.
            expect(rawPayload(put.raw)).toBe(JSON.stringify(provider.Payload));
            // A 403 would have reached onError; an accepted record reaches nobody.
            expect(onError).not.toHaveBeenCalled();
        } finally {
            await router.stop();
        }
    });

    it("would fail verification if the payload were re-serialized — the bytes signed are the bytes sent", async () => {
        const router = await startMockRouter();
        try {
            const announcer = testAnnouncer({ routerUrls: [router.url] });
            announcer.start();
            announcer.notifyChange();
            await waitUntil(() => router.puts.length >= 1);
            announcer.stop();

            const put = router.puts[0]!;
            // Same record, same key order, only re-serialized with different spacing — which is
            // what an announcer that stringifies the enclosing object a second time would send.
            // The verifier must call that `invalid_signature`, or the test above proves nothing.
            const reserialized = JSON.stringify(JSON.parse(put.raw), null, 1);
            expect(verifyProvidersBody(reserialized).reason).toBe("invalid_signature");
            // And the body as actually sent still verifies, byte for byte.
            expect(verifyProvidersBody(put.raw).valid).toBe(true);
        } finally {
            await router.stop();
        }
    });

    it("stamps a fresh Timestamp on every announce (the router bounds staleness and skew)", async () => {
        const router = await startMockRouter();
        try {
            const announcer = testAnnouncer({ routerUrls: [router.url] });
            announcer.start();
            announcer.notifyChange();
            await waitUntil(() => router.puts.length >= 1);
            announcer.notifyChange();
            await waitUntil(() => router.puts.length >= 2);
            announcer.stop();

            const stamps = router.puts.map((put) => put.body.Providers[0]!.Payload.Timestamp!);
            for (const stamp of stamps) expect(Math.abs(Date.now() - stamp)).toBeLessThan(60_000);
            // Read per announce, not captured once: the debounce alone puts the ticks ms apart.
            expect(stamps[1]!).toBeGreaterThan(stamps[0]!);
            for (const put of router.puts) expect(put.verification.valid).toBe(true);
        } finally {
            await router.stop();
        }
    });

    it("an unsigned record is refused with 403 — the exact regression, against the same router", async () => {
        const router = await startMockRouter();
        try {
            // The body the announcer used to send, replayed verbatim.
            const unsigned = JSON.stringify({
                Providers: [{ Schema: "peer", Payload: { ID: PEER.peerId, Addrs: [PUBLIC_ADDR], Keys: [cidOf("bafyCriteria")] } }]
            });
            const res = await fetch(`${router.url.replace(/\/+$/, "")}/routing/v1/providers`, {
                method: "PUT",
                headers: { "content-type": "application/json" },
                body: unsigned
            });
            expect(res.status).toBe(403);
            expect(router.puts[0]!.verification.reason).toBe("missing_signature");
        } finally {
            await router.stop();
        }
    });

    it("a record naming another peer is refused: the verifying key comes from Payload.ID", async () => {
        const router = await startMockRouter();
        try {
            const announcer = testAnnouncer({ routerUrls: [router.url] });
            announcer.start();
            announcer.notifyChange();
            await waitUntil(() => router.puts.length >= 1);
            announcer.stop();
            const forged = router.puts[0]!.raw.replace(PEER.peerId, createTestPeer().peerId);
            expect(verifyProvidersBody(forged).reason).toBe("invalid_signature");
        } finally {
            await router.stop();
        }
    });

    it("finds the signing key where libp2p keeps it, and refuses to announce without one", () => {
        const { privateKey } = createTestPeer();
        const base = fakeLibp2p();
        // The running node's key lives on the component registry...
        expect(requireAnnounceKey(base)).toBe(base.components!.privateKey);
        // ...and a host that surfaces it directly is honoured without reaching into internals.
        // (Both keys are *omitted* rather than set to `undefined`: under
        // `exactOptionalPropertyTypes` an explicit undefined is not the same as an absent
        // property, and the announcer probes for absence.)
        const { components: _components, privateKey: _privateKey, ...keyless } = base;
        expect(requireAnnounceKey({ ...keyless, privateKey })).toBe(privateKey);
        // A node that can sign for nothing can only produce records every router rejects, so the
        // announcer refuses at construction instead of announcing hourly into a 403.
        expect(() => requireAnnounceKey(keyless)).toThrow(MissingPrivateKeyError);
        expect(() => testAnnouncer({ routerUrls: ["https://router.invalid"], libp2p: keyless })).toThrow(
            MissingPrivateKeyError
        );
    });
});

/**
 * The production router's `cleanAddrs` (pkc-http-router lib/utils.ts), mirrored faithfully:
 * strip the nodejs `::ffff:` prefix from the source IP; rewrite ONLY the exactly-unspecified
 * leading component of the matching family to the source IP and drop the other family's
 * unspecified addrs; then drop any addr whose leading IP does not equal the source IP (except
 * `p2p-circuit` addrs). The one production step skipped is the final private-IP drop — the real
 * router's own `NO_IP_VALIDATE` test mode skips it for the same reason we must: a loopback test
 * connection's observed source IP is itself private.
 */
function cleanAddrsMirror(addrs: string[], reqIp: string): string[] {
    if (reqIp.startsWith("::ffff:")) reqIp = reqIp.slice("::ffff:".length);
    if (net.isIP(reqIp) === 4) {
        addrs = addrs.filter((a) => !a.startsWith("/ip6/::")).map((a) => a.replace(/^\/ip4\/0\.0\.0\.0(\/|$)/, `/ip4/${reqIp}$1`));
    } else if (net.isIP(reqIp) === 6) {
        addrs = addrs.filter((a) => !a.startsWith("/ip4/0.0.0.0")).map((a) => a.replace(/^\/ip6\/::(\/|$)/, `/ip6/${reqIp}$1`));
    }
    return addrs.filter((addr) => {
        const ip = addr.match(/^\/ip(?:4|6)\/([^/]+)/)?.[1];
        if (ip === undefined) return true; // dns etc — the production router passes them through
        return ip === reqIp || addr.includes("p2p-circuit");
    });
}

/** A mock router that applies {@link cleanAddrsMirror} at PUT time, storing what production would store. */
async function startRewritingRouter(): Promise<{
    url: string;
    records: Array<{ sourceIp: string; addrs: string[]; id: string; keys: string[] }>;
    stop: () => Promise<void>;
}> {
    const records: Array<{ sourceIp: string; addrs: string[]; id: string; keys: string[] }> = [];
    const server = http.createServer((req, res) => {
        let raw = "";
        req.on("data", (d) => (raw += d));
        req.on("end", () => {
            const sourceIp = req.socket.remoteAddress ?? "";
            const body = JSON.parse(raw) as ReceivedPut["body"];
            for (const provider of body.Providers) {
                records.push({
                    sourceIp: sourceIp.startsWith("::ffff:") ? sourceIp.slice("::ffff:".length) : sourceIp,
                    addrs: cleanAddrsMirror(provider.Payload.Addrs, sourceIp),
                    id: provider.Payload.ID,
                    keys: provider.Payload.Keys
                });
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ProvideResults: [] }));
        });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    return {
        url: `http://127.0.0.1:${port}/`,
        records,
        stop: () =>
            new Promise<void>((resolve) => {
                server.closeAllConnections?.();
                server.close(() => resolve());
            })
    };
}

describe("end-to-end against the production router's cleanAddrs semantics", () => {
    it("a NAT'd node's synthesized sentinels become the PUT's actual source IP; no unspecified addr survives", async () => {
        const router = await startRewritingRouter();
        try {
            // Only private interface addrs (the new-plebbit shape: loopback + a bridge), both
            // families — the announcer must synthesize /ip4/0.0.0.0 + /ip6/:: sentinels itself.
            const announcer = testAnnouncer({
                routerUrls: [router.url],
                libp2p: fakeLibp2p([
                    `/ip4/127.0.0.1/tcp/4001/p2p/${PEER.peerId}`,
                    `/ip4/172.31.0.1/tcp/4001/p2p/${PEER.peerId}`,
                    `/ip6/fd00::1/tcp/4001/p2p/${PEER.peerId}`
                ]),
                keys: async () => [cidOf("bafyCriteria"), cidOf("bafyRoot")]
            });
            announcer.start();
            announcer.notifyChange();
            await waitUntil(() => router.records.length >= 1);
            announcer.stop();

            const record = router.records[0]!;
            // The stored record carries the request's ACTUAL source IP where the sentinel stood...
            expect(record.sourceIp).not.toBe("");
            expect(record.addrs).toEqual([`/ip4/${record.sourceIp}/tcp/4001`]);
            // ...the cross-family /ip6/:: sentinel was dropped by the router (the PUT came over v4)...
            expect(record.addrs.join()).not.toContain("::");
            // ...and nothing unspecified leaked into what the router stores.
            expect(record.addrs.some((a) => a.includes("0.0.0.0"))).toBe(false);
            expect(record.id).toBe(PEER.peerId);
            expect(record.keys).toEqual([cidOf("bafyCriteria"), cidOf("bafyRoot")]);
        } finally {
            await router.stop();
        }
    });

    it("a configured wildcard announce addr (kubo style) is rewritten the same way", async () => {
        const router = await startRewritingRouter();
        try {
            // addresses.announce = ['/ip4/0.0.0.0/tcp/4001'] makes getMultiaddrs() return the
            // wildcard verbatim — the pass-through path, no synthesis involved.
            const announcer = testAnnouncer({
                routerUrls: [router.url],
                libp2p: fakeLibp2p([`/ip4/0.0.0.0/tcp/4001/p2p/${PEER.peerId}`])
            });
            announcer.start();
            announcer.notifyChange();
            await waitUntil(() => router.records.length >= 1);
            announcer.stop();

            const record = router.records[0]!;
            expect(record.addrs).toEqual([`/ip4/${record.sourceIp}/tcp/4001`]);
            expect(record.addrs.some((a) => a.includes("0.0.0.0"))).toBe(false);
        } finally {
            await router.stop();
        }
    });
});

describe("makeAnnouncer (browser stub)", () => {
    it("is inert: start/notifyChange/stop never announce", async () => {
        const router = await startMockRouter();
        try {
            const announcer = makeBrowserAnnouncer({
                routerUrls: [router.url],
                libp2p: fakeLibp2p(),
                keys: async () => [cidOf("bafyCriteria")],
                debounceMs: 1,
                intervalMs: 5
            });
            announcer.start();
            announcer.notifyChange();
            await new Promise((resolve) => setTimeout(resolve, 100));
            announcer.stop();
            expect(router.puts).toHaveLength(0);
        } finally {
            await router.stop();
        }
    });
});
