/**
 * Shared token-per-second (TPS) tracker used by `tps-tracker` and optionally
 * reused by `swarm` workers when `tps-tracker` is loaded.
 */

export const TPS_TRACKER_READY_EVENT = "lazy.pi.tps-tracker:ready";
export const TPS_TRACKER_PING_EVENT = "lazy.pi.tps-tracker:ping";
export const DEFAULT_MAX_WINDOW_SIZE = 30;

export interface TpsRecord {
	idx: number;
	tps: number;
	outputTokens: number;
	seconds: number;
}

export interface RequestTps {
	tps: number;
	outputTokens: number;
	seconds: number;
}

export interface MessageEndResult {
	request: RequestTps;
	stepAvgTps: number;
}

function isValidTpsRecord(raw: unknown): raw is TpsRecord {
	if (!raw || typeof raw !== "object") return false;
	const r = raw as Record<string, unknown>;
	return (
		typeof r.idx === "number" &&
		Number.isFinite(r.idx) &&
		typeof r.tps === "number" &&
		Number.isFinite(r.tps) &&
		r.tps > 0 &&
		typeof r.outputTokens === "number" &&
		Number.isFinite(r.outputTokens) &&
		r.outputTokens > 0 &&
		typeof r.seconds === "number" &&
		Number.isFinite(r.seconds) &&
		r.seconds > 0
	);
}

/**
 * Tracks per-request TPS within each agent step and maintains a sliding window
 * of per-step TPS averages (identical to `tps-tracker`).
 */
export class TpsTracker {
	private readonly maxWindowSize: number;
	private readonly history: TpsRecord[] = [];
	private counter = 1;
	private inAgentStep = false;
	private requestStart: number | null = null;
	private stepRequests: RequestTps[] = [];

	constructor(maxWindowSize = DEFAULT_MAX_WINDOW_SIZE) {
		this.maxWindowSize = Math.max(1, Math.floor(maxWindowSize));
	}

	public restoreHistory(records: readonly unknown[]): void {
		this.history.length = 0;
		this.counter = 1;
		const valid = records.filter(isValidTpsRecord).slice(-this.maxWindowSize);
		for (const data of valid) {
			this.history.push({
				idx: data.idx,
				tps: data.tps,
				outputTokens: data.outputTokens,
				seconds: data.seconds,
			});
			this.counter = Math.max(this.counter + 1, data.idx + 1);
		}
	}

	public onAgentStart(): void {
		this.inAgentStep = true;
		this.requestStart = null;
		this.stepRequests = [];
	}

	public onTurnStart(now = Date.now()): void {
		if (!this.inAgentStep) return;
		this.requestStart = now;
	}

	public onBeforeProviderRequest(now = Date.now()): void {
		if (!this.inAgentStep || this.requestStart === null) return;
		this.requestStart = now;
	}

	public onMessageEnd(
		message: unknown,
		now = Date.now(),
	): MessageEndResult | null {
		if (!this.inAgentStep || this.requestStart === null) {
			return null;
		}
		if (!message || typeof message !== "object") {
			return null;
		}
		const msg = message as {
			role?: unknown;
			usage?: { output?: unknown };
		};
		if (msg.role !== "assistant") {
			return null;
		}

		const elapsedSeconds = (now - this.requestStart) / 1000;
		this.requestStart = null;
		if (elapsedSeconds <= 0) {
			return null;
		}

		const outputTokens =
			typeof msg.usage?.output === "number" && Number.isFinite(msg.usage.output)
				? msg.usage.output
				: 0;
		if (outputTokens <= 0) {
			return null;
		}

		const tps = outputTokens / elapsedSeconds;
		const request: RequestTps = {
			tps,
			outputTokens,
			seconds: elapsedSeconds,
		};
		this.stepRequests.push(request);

		const stepAvgTps =
			this.stepRequests.reduce((sum, r) => sum + r.tps, 0) /
			this.stepRequests.length;
		return { request, stepAvgTps };
	}

	public onAgentEnd(): TpsRecord | null {
		this.inAgentStep = false;
		this.requestStart = null;
		if (this.stepRequests.length === 0) {
			return null;
		}

		const avgTps =
			this.stepRequests.reduce((sum, r) => sum + r.tps, 0) /
			this.stepRequests.length;
		const totalOutputTokens = this.stepRequests.reduce(
			(sum, r) => sum + r.outputTokens,
			0,
		);
		const totalSeconds = this.stepRequests.reduce(
			(sum, r) => sum + r.seconds,
			0,
		);
		this.stepRequests = [];

		if (this.history.length >= this.maxWindowSize) {
			this.history.shift();
		}
		const record: TpsRecord = {
			idx: this.counter++,
			tps: avgTps,
			outputTokens: totalOutputTokens,
			seconds: totalSeconds,
		};
		this.history.push(record);
		return { ...record };
	}

	public getHistory(): TpsRecord[] {
		return this.history.map((r) => ({ ...r }));
	}

	public getLastRecord(): TpsRecord | undefined {
		const last = this.history.at(-1);
		return last ? { ...last } : undefined;
	}

	/**
	 * Average TPS across completed steps in the sliding window.
	 */
	public getSessionAvgTps(): number | undefined {
		if (this.history.length === 0) return undefined;
		return (
			this.history.reduce((sum, r) => sum + r.tps, 0) / this.history.length
		);
	}

	/**
	 * Live average TPS across the sliding window, incorporating the current
	 * in-progress step average when one or more assistant messages have finished.
	 */
	public getLiveAvgTps(): number | undefined {
		if (this.stepRequests.length === 0) {
			return this.getSessionAvgTps();
		}
		const currentStepAvg =
			this.stepRequests.reduce((sum, r) => sum + r.tps, 0) /
			this.stepRequests.length;
		const priorWindow =
			this.history.length >= this.maxWindowSize
				? this.history.slice(-(this.maxWindowSize - 1))
				: this.history;
		const total =
			priorWindow.reduce((sum, r) => sum + r.tps, 0) + currentStepAvg;
		return total / (priorWindow.length + 1);
	}
}
