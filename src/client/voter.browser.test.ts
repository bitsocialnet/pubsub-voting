import { afterEach, expect, it, vi } from "vitest";
import { PubsubVoter } from "@bitsocial/pubsub-voting";
import { bizCriteria, fakeHelia, realSigner, stubChains } from "../test-fixtures.js";

const publicKey = "12D3KooWEyoppNCUx8Yx66oV9fVnrJmG92pTuY6zbLDaz8T5XCiL";
const votes = [{ community: { publicKey }, vote: 1 }];

afterEach(() => {
    vi.useRealTimers();
});

it("signs, verifies, then restores the published vote from IndexedDB with no peers", async () => {
    // The head gate's positive cache rotates on a wall-clock minute boundary.
    // Keep both instances in the same epoch without replacing browser timers.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T12:00:10Z"));
    const criteria = bizCriteria();
    const first = new PubsubVoter({ helia: fakeHelia(), chains: stubChains() });
    try {
        const contest = await first.createContest({ criteria });
        await contest.update();
        expect(contest.tally?.ranking).toEqual([]);
        const ballot = await first.createContestVote({ criteria, votes, signer: realSigner() });
        await ballot.publish();
        await vi.waitFor(() => expect(contest.tally?.ranking[0]?.chainVerified).toBe(true));
    } finally {
        await first.destroy();
    }

    // New blockstore, no subscribers, no providers. The gate cache should also survive.
    const onRead = vi.fn();
    const second = new PubsubVoter({ helia: fakeHelia(), chains: stubChains({ onRead }) });
    try {
        const contest = await second.createContest({ criteria });
        await contest.update();
        expect(contest.tally?.ranking[0]?.community.publicKey).toBe(publicKey);
        await vi.waitFor(() => expect(contest.tally?.ranking[0]?.chainVerified).toBe(true));
        expect(onRead).not.toHaveBeenCalled();
    } finally {
        await second.destroy();
    }
});

it("still verifies and shuts down when IndexedDB refuses writes", async () => {
    const voter = new PubsubVoter({ helia: fakeHelia(), chains: stubChains() });
    const criteria = { ...bizCriteria(), contestId: "quota" };
    const put = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(() => {
        throw new DOMException("storage quota reached", "QuotaExceededError");
    });
    try {
        const contest = await voter.createContest({ criteria });
        await contest.update();
        const ballot = await voter.createContestVote({ criteria, votes, signer: realSigner() });
        await ballot.publish();
        await vi.waitFor(() => expect(contest.tally?.ranking[0]?.chainVerified).toBe(true));
        await voter.destroy();
        expect(put).toHaveBeenCalled();
    } finally {
        put.mockRestore();
        await voter.destroy();
    }
});
