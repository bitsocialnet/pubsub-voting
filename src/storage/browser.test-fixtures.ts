import { describe, it, expect } from "vitest";
import localForage from "localforage";
import { makeStorage } from "./browser.js";

/** Run the same backend contract against a deterministic fake and real IndexedDB. */
export function browserStorageTests(): void {
    /** A fresh LRU per test (also isolate repeated browser runs). */
    const cacheNameForTest = () => "test-" + crypto.randomUUID();
    function openLru(maxItems: number) {
        const storage = makeStorage({ dataPath: undefined });
        return storage.openLru({ cacheName: cacheNameForTest(), maxItems });
    }

    describe("LocalForageLruStorage (browser round-robin LRU)", () => {
        it("round-trips values, lists keys across both halves, and removes from both", async () => {
            const store = openLru(10);
            await store.setItem("a", { x: 1 });
            expect(await store.getItem("a")).toEqual({ x: 1 });
            expect(await store.getItem("missing")).toBeUndefined();
            await store.setItem("b", "two");
            expect((await store.keys()).sort()).toEqual(["a", "b"]);
            await store.removeItem("a");
            expect(await store.getItem("a")).toBeUndefined();
        });

        it("swaps at maxItems and keeps the older half readable (promote on hit)", async () => {
            const store = openLru(2);
            await store.setItem("a", 1);
            await store.setItem("b", 2); // reaches maxItems: swap — a,b are now the inactive half
            await store.setItem("c", 3);
            expect(await store.getItem("a")).toBe(1); // hit in the inactive half promotes
            expect(await store.getItem("c")).toBe(3);
        });

        it("clear() empties both halves", async () => {
            const store = openLru(2);
            await store.setItem("a", 1);
            await store.setItem("b", 2); // swap: a,b become the inactive half
            await store.setItem("c", 3);
            await store.clear();
            expect(await store.getItem("a")).toBeUndefined();
            expect(await store.getItem("c")).toBeUndefined();
            expect(await store.keys()).toEqual([]);
        });

        it("does not swap early after removeItem frees active slots (counter drift)", async () => {
            // Regression: `activeSize` was only ever incremented, so removals (the gate-result
            // expiry purge calls removeItem in bulk) left it inflated and grow() swapped before
            // the active half was actually full — a second premature swap then cleared live
            // entries. The live key count here never exceeds maxItems (3), so an honest counter
            // must retain every key; only the drifted one loses `c` to its second swap.
            const store = openLru(3);
            await store.setItem("a", 1);
            await store.setItem("b", 2);
            await store.removeItem("a");
            await store.removeItem("b"); // two removals: the drifted counter now over-counts by 2
            await store.setItem("c", 3);
            await store.setItem("d", 4);
            await store.removeItem("d");
            await store.setItem("e", 5);
            await store.setItem("f", 6);
            expect(await store.getItem("c")).toBe(3);
            expect(await store.getItem("e")).toBe(5);
            expect(await store.getItem("f")).toBe(6);
        });

        it("rotates once when concurrent writes fill the active half (never clears both halves)", async () => {
            // The gate cache persists a batch of fresh keys together. Independent swaps at the
            // same threshold used to clear the half the first swap had just retired.
            const store = openLru(3);
            await store.setItem("a", 1);
            await store.setItem("b", 2);
            await Promise.all([store.setItem("c", 3), store.setItem("d", 4)]);
            expect((await store.keys()).sort()).toEqual(["a", "b", "c", "d"]);
        });

        it("splits a batch at each rotation, counting replacements only once", async () => {
            const store = openLru(3);
            const keys = ["a", "b", "a", "c", "d", "e", "f", "g"];
            await Promise.all(keys.map((key, index) => store.setItem(key, index)));
            expect((await store.keys()).sort()).toEqual(["d", "e", "f", "g"]);
            expect(await store.getItem("d")).toBe(4);
            expect(await store.getItem("g")).toBe(7);
        });

        it("keeps deletes and clears ordered between bursts of writes", async () => {
            const store = openLru(5);
            await Promise.all([store.setItem("a", 1), store.removeItem("a"), store.setItem("a", 2)]);
            expect(await store.getItem("a")).toBe(2);
            await Promise.all([store.setItem("b", 1), store.clear(), store.setItem("c", 2)]);
            expect(await store.keys()).toEqual(["c"]);
        });

        it("isolates rotations by older tabs which do not use locks or role records", async () => {
            const cacheName = cacheNameForTest();
            const legacy = localForage.createInstance({ name: "pubsub-voting-" + cacheName });
            const legacy2 = localForage.createInstance({ name: "pubsub-voting-" + cacheName + "2" });
            const reload = () => makeStorage({ dataPath: undefined }).openLru({ cacheName, maxItems: 2 });
            const store = reload();
            await store.setItem("a", 1);
            await store.setItem("b", 2);
            await store.setItem("c", 3);
            // A pre-lock tab can clear both halves without updating the role record.
            await legacy.clear();
            await legacy2.clear();
            await legacy.setItem("c", 0);
            const fresh = reload();
            expect((await fresh.keys()).sort()).toEqual(["a", "b", "c"]);
            expect(await fresh.getItem("c")).toBe(3);
            await fresh.clear();
            expect(await legacy.getItem("c")).toBe(0);
        });

        it("keeps the half the last rotation made active across a reload, even after a purge shrank the retired one", async () => {
            // Sizes alone cannot tell the halves apart: right after a rotation the retired half sits
            // at maxItems, but the expiry purge removes keys from both halves, so on reload it can be
            // below maxItems and still the larger one. The size rule then picked it as active, and its
            // next fill swapped and cleared the NEWER half. Two rotations cover both halves.
            const cacheName = cacheNameForTest();
            const reload = () => makeStorage({ dataPath: undefined }).openLru({ cacheName, maxItems: 3 });

            const first = reload();
            for (const [key, value] of [["a", 1], ["b", 2], ["c", 3], ["d", 4]] as const) await first.setItem(key, value);
            await first.removeItem("a"); // purge: retired {b, c} is now 2, still >= active {d}
            const second = reload();
            await second.setItem("e", 5);
            await second.setItem("f", 6); // the active half fills and rotates
            expect(await second.getItem("d")).toBe(4); // the newest entry outlived the rotation

            // The same from the other half (`d` was promoted into the half that just became active).
            await second.setItem("g", 7);
            await second.removeItem("d"); // purge: retired {e, f} is 2, still >= active {g}
            const third = reload();
            await third.setItem("h", 8);
            await third.setItem("i", 9);
            expect(await third.getItem("g")).toBe(7);
        });
    });

    describe("LocalForageSnapshotStorage (browser checkpoint snapshots)", () => {
        const CHECKPOINTS_DB = "pubsub-voting-checkpoints";
        const snapshots = () => makeStorage({ dataPath: undefined }).openSnapshots();

        it("round-trips snapshot bytes and removes them", async () => {
            const store = snapshots();
            const bytes = new Uint8Array([1, 2, 3, 4]);
            await store.set("topic-a", bytes);
            expect(await store.get("topic-a")).toEqual(bytes);
            await store.remove("topic-a");
            expect(await store.get("topic-a")).toBeUndefined();
        });

        it("re-wraps an ArrayBuffer coming back from an older driver, and refuses non-binary values", async () => {
            const store = snapshots();
            const db = localForage.createInstance({ name: CHECKPOINTS_DB });
            await db.setItem("legacy", new Uint8Array([5, 6]).buffer); // an older driver stored the raw ArrayBuffer
            await db.setItem("garbage", "not a snapshot"); // a foreign write must read as absent, not crash decode
            expect(await store.get("legacy")).toEqual(new Uint8Array([5, 6]));
            expect(await store.get("garbage")).toBeUndefined();
        });
    });

    describe("makeStorage (browser backend wiring)", () => {
        it("returns the same LRU per cacheName and the same snapshot store per storage (stable handles)", () => {
            const storage = makeStorage({ dataPath: undefined });
            expect(storage.openLru({ cacheName: "same", maxItems: 5 })).toBe(storage.openLru({ cacheName: "same", maxItems: 5 }));
            expect(storage.openSnapshots()).toBe(storage.openSnapshots());
        });

        it("destroy() drops the handles (a later open builds fresh ones)", async () => {
            const storage = makeStorage({ dataPath: undefined });
            const first = storage.openSnapshots();
            await storage.destroy();
            expect(storage.openSnapshots()).not.toBe(first);
        });
    });
}
