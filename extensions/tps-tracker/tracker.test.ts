import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TpsTracker } from "./tracker.ts";

describe("TpsTracker", () => {
	it("computes per-request TPS, mid-turn live avg, step avg, and sliding window", () => {
		const tracker = new TpsTracker(2);
		assert.equal(tracker.getSessionAvgTps(), undefined);
		assert.equal(tracker.getLiveAvgTps(), undefined);

		// Step 1: two requests (50 tok/s and 30 tok/s -> step avg 40 tok/s)
		tracker.onAgentStart();
		tracker.onTurnStart(1000);
		tracker.onBeforeProviderRequest(1500);
		const r1 = tracker.onMessageEnd(
			{ role: "assistant", usage: { output: 50 } },
			2500, // 1.0s -> 50 tok/s
		);
		assert.ok(r1);
		assert.equal(r1.request.tps, 50);
		assert.equal(r1.stepAvgTps, 50);
		assert.equal(tracker.getLiveAvgTps(), 50);
		assert.equal(tracker.getSessionAvgTps(), undefined);

		// Non-assistant or zero-output messages are ignored
		tracker.onTurnStart(3000);
		assert.equal(
			tracker.onMessageEnd({ role: "user", usage: { output: 100 } }, 4000),
			null,
		);
		const r2 = tracker.onMessageEnd(
			{ role: "assistant", usage: { output: 60 } },
			5000, // 2.0s -> 30 tok/s
		);
		assert.ok(r2);
		assert.equal(r2.stepAvgTps, 40);
		assert.equal(tracker.getLiveAvgTps(), 40);

		const rec1 = tracker.onAgentEnd();
		assert.ok(rec1);
		assert.equal(rec1.idx, 1);
		assert.equal(rec1.tps, 40);
		assert.equal(rec1.outputTokens, 110);
		assert.equal(rec1.seconds, 3);
		assert.equal(tracker.getSessionAvgTps(), 40);
		assert.equal(tracker.getLiveAvgTps(), 40);

		// Step 2: 60 tok/s -> session avg = (40 + 60) / 2 = 50
		tracker.onAgentStart();
		tracker.onTurnStart(10000);
		tracker.onMessageEnd({ role: "assistant", usage: { output: 60 } }, 11000);
		assert.equal(tracker.getLiveAvgTps(), 50);
		const rec2 = tracker.onAgentEnd();
		assert.ok(rec2);
		assert.equal(rec2.idx, 2);
		assert.equal(tracker.getSessionAvgTps(), 50);

		// Step 3: 80 tok/s -> window size 2 evicts step 1 (40), leaving [60, 80] -> avg 70
		tracker.onAgentStart();
		tracker.onTurnStart(20000);
		tracker.onMessageEnd({ role: "assistant", usage: { output: 80 } }, 21000);
		// Mid-turn live avg over window size 2: [60, 80] -> 70
		assert.equal(tracker.getLiveAvgTps(), 70);
		tracker.onAgentEnd();
		assert.equal(tracker.getHistory().length, 2);
		assert.equal(tracker.getSessionAvgTps(), 70);
	});

	it("restores valid history records and ignores malformed entries", () => {
		const tracker = new TpsTracker(3);
		tracker.restoreHistory([
			{ idx: 1, tps: 20, outputTokens: 40, seconds: 2 },
			{ idx: 2, tps: -5, outputTokens: 10, seconds: 1 }, // invalid
			null,
			{ idx: 4, tps: 40, outputTokens: 80, seconds: 2 },
		]);
		assert.equal(tracker.getHistory().length, 2);
		assert.equal(tracker.getSessionAvgTps(), 30);

		// Next idx advances past restored max idx (4 -> 5)
		tracker.onAgentStart();
		tracker.onTurnStart(1000);
		tracker.onMessageEnd({ role: "assistant", usage: { output: 60 } }, 2000);
		const next = tracker.onAgentEnd();
		assert.equal(next?.idx, 5);
		assert.equal(tracker.getSessionAvgTps(), 40);
	});
});
