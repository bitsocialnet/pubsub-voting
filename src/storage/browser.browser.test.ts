import { expect, it } from "vitest";
import localForage from "localforage";
import { makeStorage } from "./browser.js";
import { browserStorageTests } from "./browser.test-fixtures.js";

browserStorageTests();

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
