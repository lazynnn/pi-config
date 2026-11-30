import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import type { WorkspaceMode } from "./types.ts";

const execFileAsync = promisify(execFile);

export interface PreparedWorkspace {
	cwd: string;
	branch?: string;
	cleanup?: () => Promise<void>;
}

interface GitError extends Error {
	code?: string | number;
	stderr?: string;
}

function sanitizeSegment(value: string): string {
	const cleaned = value.trim().replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
	return cleaned || "swarm";
}

async function runGit(args: string[], cwd?: string): Promise<string> {
	try {
		const { stdout } = await execFileAsync("git", args, {
			cwd,
			encoding: "utf8",
			maxBuffer: 10 * 1024 * 1024,
		});
		return stdout.trim();
	} catch (err) {
		const gitErr = err as GitError;
		if (gitErr.code === "ENOENT") {
			throw new Error("git is not installed or not available on PATH; workspace isolation requires git.");
		}
		const detail = gitErr.stderr?.trim() || gitErr.message;
		throw new Error(`git ${args[0] ?? ""} failed: ${detail}`);
	}
}

async function ensureGitRepo(repoCwd: string, mode: WorkspaceMode): Promise<string> {
	// Verify git binary is available first
	await runGit(["--version"]);

	try {
		const topLevel = await runGit(["rev-parse", "--show-toplevel"], repoCwd);
		if (!topLevel) {
			throw new Error("empty git toplevel");
		}
		return topLevel;
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		if (msg.includes("not installed") || msg.includes("PATH")) {
			throw err;
		}
		throw new Error(
			`Directory "${repoCwd}" is not inside a git repository; workspace mode "${mode}" requires a git repository.`,
		);
	}
}

/**
 * Prepare a worker's working directory according to the requested WorkspaceMode.
 * - "inherit": shares the coordinator's working directory with no cleanup.
 * - "share": creates a git worktree on branch `swarm/<swarmId>/<workerName>` from HEAD.
 * - "branch": creates a local git clone and checks out `swarm/<swarmId>/<workerName>`.
 */
export async function prepareWorkspace(
	repoCwd: string,
	swarmId: string,
	workerName: string,
	mode: WorkspaceMode,
): Promise<PreparedWorkspace> {
	if (mode === "inherit") {
		return { cwd: repoCwd };
	}

	const repoRoot = await ensureGitRepo(repoCwd, mode);
	const safeSwarmId = sanitizeSegment(swarmId);
	const safeWorkerName = sanitizeSegment(workerName);
	const branch = `swarm/${safeSwarmId}/${safeWorkerName}`;
	const baseDir = path.join(os.tmpdir(), `pi-swarm-${safeSwarmId}`);
	const targetDir = path.join(baseDir, safeWorkerName);

	await fs.mkdir(baseDir, { recursive: true });

	const relFromRoot = path.relative(repoRoot, path.resolve(repoCwd));
	const resolveWorkerCwd = () =>
		relFromRoot && !relFromRoot.startsWith("..") ? path.join(targetDir, relFromRoot) : targetDir;

	if (mode === "share") {
		await runGit(["worktree", "add", "-b", branch, targetDir, "HEAD"], repoRoot);
		return {
			cwd: resolveWorkerCwd(),
			branch,
			cleanup: async () => {
				try {
					await runGit(["worktree", "remove", "--force", targetDir], repoRoot);
				} catch {
					// Best-effort removal; directory will still be removed below.
				}
				await fs.rm(targetDir, { recursive: true, force: true }).catch(() => {});
				try {
					await runGit(["worktree", "prune"], repoRoot);
				} catch {
					// Ignore prune errors during cleanup.
				}
			},
		};
	}

	if (mode === "branch") {
		await runGit(["clone", "--local", repoRoot, targetDir]);
		await runGit(["checkout", "-b", branch], targetDir);
		return {
			cwd: resolveWorkerCwd(),
			branch,
			cleanup: async () => {
				await fs.rm(targetDir, { recursive: true, force: true }).catch(() => {});
			},
		};
	}

	throw new Error(`Unsupported workspace mode: "${String(mode)}"`);
}
