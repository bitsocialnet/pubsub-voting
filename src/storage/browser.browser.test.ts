import { expect, it } from "vitest";
import localForage from "localforage";
import { makeStorage } from "./browser.js";
import { browserStorageTests } from "./browser.test-fixtures.js";

browserStorageTests();

it("serializes live handles that fill the same half concurrently", async () => {
    const cacheName = "concurrent-" + crypto.randomUUID();
    const open = () => makeStorage({ dataPath: undefined }).openLru({ cacheName, maxItems: 3 });
    const left = open();
    const right = open();
    await Promise.all([left.keys(), right.keys()]);
    await left.setItem("a", 1);
    await left.setItem("b", 2);
    await Promise.all([left.setItem("c", 3), right.setItem("d", 4)]);
    expect((await right.keys()).sort()).toEqual(["a", "b", "c", "d"]);
    await right.setItem("e", 5);
    await left.setItem("f", 6);
    // Whichever concurrent write landed second shared the new half with e and f.
    const retained = (await left.keys()).sort();
    expect(retained).toHaveLength(3);
    expect(retained[0]).toMatch(/^[cd]$/);
    expect(retained.slice(1)).toEqual(["e", "f"]);
});

it("writes typed bytes to IndexedDB, even when the caller later mutates its buffer", async () => {
    const storage = makeStorage({ dataPath: undefined });
    const db = localForage.createInstance({ name: "pubsub-voting-checkpoints" });
    const bytes = new Uint8Array([3, 5, 7]);
    await storage.openSnapshots().set("clone", bytes);
    bytes.fill(0);
    expect(await db.getItem("clone")).toEqual(new Uint8Array([3, 5, 7]));
    expect(db.driver()).toBe(localForage.INDEXEDDB);
    await storage.destroy();
});
