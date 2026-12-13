import { describe, it, expect, vi, afterEach } from "vitest";
import {
    makeNameResolutionCache,
    makeNameResolverHealth,
    nameSpellingProblem,
    resolveNameThroughCache,
    NAME_RESOLUTION_MAX_AGE_SECONDS,
    NAME_RESOLVER_COOLDOWN_MS,
    providerLabel
} from "./name-resolution-cache.js";
import { AllNameResolversFailedError } from "../errors.js";
import { makeMemoryLruStorage } from "../storage/memory.js";
import { createLogger, type Logger } from "@pkcprotocol/pkc-logger";
import type { NameResolver } from "../chain/types.js";

const IDENTITY = { name: "memes.bso", resolverKey: "bso-viem", provider: "viem" };
const KEY = "0x" + "ab".repeat(32);

/** A resolver over a fixed name -> publicKey map, counting live `resolve` calls. */
function countingResolver(records: Record<string, string | undefined>) {
    let calls = 0;
    const resolver: NameResolver = {
        key: "bso-viem",
        provider: "viem",
        canResolve: ({ name }) => name.endsWith(".bso"),
        normalize: ({ name }) => name.toLowerCase(),
        resolve: async ({ name }) => {
            calls += 1;
            const publicKey = records[name];
            return publicKey === undefined ? undefined : { publicKey };
        }
    };
    return { resolver, calls: () => calls };
}

/** Any logger satisfies the resolver API; these tests assert on resolution, not on log output. */
const LOG = createLogger().child({ namespace: "pubsub-voting:name-resolver:bso-viem" });
const LOGS = () => LOG;

afterEach(() => vi.useRealTimers());

describe("makeNameResolutionCache (the pkc-js rule)", () => {
    it("serves a stored entry, keyed per (name, resolverKey, provider)", async () => {
        const cache = makeNameResolutionCache(makeMemoryLruStorage(10));
        await cache.set({ ...IDENTITY, publicKey: KEY });
        expect((await cache.get(IDENTITY))?.publicKey).toBe(KEY);
        // A different resolver identity is a different key — never served across resolvers.
        expect(await cache.get({ ...IDENTITY, resolverKey: "other" })).toBeUndefined();
        expect(await cache.get({ ...IDENTITY, provider: "other" })).toBeUndefined();
        expect(await cache.get({ ...IDENTITY, name: "other.bso" })).toBeUndefined();
    });

    it("maxAge 0 bypasses, maxAge N enforces freshness, undefined serves anything (RFC 9111 max-age)", async () => {
        vi.useFakeTimers();
        const cache = makeNameResolutionCache(makeMemoryLruStorage(10));
        await cache.set({ ...IDENTITY, publicKey: KEY });
        expect(await cache.get({ ...IDENTITY, maxAgeSeconds: 0 })).toBeUndefined();
        expect((await cache.get({ ...IDENTITY, maxAgeSeconds: 60 }))?.publicKey).toBe(KEY);
        vi.advanceTimersByTime(61_000);
        expect(await cache.get({ ...IDENTITY, maxAgeSeconds: 60 })).toBeUndefined(); // stale for this caller
        expect((await cache.get(IDENTITY))?.publicKey).toBe(KEY); // no threshold: still served
    });

    it("ignores a corrupt stored entry", async () => {
        const store = makeMemoryLruStorage(10);
        const cache = makeNameResolutionCache(store);
        await cache.set({ ...IDENTITY, publicKey: KEY });
        const [key] = await store.keys();
        await store.setItem(key!, { junk: true }); // overwrite the real key with a non-entry shape
        expect(await cache.get(IDENTITY)).toBeUndefined();
    });
});

describe("resolveNameThroughCache", () => {
    it("resolves live once, then serves the cache within the max-age", async () => {
        const cache = makeNameResolutionCache(makeMemoryLruStorage(10));
        const { resolver, calls } = countingResolver({ "memes.bso": KEY });
        expect(await resolveNameThroughCache({ resolvers: [resolver], name: "memes.bso", cache, logs: LOGS })).toEqual({ publicKey: KEY });
        expect(await resolveNameThroughCache({ resolvers: [resolver], name: "memes.bso", cache, logs: LOGS })).toEqual({ publicKey: KEY });
        expect(calls()).toBe(1);
    });

    it("re-resolves once the entry outages the max-age (a re-point is honored within the hour)", async () => {
        vi.useFakeTimers();
        const cache = makeNameResolutionCache(makeMemoryLruStorage(10));
        const records: Record<string, string> = { "memes.bso": KEY };
        const { resolver, calls } = countingResolver(records);
        await resolveNameThroughCache({ resolvers: [resolver], name: "memes.bso", cache, logs: LOGS });
        records["memes.bso"] = "0x" + "cd".repeat(32); // the name re-points
        vi.advanceTimersByTime((NAME_RESOLUTION_MAX_AGE_SECONDS + 1) * 1000);
        const record = await resolveNameThroughCache({ resolvers: [resolver], name: "memes.bso", cache, logs: LOGS });
        expect(record?.publicKey).toBe("0x" + "cd".repeat(32));
        expect(calls()).toBe(2);
    });

    it("never caches a failed resolution (the caller retries live)", async () => {
        const cache = makeNameResolutionCache(makeMemoryLruStorage(10));
        const { resolver, calls } = countingResolver({ "ghost.bso": undefined });
        expect(await resolveNameThroughCache({ resolvers: [resolver], name: "ghost.bso", cache, logs: LOGS })).toBeUndefined();
        expect(await resolveNameThroughCache({ resolvers: [resolver], name: "ghost.bso", cache, logs: LOGS })).toBeUndefined();
        expect(calls()).toBe(2);
    });

    it("resolves live every time with no cache (prior behaviour)", async () => {
        const { resolver, calls } = countingResolver({ "memes.bso": KEY });
        await resolveNameThroughCache({ resolvers: [resolver], name: "memes.bso", cache: undefined, logs: LOGS });
        await resolveNameThroughCache({ resolvers: [resolver], name: "memes.bso", cache: undefined, logs: LOGS });
        expect(calls()).toBe(2);
    });

    // Issue #73: @bitsocial/bso-resolver >= 0.1.0 (and pkc-js's `NameResolverInterface`) REQUIRE
    // a `log` on `resolve` and throw a TypeError without one, so a library that passes none
    // fails every name it resolves. This fake reproduces that contract exactly.
    it("hands the resolver a logger (a resolver that requires `log` resolves)", async () => {
        const seen: Logger[] = [];
        const resolver: NameResolver = {
            key: "bso-viem",
            provider: "viem",
            canResolve: ({ name }) => name.endsWith(".bso"),
            normalize: ({ name }) => name.toLowerCase(),
            resolve: async ({ log }) => {
                const given: unknown = log;
                if (!given || (typeof given !== "object" && typeof given !== "function")) {
                    throw new TypeError('resolve(): "log" is required');
                }
                seen.push(log);
                return { publicKey: KEY };
            }
        };
        const log = createLogger().child({ namespace: "pubsub-voting:name-resolver:bso-viem" });
        expect(await resolveNameThroughCache({ resolvers: [resolver], name: "memes.bso", cache: undefined, logs: () => log })).toEqual({ publicKey: KEY });
        expect(seen).toEqual([log]);
    });
});

/** One resolver per RPC URL, keyed `bso-<url>` as bitsocial-cli's `createBsoResolvers` builds them. */
function providerResolver(provider: string, answer: () => string | undefined | Error) {
    let calls = 0;
    const resolver: NameResolver = {
        key: `bso-${provider}`,
        provider,
        canResolve: ({ name }) => name.endsWith(".bso"),
        normalize: ({ name }) => name.toLowerCase(),
        resolve: async () => {
            calls += 1;
            const value = answer();
            if (value instanceof Error) throw value;
            return value === undefined ? undefined : { publicKey: value };
        }
    };
    return { resolver, calls: () => calls };
}

// Issue #76: several resolvers for one TLD are a redundant set, not "the first one, forever".
describe("resolveNameThroughCache over several resolvers", () => {
    const OTHER = "0x" + "cd".repeat(32);

    it("fails over to the next resolver when one throws, and caches under the one that answered", async () => {
        const cache = makeNameResolutionCache(makeMemoryLruStorage(10));
        const down = providerResolver("https://a.example", () => new Error("rate limit"));
        const up = providerResolver("https://b.example", () => KEY);
        const resolvers = [down.resolver, up.resolver];
        expect(await resolveNameThroughCache({ resolvers, name: "memes.bso", cache, logs: LOGS })).toEqual({ publicKey: KEY });
        expect([down.calls(), up.calls()]).toEqual([1, 1]);
        expect(await cache.get({ name: "memes.bso", resolverKey: "bso-https://b.example", provider: "https://b.example" })).toBeDefined();
        expect(await cache.get({ name: "memes.bso", resolverKey: "bso-https://a.example", provider: "https://a.example" })).toBeUndefined();
    });

    it("serves a fresh cached answer from ANY resolver before touching the network", async () => {
        const cache = makeNameResolutionCache(makeMemoryLruStorage(10));
        const down = providerResolver("https://a.example", () => new Error("rate limit"));
        const up = providerResolver("https://b.example", () => KEY);
        const resolvers = [down.resolver, up.resolver];
        await resolveNameThroughCache({ resolvers, name: "memes.bso", cache, logs: LOGS });
        // The answer is cached under the SECOND resolver; the first must not be asked again.
        expect(await resolveNameThroughCache({ resolvers, name: "memes.bso", cache, logs: LOGS })).toEqual({ publicKey: KEY });
        expect([down.calls(), up.calls()]).toEqual([1, 1]);
    });

    it("takes the first ANSWER as final: a record, or no record, never asks the next resolver", async () => {
        const first = providerResolver("https://a.example", () => KEY);
        const second = providerResolver("https://b.example", () => OTHER);
        const resolvers = [first.resolver, second.resolver];
        expect(await resolveNameThroughCache({ resolvers, name: "memes.bso", cache: undefined, logs: LOGS })).toEqual({ publicKey: KEY });
        expect(second.calls()).toBe(0);

        const empty = providerResolver("https://a.example", () => undefined);
        const has = providerResolver("https://b.example", () => KEY);
        expect(
            await resolveNameThroughCache({ resolvers: [empty.resolver, has.resolver], name: "ghost.bso", cache: undefined, logs: LOGS })
        ).toBeUndefined();
        expect(has.calls()).toBe(0);
    });

    it("skips a resolver that cannot handle the name", async () => {
        const eth: NameResolver = {
            key: "eth",
            provider: "https://a.example",
            canResolve: ({ name }) => name.endsWith(".eth"),
            normalize: ({ name }) => name.toLowerCase(),
            resolve: async () => {
                throw new Error("must not be asked");
            }
        };
        const bso = providerResolver("https://b.example", () => KEY);
        expect(await resolveNameThroughCache({ resolvers: [eth, bso.resolver], name: "memes.bso", cache: undefined, logs: LOGS })).toEqual({
            publicKey: KEY
        });
    });

    it("throws ONE short AllNameResolversFailedError carrying every resolver's original error, keyed by resolver key", async () => {
        const dump = "RPC Request failed.\n" + "x".repeat(4000); // viem's request dump
        const errA = new Error(dump);
        const errB = new Error("fetch failed", { cause: new Error("ECONNRESET") });
        const a = providerResolver("https://a.example", () => errA);
        const b = providerResolver("https://b.example", () => errB);
        const failure: unknown = await resolveNameThroughCache({
            resolvers: [a.resolver, b.resolver],
            name: "memes.bso",
            cache: undefined,
            logs: LOGS
        }).catch((e: unknown) => e);
        expect(failure).toBeInstanceOf(AllNameResolversFailedError);
        const error = failure as AllNameResolversFailedError;
        expect(error.message).toContain('All 2 name resolvers failed for community name "memes.bso"');
        expect(error.message.length).toBeLessThan(200); // never the providers' dumps
        expect(error.details.name).toBe("memes.bso");
        expect(Object.keys(error.details.resolverErrors)).toEqual(["bso-https://a.example", "bso-https://b.example"]);
        // The ORIGINAL thrown objects — full message, stack and cause chain intact.
        expect(error.details.resolverErrors["bso-https://a.example"]).toEqual({ provider: "https://a.example", index: 0, error: errA });
        expect(error.details.resolverErrors["bso-https://b.example"]?.error).toBe(errB);
    });

    it("reports the resolver key as the host set it, and the provider reduced to its origin", async () => {
        const log = createLogger().child({ namespace: "pubsub-voting:name-resolver:keyed" });
        const trace = vi.spyOn(log, "trace");
        const base = providerResolver("https://user:SECRET-B@rpc.example:8545/v3/SECRET-A?apikey=SECRET-C", () => new Error("rate limit"));
        const resolver: NameResolver = { ...base.resolver, key: "bso-infura" };
        const failure: unknown = await resolveNameThroughCache({ resolvers: [resolver], name: "memes.bso", cache: undefined, logs: () => log }).catch(
            (e: unknown) => e
        );
        const error = failure as AllNameResolversFailedError;
        expect(error.details.resolverErrors["bso-infura"]?.provider).toBe("https://rpc.example:8545");
        expect(JSON.stringify(trace.mock.calls.map(([line]) => line))).not.toContain("SECRET");
        expect(providerLabel("viem")).toBe("viem"); // a provider that is not a URL is its own label
    });

    it("keeps resolvers that share a key apart by their position in the host's list, and counts every one", async () => {
        const dup = (provider: string): NameResolver => ({ ...providerResolver(provider, () => new Error("down")).resolver, key: "bso-viem" });
        const other = providerResolver("https://other.example", () => new Error("down"));
        const failure: unknown = await resolveNameThroughCache({
            resolvers: [dup("https://a.example"), other.resolver, dup("https://b.example")],
            name: "memes.bso",
            cache: undefined,
            logs: LOGS
        }).catch((e: unknown) => e);
        const error = failure as AllNameResolversFailedError;
        expect(Object.keys(error.details.resolverErrors)).toEqual(["bso-viem#0", "bso-https://other.example", "bso-viem#2"]);
        expect(error.details.resolverErrors["bso-viem#2"]).toMatchObject({ provider: "https://b.example", index: 2 });
        expect(error.message).toContain("All 3 name resolvers failed"); // none collapsed away
    });

    it("never drops a resolver whose cool-down expires while the order is being computed", () => {
        vi.useFakeTimers();
        const health = makeNameResolverHealth();
        const a = providerResolver("https://a.example", () => KEY).resolver;
        health.markFailed(a);
        vi.advanceTimersByTime(NAME_RESOLVER_COOLDOWN_MS - 1);
        // The clock crosses the cool-down boundary between two reads: 1 ms per Date.now() call.
        const realNow = Date.now.bind(Date);
        let reads = 0;
        const spy = vi.spyOn(Date, "now").mockImplementation(() => realNow() + reads++);
        expect(health.order([a])).toEqual([a]);
        spy.mockRestore();
    });

    it("logs a single resolver's failure at trace level to THAT resolver's logger", async () => {
        const failingLog = createLogger().child({ namespace: "pubsub-voting:name-resolver:failing" });
        const trace = vi.spyOn(failingLog, "trace");
        const down = providerResolver("https://a.example", () => new Error("rate limit"));
        const up = providerResolver("https://b.example", () => KEY);
        await resolveNameThroughCache({
            resolvers: [down.resolver, up.resolver],
            name: "memes.bso",
            cache: undefined,
            logs: (r) => (r === down.resolver ? failingLog : LOG)
        });
        expect(trace).toHaveBeenCalledTimes(1);
    });

    it("tries a resolver that just threw LAST for the cool-down, then restores the host's order", async () => {
        vi.useFakeTimers();
        const health = makeNameResolverHealth();
        let aDown = true;
        const a = providerResolver("https://a.example", () => (aDown ? new Error("rate limit") : KEY));
        const b = providerResolver("https://b.example", () => KEY);
        const ask = (name: string) => resolveNameThroughCache({ resolvers: [a.resolver, b.resolver], name, cache: undefined, logs: LOGS, health });

        await ask("one.bso"); // a throws, b answers
        expect([a.calls(), b.calls()]).toEqual([1, 1]);
        await ask("two.bso"); // a is cooling: b is asked first and answers, a is not hit
        expect([a.calls(), b.calls()]).toEqual([1, 2]);

        aDown = false;
        vi.advanceTimersByTime(NAME_RESOLVER_COOLDOWN_MS + 1);
        await ask("three.bso"); // cool-down over: the host's preferred resolver is first again
        expect([a.calls(), b.calls()]).toEqual([2, 2]);
    });

    it("keeps a resolver cooling when an answer to a request sent BEFORE its failure arrives late", async () => {
        vi.useFakeTimers();
        const health = makeNameResolverHealth();
        // A: the first call hangs until released, the second is rate-limited, later ones would answer.
        let release: (() => void) | undefined;
        let aCalls = 0;
        const a: NameResolver = {
            key: "bso-https://a.example",
            provider: "https://a.example",
            canResolve: () => true,
            normalize: ({ name }) => name.toLowerCase(),
            resolve: async () => {
                aCalls += 1;
                if (aCalls === 1) await new Promise<void>((resolve) => (release = resolve));
                else if (aCalls === 2) throw new Error("rate limit");
                return { publicKey: KEY };
            }
        };
        const b = providerResolver("https://b.example", () => KEY);
        const ask = (name: string) => resolveNameThroughCache({ resolvers: [a, b.resolver], name, cache: undefined, logs: LOGS, health });

        const slow = ask("one.bso"); // sent to A, still in flight
        vi.advanceTimersByTime(10);
        await ask("two.bso"); // A is rate-limited AFTER the first request was sent; B answers
        release?.(); // the first request's answer arrives late
        await slow;

        await ask("three.bso"); // A must still be cooling: B is asked first, A is not hit
        expect(aCalls).toBe(2);
        expect(b.calls()).toBe(2);
    });

    it("still asks a cooling resolver when every other one fails", async () => {
        const health = makeNameResolverHealth();
        let aDown = true;
        const a = providerResolver("https://a.example", () => (aDown ? new Error("rate limit") : KEY));
        const b = providerResolver("https://b.example", () => new Error("down"));
        const resolvers = [a.resolver, b.resolver];
        await expect(resolveNameThroughCache({ resolvers, name: "memes.bso", cache: undefined, logs: LOGS, health })).rejects.toBeInstanceOf(
            AllNameResolversFailedError
        );
        aDown = false; // both cooling now; a recovered
        expect(await resolveNameThroughCache({ resolvers, name: "memes.bso", cache: undefined, logs: LOGS, health })).toEqual({ publicKey: KEY });
    });
});

// Issue #81: bso-resolver >= 0.3.0 THROWS from `resolve` for a name that is not its own
// normalized spelling, and a throw reads as an outage — so the spelling is checked first.
describe("nameSpellingProblem", () => {
    const at = (over: Partial<NameResolver> = {}): NameResolver => ({
        key: "bso",
        provider: "test",
        canResolve: ({ name }) => name.endsWith(".bso"),
        normalize: ({ name }) => name.toLowerCase(),
        resolve: async () => undefined,
        ...over
    });

    it("is undefined for a name every capable resolver accepts as written", () => {
        expect(nameSpellingProblem({ resolvers: [at(), at()], name: "memes.bso" })).toBeUndefined();
    });

    it("names the normalized spelling when the name is not in normalized form", () => {
        expect(nameSpellingProblem({ resolvers: [at()], name: "Memes.bso" })).toBe(
            'community name "Memes.bso" is not in normalized form (normalized: "memes.bso")'
        );
    });

    it("says the name has no valid spelling when normalize throws", () => {
        const resolver = at({
            normalize: () => {
                throw new Error("disallowed character");
            }
        });
        expect(nameSpellingProblem({ resolvers: [resolver], name: "me\u200bmes.bso" })).toBe(
            'community name "me\u200bmes.bso" has no normalized form'
        );
    });

    it("consults only the resolvers that handle the name, and any one of them can refuse it", () => {
        const eth = at({ canResolve: ({ name }) => name.endsWith(".eth"), normalize: () => "refuses.eth" });
        expect(nameSpellingProblem({ resolvers: [eth, at()], name: "memes.bso" })).toBeUndefined();
        const strict = at({ normalize: ({ name }) => name.replace("-", "") });
        expect(nameSpellingProblem({ resolvers: [at(), strict], name: "my-memes.bso" })).toContain("not in normalized form");
    });
});
