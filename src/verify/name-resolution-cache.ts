import { sha256, stringToHex } from "viem";
import { createLogger, type Logger } from "@pkcprotocol/pkc-logger";
import type { NameResolver } from "../chain/types.js";
import type { LruStorage } from "../storage/types.js";
import { AllNameResolversFailedError, type ResolverErrors } from "../errors.js";

/**
 * Persistent cache of community-name resolutions, a port of pkc-js's `NameResolutionCache`
 * (clients/name-resolution-cache.ts) — the SAME rule, so a host reasons about one caching
 * policy across both libraries:
 *
 *   - LRU-bounded persistent store, no stored TTL: an entry lives until evicted.
 *   - Freshness is a per-CALL max-age, modeled on HTTP `Cache-Control: max-age` (RFC 9111
 *     §5.2.1.1): `maxAgeSeconds: 0` bypasses the cache, `N` serves an entry only while
 *     `Date.now() - resolvedAtMs <= N * 1000`, `undefined` serves whatever is cached.
 *   - Only SUCCESSFUL resolutions are stored; a name that fails to resolve is retried by the
 *     caller, never negatively cached. No stale-while-revalidate.
 *   - Keyed `{name}::{resolverKey}::{sha256(provider)}` — per resolver identity, because two
 *     resolvers (or providers) may legitimately disagree during a migration.
 *
 * This cache exists because the host's own pkc-js instance caches at ITS call sites, not
 * inside the injected resolver — so without this layer every verify here pays a live
 * registry read that pkc-js would have served from cache.
 */
export interface NameResolutionCacheEntry {
    publicKey: string;
    resolverKey: string;
    provider: string;
    resolvedAtMs: number;
}

export interface NameResolutionCache {
    get(args: {
        name: string;
        resolverKey: string;
        provider: string;
        maxAgeSeconds?: number;
    }): Promise<NameResolutionCacheEntry | undefined>;
    set(args: { name: string; resolverKey: string; provider: string; publicKey: string }): Promise<void>;
}

/**
 * The verify pipeline's freshness bound, matching pkc-js's background resolution call site
 * (`cache: { maxAge: 3600 }`): a re-pointed name is honored here within at most one hour.
 * Names gate vote validity, so this is the staleness ceiling a community re-point can see.
 */
export const NAME_RESOLUTION_MAX_AGE_SECONDS = 3600;

const keyFor = (args: { name: string; resolverKey: string; provider: string }): string =>
    `${args.name}::${args.resolverKey}::${sha256(stringToHex(args.provider))}`;

export function makeNameResolutionCache(store: LruStorage): NameResolutionCache {
    return {
        async get(args) {
            if (args.maxAgeSeconds === 0) return undefined;
            let entry: unknown;
            try {
                entry = await store.getItem(keyFor(args));
            } catch {
                return undefined; // a broken cache read degrades to a live resolution, never a failure
            }
            if (
                entry === null ||
                typeof entry !== "object" ||
                typeof (entry as NameResolutionCacheEntry).publicKey !== "string" ||
                typeof (entry as NameResolutionCacheEntry).resolvedAtMs !== "number"
            ) {
                return undefined;
            }
            const cached = entry as NameResolutionCacheEntry;
            if (typeof args.maxAgeSeconds === "number" && Date.now() - cached.resolvedAtMs > args.maxAgeSeconds * 1000) {
                return undefined;
            }
            return cached;
        },
        async set(args) {
            const entry: NameResolutionCacheEntry = {
                publicKey: args.publicKey,
                resolverKey: args.resolverKey,
                provider: args.provider,
                resolvedAtMs: Date.now()
            };
            try {
                await store.setItem(keyFor(args), entry);
            } catch {
                // a failed cache write costs a future re-resolution, never a wrong answer
            }
        }
    };
}

/** Hands out the logger a resolver's calls report to — one stable child per resolver `key`. */
export type NameResolverLogs = (resolver: NameResolver) => Logger;

/** The namespace every line of this library sits under (mirrors pkc-js's `pkc-js:…`). */
export const LOG_NAMESPACE = "pubsub-voting";

/**
 * Build the per-resolver loggers under `log` (the voter's `pubsub-voting` logger): each resolver
 * gets the child `name-resolver:<key>`, the same scheme pkc-js uses, so a host filtering on
 * `name-resolver:bso-viem` sees both libraries' registry traffic. Children are created once
 * per key and reused. With no `log` (unit tests, a verifier built outside a voter) the loggers
 * hang off a private root — a resolver is ALWAYS handed a logger, because
 * `@bitsocial/bso-resolver` >= 0.1.0 throws without one (issue #73).
 */
export function makeNameResolverLogs(log?: Logger): NameResolverLogs {
    const parent = log ?? createLogger().child({ namespace: LOG_NAMESPACE });
    const children = new Map<string, Logger>();
    return (resolver) => {
        let child = children.get(resolver.key);
        if (!child) {
            child = parent.child({ namespace: `name-resolver:${resolver.key}` });
            children.set(resolver.key, child);
        }
        return child;
    };
}

/**
 * How long a resolver that threw is tried LAST instead of in its configured position. Long
 * enough that a rate-limited provider stops being hit first by every uncached name, short
 * enough that the host's preferred order comes back by itself once the provider recovers.
 */
export const NAME_RESOLVER_COOLDOWN_MS = 60_000;

/**
 * Which resolvers recently threw — one per voter, in memory only, keyed by resolver INSTANCE
 * (never by `key`, which the host chooses and nothing enforces as unique). It only ever REORDERS: a cooling resolver is
 * still asked when every other one failed, so a cool-down can never turn a reachable registry
 * into an unreachable one.
 */
export interface NameResolverHealth {
    markFailed(resolver: NameResolver): void;
    markAnswered(resolver: NameResolver): void;
    /** `resolvers` with the cooling ones moved to the back; relative order otherwise kept. */
    order(resolvers: readonly NameResolver[]): NameResolver[];
}

export function makeNameResolverHealth(): NameResolverHealth {
    const failedAtMs = new WeakMap<NameResolver, number>();
    return {
        markFailed: (resolver) => void failedAtMs.set(resolver, Date.now()),
        markAnswered: (resolver) => void failedAtMs.delete(resolver),
        order: (resolvers) => {
            // ONE clock read and ONE pass: classifying twice let a cool-down expiring between the
            // two reads drop a resolver from both halves, i.e. from the lookup altogether.
            const now = Date.now();
            const healthy: NameResolver[] = [];
            const cooling: NameResolver[] = [];
            for (const resolver of resolvers) {
                const at = failedAtMs.get(resolver);
                (at !== undefined && now - at < NAME_RESOLVER_COOLDOWN_MS ? cooling : healthy).push(resolver);
            }
            return [...healthy, ...cooling];
        }
    };
}

/**
 * How a resolver is NAMED in anything a host may log: its `provider` reduced to scheme + host
 * (+ port). For `@bitsocial/bso-resolver` the provider is the raw RPC URL, whose path or query
 * commonly embeds an API key (`https://mainnet.infura.io/v3/<KEY>`), and the resolver itself
 * redacts it in its own logs — so the full string must never become an error key or a log
 * line here. A provider that is not a URL (a label such as "viem") is used as it is.
 */
export function providerLabel(provider: string): string {
    try {
        const url = new URL(provider);
        return url.host ? `${url.protocol}//${url.host}` : provider;
    } catch {
        return provider;
    }
}

/**
 * `text` with every URL in it reduced by {@link providerLabel}. A resolver's `key` is the
 * host's to choose, and the common choice embeds the provider URL (bitsocial-cli's
 * `createBsoResolvers` uses `bso-<provider URL>`) — so a key is as sensitive as the provider.
 */
export const redactUrls = (text: string): string => text.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"']+/gi, (url) => providerLabel(url));

/** True when at least one resolver handles `name` — the precondition of {@link resolveNameThroughCache}. */
export const canResolveName = (resolvers: readonly NameResolver[], name: string): boolean => resolvers.some((r) => r.canResolve({ name }));

/**
 * The library's single resolution path (inline forward-gate, background verifier AND publish
 * preflight). The configured resolvers that handle `name` are a REDUNDANT set (issue #76):
 *
 *   1. A fresh cached answer from ANY of them (within {@link NAME_RESOLUTION_MAX_AGE_SECONDS})
 *      is served before the network is touched — the cache is keyed per resolver, so an answer
 *      obtained through the second resolver must not send the next lookup back to the first.
 *   2. Otherwise they are asked ONE AT A TIME, in the host's order (recently failed ones last,
 *      see {@link NameResolverHealth}) — sequential like pkc-js's `_resolveViaNameResolvers`,
 *      never a race: a race multiplies load on the very endpoints whose rate limit is the usual
 *      failure, and lets the fastest provider rather than the host's preferred one decide vote
 *      validity.
 *   3. The FIRST ANSWER IS FINAL — a record or `undefined` (no record; returned uncached, the
 *      pkc-js rule). Only a THROW moves on to the next resolver. (pkc-js keeps asking on "no
 *      record"; here that would cost one uncached read per resolver for every junk name on the
 *      gossip gate — see DESIGN.md "Redundant name resolvers".)
 *   4. Every resolver threw ⇒ {@link AllNameResolversFailedError}, carrying each one's error.
 *
 * Callers check {@link canResolveName} first: "no resolver handles this name" is their verdict
 * to word, and it must never be confused with either outcome above.
 */
export async function resolveNameThroughCache(opts: {
    resolvers: readonly NameResolver[];
    name: string;
    cache: NameResolutionCache | undefined;
    /** The per-resolver loggers (see {@link makeNameResolverLogs}); `resolve` requires one. */
    logs: NameResolverLogs;
    /** The voter's cool-down memory; omitted ⇒ plain configured order (unit tests). */
    health?: NameResolverHealth | undefined;
}): Promise<{ publicKey: string } | undefined> {
    const { name, cache, logs, health } = opts;
    const capable = opts.resolvers.filter((r) => r.canResolve({ name }));
    if (capable.length === 0) throw new Error(`resolveNameThroughCache: no resolver handles "${name}" (check canResolveName first)`);

    if (cache) {
        for (const resolver of capable) {
            const cached = await cache.get({
                name,
                resolverKey: resolver.key,
                provider: resolver.provider,
                maxAgeSeconds: NAME_RESOLUTION_MAX_AGE_SECONDS
            });
            if (cached) return { publicKey: cached.publicKey };
        }
    }

    // A resolver's `key` is meant to be unique but is the host's to choose and may embed the
    // full provider URL, so it cannot be the map key. What tells two resolvers on one origin
    // apart is their position in the host's list: a shared label gets `#<index>`.
    const labelCounts = new Map<string, number>();
    for (const r of capable) labelCounts.set(providerLabel(r.provider), (labelCounts.get(providerLabel(r.provider)) ?? 0) + 1);
    const labelOf = (resolver: NameResolver): string => {
        const label = providerLabel(resolver.provider);
        return (labelCounts.get(label) ?? 0) > 1 ? `${label}#${opts.resolvers.indexOf(resolver)}` : label;
    };

    const resolverErrors: ResolverErrors = {};
    for (const resolver of health ? health.order(capable) : capable) {
        const log = logs(resolver);
        let record: { publicKey: string } | undefined;
        try {
            record = await resolver.resolve({ name, log });
        } catch (error) {
            health?.markFailed(resolver);
            const resolverKey = redactUrls(resolver.key);
            resolverErrors[labelOf(resolver)] = { resolverKey, index: opts.resolvers.indexOf(resolver), error };
            log.trace(`resolver ${resolverKey} (${labelOf(resolver)}) failed for ${name}, trying the next one`, error);
            continue;
        }
        health?.markAnswered(resolver);
        if (record && cache) await cache.set({ name, resolverKey: resolver.key, provider: resolver.provider, publicKey: record.publicKey });
        return record;
    }
    throw new AllNameResolversFailedError(name, resolverErrors);
}
