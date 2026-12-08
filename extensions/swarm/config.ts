/**
 * Persistent configuration for the Pi Swarm extension.
 *
 * Precedence (lowest to highest):
 *   1. Built-in default (`DEFAULT_MAX_CONCURRENT_WORKERS = 4`)
 *   2. Global config (`<agentDir>/swarm.json`, default `~/.pi/agent/swarm.json`)
 *   3. Project config (`<cwd>/.pi/swarm.json`)
 *   4. Environment variable (`PI_SWARM_MAX_CONCURRENT_WORKERS`)
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const DEFAULT_MAX_CONCURRENT_WORKERS = 4;
export const MAX_CONCURRENT_WORKERS_ENV = "PI_SWARM_MAX_CONCURRENT_WORKERS";

export type SwarmConfigSource = "default" | "global" | "project" | "env" | "runtime";

export interface SwarmConfig {
	maxConcurrentWorkers: number;
}

export interface ResolvedSwarmConfig extends SwarmConfig {
	sources: {
		maxConcurrentWorkers: SwarmConfigSource;
	};
	globalPath: string;
	projectPath: string;
}

export interface LoadSwarmConfigOptions {
	cwd: string;
	agentDir?: string;
	env?: Record<string, string | undefined>;
}

export function resolveDefaultAgentDir(
	env: Record<string, string | undefined> = process.env,
): string {
	const raw = env.PI_CODING_AGENT_DIR?.trim();
	if (raw) {
		if (raw === "~") return os.homedir();
		if (raw.startsWith("~/")) return path.join(os.homedir(), raw.slice(2));
		return raw;
	}
	return path.join(os.homedir(), ".pi", "agent");
}

export function getGlobalSwarmConfigPath(
	agentDir?: string,
	env: Record<string, string | undefined> = process.env,
): string {
	return path.join(agentDir ?? resolveDefaultAgentDir(env), "swarm.json");
}

export function getProjectSwarmConfigPath(cwd: string): string {
	return path.join(cwd, ".pi", "swarm.json");
}

export function parsePositiveInt(value: unknown): number | undefined {
	if (typeof value === "number") {
		if (Number.isInteger(value) && value >= 1) return value;
		return undefined;
	}
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (!/^\d+$/.test(trimmed)) return undefined;
		const parsed = Number.parseInt(trimmed, 10);
		if (Number.isSafeInteger(parsed) && parsed >= 1) return parsed;
	}
	return undefined;
}

function readConfigFile(filePath: string): Record<string, unknown> | null {
	try {
		if (!fs.existsSync(filePath)) return null;
		const raw = fs.readFileSync(filePath, "utf8");
		const parsed: unknown = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return null;
		}
		return parsed as Record<string, unknown>;
	} catch {
		return null;
	}
}

/**
 * Load swarm configuration from global, project, and environment sources.
 */
export function loadSwarmConfig(options: LoadSwarmConfigOptions): ResolvedSwarmConfig {
	const env = options.env ?? process.env;
	const globalPath = getGlobalSwarmConfigPath(options.agentDir, env);
	const projectPath = getProjectSwarmConfigPath(options.cwd);

	let maxConcurrentWorkers = DEFAULT_MAX_CONCURRENT_WORKERS;
	let maxSource: SwarmConfigSource = "default";

	const globalObj = readConfigFile(globalPath);
	const globalMax = parsePositiveInt(globalObj?.maxConcurrentWorkers);
	if (globalMax !== undefined) {
		maxConcurrentWorkers = globalMax;
		maxSource = "global";
	}

	const projectObj = readConfigFile(projectPath);
	const projectMax = parsePositiveInt(projectObj?.maxConcurrentWorkers);
	if (projectMax !== undefined) {
		maxConcurrentWorkers = projectMax;
		maxSource = "project";
	}

	const envMax = parsePositiveInt(env[MAX_CONCURRENT_WORKERS_ENV]);
	if (envMax !== undefined) {
		maxConcurrentWorkers = envMax;
		maxSource = "env";
	}

	return {
		maxConcurrentWorkers,
		sources: {
			maxConcurrentWorkers: maxSource,
		},
		globalPath,
		projectPath,
	};
}

/**
 * Atomically merge and persist swarm config keys to a JSON file.
 */
export function saveSwarmConfig(
	filePath: string,
	updates: Partial<SwarmConfig>,
): SwarmConfig {
	const existing = readConfigFile(filePath) ?? {};
	const next: Record<string, unknown> = { ...existing };

	if (updates.maxConcurrentWorkers !== undefined) {
		const valid = parsePositiveInt(updates.maxConcurrentWorkers);
		if (valid === undefined) {
			throw new Error("maxConcurrentWorkers must be a positive integer (>= 1).");
		}
		next.maxConcurrentWorkers = valid;
	}

	const dir = path.dirname(filePath);
	fs.mkdirSync(dir, { recursive: true });
	const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
	fs.writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
	fs.renameSync(tmpPath, filePath);

	return {
		maxConcurrentWorkers:
			parsePositiveInt(next.maxConcurrentWorkers) ?? DEFAULT_MAX_CONCURRENT_WORKERS,
	};
}
