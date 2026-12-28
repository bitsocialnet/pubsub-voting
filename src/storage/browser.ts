import localForage from "localforage";
import { makeMemoryStorage } from "./memory.js";
import type { LruStorage, SnapshotStorage, StorageOptions, VoteStorage } from "./types.js";

/** Which database of each round-robin LRU is active, keyed by cache: one small database for all. */
const LRU_ROLES_DATABASE = "pubsub-voting-lru-roles";

/** Keep the write lock until every transaction settles, even if a sibling fails first. */
async function finishWrites(writes: Promise<unknown>[]): Promise<void> {
    const failure = (await Promise.allSettled(writes)).find((r) => r.status === "rejected");
    if (failure) throw failure.reason;
}

async function openHalves(name: string, maxItems: number) {
    const first = localForage.createInstance({ name });
    const second = localForage.createInstance({ name: name + "2" });
    const roles = localForage.createInstance({ name: LRU_ROLES_DATABASE });
    const [size1, size2] = await Promise.all([first.length(), second.length()]);
    // Recover older caches with no role record using pkc-js's size heuristic. After
    // a rotation, expiry purges can shrink the retired half, so the record takes priority.
    const initial = (size1 >= size2 && size1 !== maxItems) || size2 === maxItems;
    return { first, second, roles, initial };
}

/**
 * The browser backend, swapped in for storage/node.ts by the package.json `browser` field
 * remap (same mechanism pkc-js uses for its whole runtime tree, scoped here to one module).
 * It is a port of pkc-js's localforage-lru (runtime/browser/localforage-lru.ts): two
 * IndexedDB databases per named cache (`pubsub-voting-{cacheName}` and `…2`) with round-robin
 * eviction — writes fill the active database, and when it reaches `maxItems` the databases
 * swap roles and the new active one is cleared, so at most the oldest half of entries drops
 * at once. A read hit in the inactive database promotes the entry to the active one, which is
 * what makes the scheme approximate LRU rather than plain FIFO. Unlike pkc-js, each swap also
 * records which database is now active (in {@link LRU_ROLES_DATABASE}), because a reload cannot
 * always infer it from the two sizes.
 *
 * `dataPath` is meaningless in the browser (pkc-js's browser `getDefaultDataPath()` is
 * likewise `undefined`): a string is ignored, `false` still selects the in-memory backend.
 */
class LocalForageLruStorage implements LruStorage {
    readonly #maxItems: number;
    readonly #name: string;
    #initialized: ReturnType<typeof openHalves> | undefined;
    #pending = Promise.resolve();
    #batch: { entries: [string, unknown][]; done: Promise<void> } | undefined;
    #reading: Promise<{ active: LocalForage; inactive: LocalForage }> | undefined;

    constructor(opts: { cacheName: string; maxItems: number }) {
        this.#name = `pubsub-voting-${opts.cacheName}`;
        this.#maxItems = opts.maxItems;
    }

    #init() {
        return (this.#initialized ??= openHalves(this.#name, this.#maxItems));
    }

    async #current() {
        const { first, second, roles, initial } = await this.#init();
        // Another tab can have rotated since our last operation. A writer reads the role,
        // writes the value and, if full, commits the rotation under one origin-wide lock.
        const marked = await roles.getItem<string>(this.#name);
        const firstActive = marked === this.#name || marked === this.#name + "2" ? marked === this.#name : initial;
        const [active, inactive] = firstActive ? [first, second] : [second, first];
        return { active, inactive, first, roles };
    }

    /** Caller holds the write lock. Count committed keys, including other tabs' writes and purges. */
    async #insert(entries: [string, unknown][]) {
        const db = await this.#current();
        let { active, inactive } = db;
        for (let offset = 0; offset < entries.length; ) {
            const size = await active.length();
            // Stop at the next possible rotation. Replacing a key might leave spare room.
            const end = Math.min(entries.length, offset + Math.max(1, this.#maxItems - size));
            const writes = entries.slice(offset, end).map(([key, value]) => active.setItem(key, value ?? null));
            await finishWrites(writes);
            offset = end;
            if (size + writes.length < this.#maxItems || (await active.length()) < this.#maxItems) continue;
            // A tab can be closed between these commits. Record the new role only once
            // the clear lands, or the oldest half may appear to be the newest on reload.
            await inactive.clear();
            [active, inactive] = [inactive, active];
            await db.roles.setItem(this.#name, active === db.first ? this.#name : this.#name + "2");
        }
    }

    // Without Web Locks we can still serialize one instance's writes. A failed operation
    // must reject its caller without blocking every subsequent cache write.
    async #write<T>(operation: () => Promise<T>): Promise<T> {
        this.#batch = undefined; // a remove, clear or promotion separates batches of inserts
        if (globalThis.navigator?.locks) return navigator.locks.request(this.#name, operation);
        const result = this.#pending.then(operation);
        this.#pending = result.then(() => {}, () => {});
        return result;
    }

    async getItem(key: string): Promise<unknown> {
        // Parallel gate-cache reads share only the in-flight role lookup.
        const db = await (this.#reading ??= this.#current().finally(() => (this.#reading = undefined)));
        const value = await db.active.getItem(key);
        if (value != null) return value;
        if ((await db.inactive.getItem(key)) == null) return undefined;

        // Keep ordinary reads parallel. A hit in the older half is a write: recheck
        // inside the lock so promotion cannot undo a concurrent update or deletion.
        return this.#write(async () => {
            const current = await this.#current();
            const updated = await current.active.getItem(key);
            if (updated != null) return updated;
            const older = await current.inactive.getItem(key);
            if (older == null) return undefined;
            await this.#insert([[key, older]]);
            return older;
        });
    }

    setItem(key: string, value: unknown): Promise<void> {
        // The gate cache writes a whole multicall result in one turn. Share a lock
        // and a count across that burst instead of serializing an entire directory.
        if (!this.#batch) {
            const entries: [string, unknown][] = [];
            queueMicrotask(() => {
                if (this.#batch?.entries === entries) this.#batch = undefined;
            });
            this.#batch = { entries, done: this.#write(() => this.#insert(entries)) };
        }
        this.#batch.entries.push([key, value]);
        return this.#batch.done;
    }

    removeItem(key: string): Promise<void> {
        return this.#write(async () => {
            const { first, second } = await this.#init();
            await finishWrites([first.removeItem(key), second.removeItem(key)]);
        });
    }

    async keys(): Promise<string[]> {
        const { first, second } = await this.#init();
        const [keys1, keys2] = await Promise.all([first.keys(), second.keys()]);
        return [...new Set([...keys1, ...keys2])];
    }

    clear(): Promise<void> {
        return this.#write(async () => {
            const { first, second } = await this.#init();
            await finishWrites([first.clear(), second.clear()]);
        });
    }
}

/**
 * The browser checkpoint-snapshot store: a single localforage (IndexedDB) database, no
 * dual-instance eviction — a snapshot must never be evicted (see types.ts). localforage
 * round-trips typed arrays natively under its IndexedDB driver; an `ArrayBuffer` coming
 * back from an older driver is re-wrapped.
 */
class LocalForageSnapshotStorage implements SnapshotStorage {
    #db: LocalForage | undefined;

    #init(): LocalForage {
        return (this.#db ??= localForage.createInstance({ name: "pubsub-voting-checkpoints" }));
    }

    async get(key: string): Promise<Uint8Array | undefined> {
        const value = await this.#init().getItem<unknown>(key);
        if (value instanceof Uint8Array) return value;
        if (value instanceof ArrayBuffer) return new Uint8Array(value);
        return undefined;
    }

    async set(key: string, bytes: Uint8Array): Promise<void> {
        await this.#init().setItem(key, bytes);
    }

    async remove(key: string): Promise<void> {
        await this.#init().removeItem(key);
    }
}

/** Build the browser {@link VoteStorage}: IndexedDB via localforage, or in-memory for `false`. */
export function makeStorage(options: StorageOptions): VoteStorage {
    if (options.dataPath === false) return makeMemoryStorage();
    const stores = new Map<string, LruStorage>();
    let snapshots: SnapshotStorage | undefined;
    return {
        openLru({ cacheName, maxItems }) {
            let store = stores.get(cacheName);
            if (!store) {
                store = new LocalForageLruStorage({ cacheName, maxItems });
                stores.set(cacheName, store);
            }
            return store;
        },
        openSnapshots() {
            return (snapshots ??= new LocalForageSnapshotStorage());
        },
        // localforage holds no closeable handles; dropping the references is the whole teardown.
        async destroy() {
            stores.clear();
            snapshots = undefined;
        }
    };
}
