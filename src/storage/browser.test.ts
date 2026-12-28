import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { browserStorageTests } from "./browser.test-fixtures.js";
import { makeStorage } from "./browser.js";

/**
 * The Node suite runs the same cases as Chromium using an in-memory
 * stand-in: `createInstance({ name })` returns a Map-backed instance, keyed by name so the
 * two round-robin databases stay distinct (and persist across createInstance calls, like
 * IndexedDB does).
 */
const databases = vi.hoisted(() => new Map<string, Map<string, unknown>>());
/** Simulate independent transactions on the two databases. */
const beforeDelete = vi.hoisted(() => new Map<string, () => Promise<void>>());
vi.mock("localforage", () => ({
    default: {
        createInstance: ({ name }: { name: string }) => {
            let store = databases.get(name);
            if (!store) {
                store = new Map();
                databases.set(name, store);
            }
            return {
                getItem: async (key: string) => (store.has(key) ? store.get(key) : null),
                setItem: async (key: string, value: unknown) => {
                    store.set(key, value);
                    return value;
                },
                removeItem: async (key: string) => {
                    await beforeDelete.get(name)?.();
                    store.delete(key);
                },
                keys: async () => [...store.keys()],
                clear: async () => {
                    await beforeDelete.get(name)?.();
                    store.clear();
                },
                length: async () => store.size
            };
        }
    }
}));

// Even Node versions with navigator.locks must exercise the no-Web-Locks fallback.
// An interrupted clear below simulates a tab closing and releasing its locks.
beforeEach(() => {
    vi.stubGlobal("navigator", {});
});
afterEach(() => {
    beforeDelete.clear();
    vi.unstubAllGlobals();
});

browserStorageTests();

describe("mocked localforage failure and call tracking", () => {
    it.each(["clear", "removeItem"])("keeps a failed %s ordered until both databases settle", async (operation) => {
        const cacheName = "failed-" + operation;
        const store = makeStorage({ dataPath: undefined }).openLru({ cacheName, maxItems: 5 });
        await store.setItem("a", 1);
        let resume!: () => void;
        const delayed = new Promise<void>((resolve) => (resume = resolve));
        beforeDelete.set("pubsub-voting-lru-v2-" + cacheName, () => delayed);
        beforeDelete.set("pubsub-voting-lru-v2-" + cacheName + "2", async () => {
            throw new Error("failed delete");
        });
        const deletion = operation === "clear" ? store.clear() : store.removeItem("a");
        const failure = expect(deletion).rejects.toThrow("failed delete");
        const replacement = store.setItem("a", 2);
        // Let the rejection and any unblocked writes finish before the first database commits.
        await new Promise((resolve) => setTimeout(resolve, 0));
        resume();
        await Promise.all([failure, replacement]);
        expect(await store.getItem("a")).toBe(2);
    });

    it("records the new active half only after its clear lands (an interrupted clear never wipes the newer half)", async () => {
        // The clear and the role record hit separate databases, which commit independently. A
        // record naming the new half while its clear never landed made the next load treat that
        // half (still holding the OLDEST entries, at maxItems) as active, so its next fill
        // rotated and cleared the newer half.
        const cacheName = "interrupted-clear";
        const reload = () => makeStorage({ dataPath: undefined }).openLru({ cacheName, maxItems: 2 });

        const first = reload();
        await first.setItem("a", 1);
        await first.setItem("b", 2); // rotates: {a, b} retired, the second half is active
        await first.setItem("c", 3);
        beforeDelete.set(`pubsub-voting-lru-v2-${cacheName}`, () => new Promise<void>(() => {}));
        void first.setItem("d", 4); // fills {c, d} and rotates back, but the clear of {a, b} never lands
        await new Promise((resolve) => setTimeout(resolve, 0));
        beforeDelete.clear();

        const second = reload(); // the tab is reopened
        await second.setItem("e", 5); // the active half is full: this rotates
        expect(await second.getItem("d")).toBe(4); // the newest entries outlived the rotation
        expect(await second.getItem("c")).toBe(3);
    });

    it("dataPath: false selects the in-memory backend (no IndexedDB touched), and destroy() resolves", async () => {
        const before = databases.size;
        const storage = makeStorage({ dataPath: false });
        const lru = storage.openLru({ cacheName: "mem", maxItems: 5 });
        await lru.setItem("k", 1);
        expect(await lru.getItem("k")).toBe(1);
        await storage.openSnapshots().set("t", new Uint8Array([1]));
        expect(await storage.openSnapshots().get("t")).toEqual(new Uint8Array([1]));
        expect(databases.size).toBe(before); // nothing hit the (mocked) localforage layer
        await storage.destroy();
    });
});
