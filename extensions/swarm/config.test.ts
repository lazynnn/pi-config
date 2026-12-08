import * as assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
	DEFAULT_MAX_CONCURRENT_WORKERS,
	getGlobalSwarmConfigPath,
	getProjectSwarmConfigPath,
	loadSwarmConfig,
	MAX_CONCURRENT_WORKERS_ENV,
	parsePositiveInt,
	saveSwarmConfig,
} from "./config.ts";

describe("swarm config", () => {
	it("parsePositiveInt accepts positive integers and rejects invalid inputs", () => {
		assert.equal(parsePositiveInt(1), 1);
		assert.equal(parsePositiveInt(8), 8);
		assert.equal(parsePositiveInt("3"), 3);
		assert.equal(parsePositiveInt(" 12 "), 12);

		assert.equal(parsePositiveInt(0), undefined);
		assert.equal(parsePositiveInt(-2), undefined);
		assert.equal(parsePositiveInt(2.5), undefined);
		assert.equal(parsePositiveInt(Number.NaN), undefined);
		assert.equal(parsePositiveInt(Number.POSITIVE_INFINITY), undefined);
		assert.equal(parsePositiveInt("0"), undefined);
		assert.equal(parsePositiveInt("-1"), undefined);
		assert.equal(parsePositiveInt("3.5"), undefined);
		assert.equal(parsePositiveInt("abc"), undefined);
		assert.equal(parsePositiveInt(""), undefined);
		assert.equal(parsePositiveInt(null), undefined);
		assert.equal(parsePositiveInt(undefined), undefined);
	});

	it("resolves precedence: default < global < project < env", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-swarm-cfg-"));
		const agentDir = path.join(root, "agent");
		const cwd = path.join(root, "project");
		try {
			await fs.mkdir(agentDir, { recursive: true });
			await fs.mkdir(cwd, { recursive: true });

			// 1. Default
			const defCfg = loadSwarmConfig({ cwd, agentDir, env: {} });
			assert.equal(defCfg.maxConcurrentWorkers, DEFAULT_MAX_CONCURRENT_WORKERS);
			assert.equal(defCfg.sources.maxConcurrentWorkers, "default");

			// 2. Global config overrides default
			const globalPath = getGlobalSwarmConfigPath(agentDir, {});
			saveSwarmConfig(globalPath, { maxConcurrentWorkers: 6 });
			const globalCfg = loadSwarmConfig({ cwd, agentDir, env: {} });
			assert.equal(globalCfg.maxConcurrentWorkers, 6);
			assert.equal(globalCfg.sources.maxConcurrentWorkers, "global");

			// 3. Project config overrides global
			const projectPath = getProjectSwarmConfigPath(cwd);
			saveSwarmConfig(projectPath, { maxConcurrentWorkers: 2 });
			const projectCfg = loadSwarmConfig({ cwd, agentDir, env: {} });
			assert.equal(projectCfg.maxConcurrentWorkers, 2);
			assert.equal(projectCfg.sources.maxConcurrentWorkers, "project");

			// 4. Env var overrides project
			const envCfg = loadSwarmConfig({
				cwd,
				agentDir,
				env: { [MAX_CONCURRENT_WORKERS_ENV]: "5" },
			});
			assert.equal(envCfg.maxConcurrentWorkers, 5);
			assert.equal(envCfg.sources.maxConcurrentWorkers, "env");

			// 5. Invalid env var falls back cleanly to project
			const badEnvCfg = loadSwarmConfig({
				cwd,
				agentDir,
				env: { [MAX_CONCURRENT_WORKERS_ENV]: "0" },
			});
			assert.equal(badEnvCfg.maxConcurrentWorkers, 2);
			assert.equal(badEnvCfg.sources.maxConcurrentWorkers, "project");
		} finally {
			await fs.rm(root, { recursive: true, force: true }).catch(() => {});
		}
	});

	it("preserves unknown keys when saving and ignores corrupt JSON on load", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-swarm-cfg-merge-"));
		const agentDir = path.join(root, "agent");
		const cwd = path.join(root, "project");
		try {
			await fs.mkdir(agentDir, { recursive: true });
			await fs.mkdir(path.join(cwd, ".pi"), { recursive: true });

			const projectPath = getProjectSwarmConfigPath(cwd);
			await fs.writeFile(
				projectPath,
				JSON.stringify({ customFlag: true, maxConcurrentWorkers: 3 }),
				"utf8",
			);

			saveSwarmConfig(projectPath, { maxConcurrentWorkers: 7 });
			const raw = JSON.parse(await fs.readFile(projectPath, "utf8"));
			assert.equal(raw.customFlag, true);
			assert.equal(raw.maxConcurrentWorkers, 7);

			// Invalid save rejects
			assert.throws(
				() => saveSwarmConfig(projectPath, { maxConcurrentWorkers: 0 }),
				/positive integer/,
			);

			// Corrupt file falls back to default without throwing
			await fs.writeFile(projectPath, "{not valid json", "utf8");
			const cfg = loadSwarmConfig({ cwd, agentDir, env: {} });
			assert.equal(cfg.maxConcurrentWorkers, DEFAULT_MAX_CONCURRENT_WORKERS);
			assert.equal(cfg.sources.maxConcurrentWorkers, "default");
		} finally {
			await fs.rm(root, { recursive: true, force: true }).catch(() => {});
		}
	});
});
