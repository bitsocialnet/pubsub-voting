import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";

const options = { bundle: true, platform: "browser", write: false };

test("the built package selects IndexedDB and the inert browser announcer", async () => {
    const result = await build({ ...options, entryPoints: ["dist/index.js"], metafile: true });
    const inputs = Object.keys(result.metafile.inputs);
    assert.ok(inputs.includes("dist/storage/browser.js"));
    assert.ok(inputs.includes("dist/transport/announce/browser.js"));
    assert.ok(inputs.some((name) => name.includes("node_modules/localforage/")));
    assert.ok(!inputs.includes("dist/storage/node.js"));
    assert.ok(!inputs.includes("dist/transport/announce/node.js"));
    assert.doesNotMatch(result.outputFiles[0].text, /better-sqlite3|["']node:/);
});

async function storagePages(t) {
    const { outputFiles } = await build({ ...options, entryPoints: ["dist/storage/browser.js"], globalName: "backend" });
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const context = await browser.newContext();
    // Same origin for both tabs. Fulfil locally without a server or external requests.
    await context.route("http://localhost/", (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html>" }));
    return async () => {
        const page = await context.newPage();
        await page.goto("http://localhost/");
        await page.addScriptTag({ content: outputFiles[0].text });
        await page.evaluate(async () => {
            window.storage = backend.makeStorage({});
            window.lru = storage.openLru({ cacheName: "gate", maxItems: 3 });
            await lru.keys(); // open both halves before another tab can rotate
        });
        return page;
    };
}

test("a fresh page reopens the prior page's IndexedDB databases", async (t) => {
    const open = await storagePages(t);
    const first = await open();
    await first.evaluate(async () => {
        await lru.setItem("wallet", 7);
        await storage.openSnapshots().set("contest", new Uint8Array([4, 2]));
        await storage.destroy();
    });
    await first.close();

    const second = await open();
    const restored = await second.evaluate(async () => {
        const gate = await lru.getItem("wallet");
        const bytes = await storage.openSnapshots().get("contest");
        return [gate, Array.from(bytes)];
    });
    assert.deepEqual(restored, [7, [4, 2]]);
});

test("a tab with an older cache handle cannot rotate away another tab's newer entries", async (t) => {
    const open = await storagePages(t);
    const [first, second] = await Promise.all([open(), open()]);
    await first.evaluate(async () => {
        for (const key of ["a", "b", "c", "d"]) await lru.setItem(key, key);
    });
    await second.evaluate(async () => {
        for (const key of ["e", "f", "g"]) await lru.setItem(key, key);
    });
    // The second rotation must retire d/e/f. Reusing the first tab's original active
    // half would clear d and keep a/b/c instead.
    assert.deepEqual(await first.evaluate(async () => (await lru.keys()).sort()), ["d", "e", "f", "g"]);
    assert.equal(await second.evaluate(() => lru.getItem("d")), "d");
});
