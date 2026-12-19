import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSubagentExecutor } from "../src/runs/foreground/subagent-executor.ts";
import { createRunFanoutBudget } from "../src/runs/shared/run-fanout-budget.ts";
import { DIRS, type AsyncStatus, type SubagentState } from "../src/shared/types.ts";

// A long silent tool call changes nothing in a run's status. Its owner must still rewrite
// status.json, or stale-run reconciliation marks the healthy run failed once the status is a
// day old. These tests shorten the heartbeat and keep the run silent for many intervals.
const HEARTBEAT_MS = 100;
const SILENT_MS = 2_000;
// Without a heartbeat a silent run shows at most two lastUpdate values (step start and child
// start); with one it shows about SILENT_MS / HEARTBEAT_MS. Five leaves room for a loaded host.
const MIN_SILENT_REFRESHES = 5;

const runnerPath = fileURLToPath(new URL("../src/runs/background/subagent-runner.ts", import.meta.url));
const cleanup: string[] = [];
const originalDirs = { ...DIRS };
const workflowStates: SubagentState[] = [];

afterEach(async () => {
	for (const state of workflowStates.splice(0)) {
		for (const controller of state.workflowControllers?.values() ?? []) controller.abort();
		await vi.waitFor(() => expect(state.workflowControllers?.size ?? 0).toBe(0), { timeout: 10_000 });
	}
	Object.assign(DIRS, originalDirs);
	for (const target of cleanup.splice(0)) fs.rmSync(target, { recursive: true, force: true });
});

function temporaryRoot(): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-status-heartbeat-"));
	cleanup.push(root);
	return root;
}

function readStatusFile(statusPath: string): AsyncStatus | undefined {
	try {
		return JSON.parse(fs.readFileSync(statusPath, "utf-8")) as AsyncStatus;
	} catch {
		return undefined;
	}
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("async run status heartbeat", () => {
	it("an async runner rewrites status.json while its child is silent", async () => {
		const root = temporaryRoot();
		const asyncDir = path.join(root, "async", "silent-run");
		const resultsDir = path.join(root, "results");
		const cwd = path.join(root, "cwd");
		const home = path.join(root, "home");
		const marks = path.join(root, "marks");
		for (const directory of [asyncDir, resultsDir, cwd, home, marks]) fs.mkdirSync(directory, { recursive: true });
		const fakePi = path.join(root, "fake-pi.mjs");
		fs.writeFileSync(fakePi, `#!/usr/bin/env node
import * as fs from "node:fs";
const marks = process.env.FAKE_PI_MARK_DIR;
fs.writeFileSync(marks + "/silent-start", "");
setTimeout(() => {
	fs.writeFileSync(marks + "/silent-end", "");
	process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop", model: "fake/model" } }) + "\\n");
}, ${SILENT_MS});
`);
		fs.chmodSync(fakePi, 0o755);
		const budget = createRunFanoutBudget("silent-run", 50);
		cleanup.push(budget.directory);
		const configPath = path.join(root, "runner-config.json");
		fs.writeFileSync(configPath, JSON.stringify({
			id: "silent-run",
			mode: "single",
			steps: [{ task: "go", agent: "worker", inheritProjectContext: false, inheritGlobalContext: false, inheritSkills: false }],
			resultPath: path.join(resultsDir, "silent-run.json"),
			cwd,
			placeholder: "{previous}",
			asyncDir,
			sessionId: "session-1",
			runnerProcessInstanceId: "runner-process-1",
			runFanoutBudget: budget,
			statusHeartbeatMs: HEARTBEAT_MS,
		}));
		const child = spawn(process.execPath, [runnerPath, configPath], {
			cwd,
			env: { ...process.env, HOME: home, FAKE_PI_MARK_DIR: marks, PI_SUBAGENT_PI_BINARY: fakePi },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stderr = "";
		child.stderr.on("data", (chunk) => { stderr += String(chunk); });
		const exited = new Promise<number | null>((resolve, reject) => {
			child.once("error", reject);
			child.once("close", resolve);
		});

		const statusPath = path.join(asyncDir, "status.json");
		const silentEnd = path.join(marks, "silent-end");
		const silentUpdates = new Set<number>();
		let closed = false;
		void exited.finally(() => { closed = true; });
		while (!closed && !fs.existsSync(silentEnd)) {
			if (fs.existsSync(path.join(marks, "silent-start"))) {
				const status = readStatusFile(statusPath);
				// Only count statuses read while the child was still silent.
				if (status?.state === "running" && status.lastUpdate !== undefined && !fs.existsSync(silentEnd)) silentUpdates.add(status.lastUpdate);
			}
			await sleep(10);
		}

		expect(await exited, stderr).toBe(0);
		expect(readStatusFile(statusPath)?.state).toBe("complete");
		expect(silentUpdates.size).toBeGreaterThanOrEqual(MIN_SILENT_REFRESHES);
	}, 30_000);

	it("an in-process async workflow rewrites status.json while its script is silent and stops when it ends", async () => {
		const root = temporaryRoot();
		Object.assign(DIRS, { async: path.join(root, "async"), results: path.join(root, "results"), chain: path.join(root, "chain"), artifacts: path.join(root, "artifacts") });
		const budget = createRunFanoutBudget("heartbeat-workflow", 4);
		cleanup.push(budget.directory);
		const state = { baseCwd: root, currentSessionId: "offline-session", asyncJobs: new Map(), foregroundControls: new Map(), lastForegroundControlId: null,
			cleanupTimers: new Map(), lastUiContext: null, poller: null, completionSeen: new Map(), watcher: null, watcherRestartTimer: null,
			resultFileCoalescer: { schedule: () => false, clear: () => {} } } as unknown as SubagentState;
		workflowStates.push(state);
		const ctx = { cwd: root, hasUI: false, isProjectTrusted: () => true,
			sessionManager: { getSessionId: () => "offline-session", getSessionFile: () => path.join(root, "parent.jsonl") } } as unknown as ExtensionContext;
		const executor = createSubagentExecutor({ pi: {} as ExtensionAPI, state, config: { artifactDir: "project" }, asyncByDefault: true,
			tempArtifactsDir: path.join(root, "artifacts"), getSubagentSessionRoot: () => path.join(root, "sessions"), expandTilde: (value) => value,
			discoverAgents: () => ({ agents: [] }), statusHeartbeatMs: HEARTBEAT_MS });
		// The script runs in a Worker: busy-waiting there leaves the host's event loop free while
		// the workflow produces no trace, child or emit events.
		const receipt = await executor.execute("offline-parent-call", { workflowScript: `var end = Date.now() + ${SILENT_MS}; while (Date.now() < end) {}\nreturn 1;`,
			async: true, mission: false, output: false, workflowParentRunId: "offline-parent", runFanoutBudget: budget }, new AbortController().signal, undefined, ctx);
		expect(receipt.isError).not.toBe(true);
		const runId = receipt.details.asyncId!;
		const statusPath = path.join(receipt.details.asyncDir!, "status.json");

		const runningUpdates = new Set<number>();
		while (state.workflowControllers?.has(runId)) {
			const status = readStatusFile(statusPath);
			if (status?.state === "running" && status.lastUpdate !== undefined) runningUpdates.add(status.lastUpdate);
			await sleep(10);
		}
		const final = fs.readFileSync(statusPath, "utf-8");
		expect((JSON.parse(final) as AsyncStatus).state).toBe("complete");
		expect(runningUpdates.size).toBeGreaterThanOrEqual(MIN_SILENT_REFRESHES);
		// A finished workflow is never rewritten by the heartbeat.
		await sleep(5 * HEARTBEAT_MS);
		expect(fs.readFileSync(statusPath, "utf-8")).toBe(final);
	}, 30_000);
});
