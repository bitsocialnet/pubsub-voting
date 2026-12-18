import type { PrivateKey } from "@libp2p/interface";
import { MissingPrivateKeyError } from "../../errors.js";
import type { AnnouncerLibp2p } from "./types.js";

/**
 * Find the injected node's signing key: provider records are signed with it (IPIP-0526), and
 * pkc-http-router refuses an unsigned one with a 403 (issue #38). libp2p keeps it on the
 * `components` registry of the running node (it is deliberately absent from the public `Libp2p`
 * interface, which exposes only the derived `peerId`); `privateKey` is checked first so a host that
 * surfaces it directly is honoured without reaching into internals. Structural, like every other
 * host probe in `transport/`: the injected node is `unknown` shaped, never trusted by type.
 *
 * Throws {@link MissingPrivateKeyError} when no key is reachable, at construction, rather than
 * announcing records every verifying router will reject.
 */
export function requireAnnounceKey(libp2p: AnnouncerLibp2p): PrivateKey {
    const direct: unknown = libp2p.privateKey;
    if (isPrivateKey(direct)) return direct;
    const component: unknown = libp2p.components?.privateKey;
    if (isPrivateKey(component)) return component;
    throw new MissingPrivateKeyError();
}

function isPrivateKey(value: unknown): value is PrivateKey {
    if (value === null || typeof value !== "object") return false;
    const key = value as Partial<PrivateKey>;
    // `publicKey` too: the record's peer id is derived from it
    return typeof key.sign === "function" && typeof key.publicKey === "object";
}
