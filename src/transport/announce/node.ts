import { delegatedRoutingV1HttpApiClient } from "@pkcprotocol/delegated-routing-v1-http-api-client";
import { defaultLogger } from "@libp2p/logger";
import { CID } from "multiformats/cid";
import { requireAnnounceKey } from "./signer.js";
import type { Announcer, AnnouncerLibp2p, AnnouncerOptions } from "./types.js";

/**
 * The Node provider-record announcer (see types.ts for the seam rationale, and DESIGN.md
 * "Deferred pkc-js work", provider-record announces). This module owns WHEN to announce and WHICH
 * CIDs; the records themselves are built, signed and sent by `putProviders()` of
 * `@pkcprotocol/delegated-routing-v1-http-api-client`, the same code pkc-js hosts announce with. It
 * sends what Kubo sends: `PUT /routing/v1/providers/` with one `bitswap` record of at most 100 CIDs
 * per request, signed over the exact payload bytes (IPIP-0526). The production router verifies by
 * default and refuses an unsigned record with a 403 (issue #38).
 *
 * Addresses, also chosen there: public and DNS addrs plus exactly-unspecified ones (`0.0.0.0`/`::`),
 * which the production router rewrites to the PUT's observed source IP (`cleanAddrs`, how kubo's
 * announces work). When none of those exist, the node's interface addrs with the IP swapped for the
 * unspecified one, because libp2p never reports a wildcard itself: a wildcard listen is expanded to
 * concrete interface addrs, and a PUBLIC interface addr is withheld from `getMultiaddrs()` until
 * AutoNAT confirms it, which a seeder with no inbound peers yet can never pass (the announce is
 * what brings the first peer). So the zero-config seeder, whether NAT'd, Docker-bridged, or a bare
 * public-IP host without AutoNAT, gets the IP the router can actually see.
 *
 * Ticks: the debounced change trigger ({@link Announcer.notifyChange} — contest joins, checkpoint
 * root changes, `self:peer:update` address changes) plus an hourly re-announce (pkc-js's
 * `providePubsubTopicRoutingCidsIfNeeded` cadence; the production router's record TTL is 24h, so
 * hourly has a 24× margin). Best-effort per router: a failing or slow router is reported through
 * `onError` and never throws into the voter; there is no retry — the next tick covers it.
 */

/** Hourly re-announce — pkc-js's `providePubsubTopicRoutingCidsIfNeeded` cadence, ≪ the 24h TTL. */
export const ANNOUNCE_INTERVAL_MS = 3_600_000;
/**
 * Change-coalescing window: a gossip burst re-dirties the checkpoint per accepted bundle and a
 * directory join fires once per contest, so the first trigger arms one timer and the burst rides
 * it — bounding announces to one per window while a hot topic churns.
 */
export const ANNOUNCE_DEBOUNCE_MS = 10_000;
/** Deadline of each PUT — same order as the cold-join router lookup deadline. */
export const ANNOUNCE_ROUTER_TIMEOUT_MS = 10_000;

/**
 * Whether the node listens on anything but loopback. A loopback-only node deliberately is not
 * reachable on any interface, so it announces nothing (the client would announce its loopback addrs,
 * which the production router drops).
 */
function listensBeyondLoopback(libp2p: AnnouncerLibp2p): boolean {
    return libp2p.getMultiaddrs().some((addr) => {
        const [, proto, value] = addr.toString().split("/");
        if (proto === "ip4") return value?.split(".")[0] !== "127";
        if (proto === "ip6") return value !== "::1";
        return proto === "dns4" || proto === "dns6" || proto === "dnsaddr" || proto === "dns";
    });
}

/** Build the Node announcer. The browser build never sees this file (package.json `browser` remap). */
export function makeAnnouncer(options: AnnouncerOptions): Announcer {
    const intervalMs = options.intervalMs ?? ANNOUNCE_INTERVAL_MS;
    const debounceMs = options.debounceMs ?? ANNOUNCE_DEBOUNCE_MS;
    const timeoutMs = options.timeoutMs ?? ANNOUNCE_ROUTER_TIMEOUT_MS;
    // Resolved once, at construction: a node that cannot sign for its own peer id can only
    // produce records the routers reject, so that is a config error to raise now, not an
    // announce to make hourly and have refused (see MissingPrivateKeyError).
    const privateKey = requireAnnounceKey(options.libp2p);
    // Never stopped with the announcer: start() after stop() is normal here (the last topic left, then
    // a new one joined), and a stopped client cannot make requests again
    // (pkcprotocol/helia-delegated-routing-v1-http-api#2). It holds no resources between requests.
    const routers = options.routerUrls.map((url) => ({
        url,
        client: delegatedRoutingV1HttpApiClient({ url: url.replace(/\/*$/, "/"), timeout: timeoutMs })({
            logger: defaultLogger(),
            privateKey,
            // read for every request, so a record never carries stale addresses
            addressManager: { getAddresses: () => options.libp2p.getMultiaddrs() }
        })
    }));

    let started = false;
    let intervalTimer: ReturnType<typeof setInterval> | undefined;
    let debounceTimer: ReturnType<typeof setTimeout> | undefined;
    /** True while one announce runs; a trigger landing mid-run re-runs once after (never overlaps). */
    let running = false;
    let rerun = false;

    const announceNow = async (): Promise<void> => {
        if (running) {
            rerun = true;
            return;
        }
        running = true;
        try {
            do {
                rerun = false;
                const keys = await options.keys();
                if (keys.length === 0 || !listensBeyondLoopback(options.libp2p)) continue;
                const cids = keys.map((key) => CID.parse(key));
                await Promise.all(
                    routers.map(async ({ url, client }) => {
                        try {
                            await client.putProviders(cids);
                        } catch (error) {
                            options.onError?.(url, error);
                        }
                    })
                );
            } while (rerun);
        } finally {
            running = false;
        }
    };

    const notifyChange = (): void => {
        if (!started || debounceTimer !== undefined) return;
        debounceTimer = setTimeout(() => {
            debounceTimer = undefined;
            void announceNow();
        }, debounceMs);
        (debounceTimer as { unref?: () => void }).unref?.();
    };

    const onAddressChange = (): void => notifyChange();

    return {
        start() {
            if (started) return;
            started = true;
            options.libp2p.addEventListener("self:peer:update", onAddressChange);
            intervalTimer = setInterval(() => void announceNow(), intervalMs);
            (intervalTimer as { unref?: () => void }).unref?.();
        },
        stop() {
            if (!started) return;
            started = false;
            options.libp2p.removeEventListener("self:peer:update", onAddressChange);
            if (intervalTimer !== undefined) clearInterval(intervalTimer);
            intervalTimer = undefined;
            if (debounceTimer !== undefined) clearTimeout(debounceTimer);
            debounceTimer = undefined;
        },
        notifyChange
    };
}
