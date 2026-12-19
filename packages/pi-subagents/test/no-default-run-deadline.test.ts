import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentConfig } from "../src/agents/agents.ts";
import { buildAsyncRunnerSteps } from "../src/runs/background/async-execution.ts";
import { drainOutstandingWork } from "../src/runs/background/auto-drain.ts";
import { type SubagentWaitDeps, type SubagentWaitParams, waitForSubagents } from "../src/runs/background/subagent-wait.ts";
import { resolveSingleAgentLaunchTimeout } from "../src/runs/foreground/subagent-executor.ts";
import type { Details, SubagentState } from "../src/shared/types.ts";

const HOUR_MS = 60 * 60 * 1000;
const roots: string[] = [];

afterEach(() => {
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function worker(defaultTimeoutMs?: number): AgentConfig {
	return {
		name: "worker",
		description: "test",
		systemPromptMode: "replace",
		inheritProjectContext: false,
		inheritGlobalContext: false,
		inheritSkills: false,
		systemPrompt: "",
		source: "user",
		filePath: "worker.md",
		...(defaultTimeoutMs !== undefined ? { defaultTimeoutMs } : {}),
	};
}

function state(): SubagentState {
	return { currentSessionId: "session", asyncJobs: new Map(), foregroundControls: new Map(), cleanupTimers: new Map(), completionSeen: new Map() } as unknown as SubagentState;
}

function done(text: string): AgentToolResult<Details> {
	return { content: [{ type: "text", text }], details: { mode: "management", results: [] } };
}

describe("runs have no built-in deadline", () => {
	it("leaves every launch kind without a deadline when nothing sets one", () => {
		expect(resolveSingleAgentLaunchTimeout({ agent: "worker", task: "t" }, false)).toEqual({});
		expect(resolveSingleAgentLaunchTimeout({ agent: "worker", task: "t" }, true)).toEqual({});
		expect(resolveSingleAgentLaunchTimeout({ chain: [{ agent: "worker", task: "t" }] }, false)).toEqual({});
		expect(resolveSingleAgentLaunchTimeout({ workflowScript: "return 1" }, true)).toEqual({});
	});

	it("honors explicit, config and alias deadlines", () => {
		expect(resolveSingleAgentLaunchTimeout({ agent: "worker", timeoutMs: 5_000 }, false)).toEqual({ timeoutMs: 5_000 });
		expect(resolveSingleAgentLaunchTimeout({ agent: "worker", maxRuntimeMs: 7_000 }, true)).toEqual({ timeoutMs: 7_000 });
		expect(resolveSingleAgentLaunchTimeout({ agent: "worker" }, false, 9_000)).toEqual({ timeoutMs: 9_000 });
		expect(resolveSingleAgentLaunchTimeout({ agent: "worker" }, true, 9_000)).toEqual({ timeoutMs: 9_000 });
		// A config default never bounds an async composite at the top level.
		expect(resolveSingleAgentLaunchTimeout({ workflowScript: "return 1" }, true, 9_000)).toEqual({});
	});

	it("gives an async runner step a deadline only when its agent declares one", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-no-deadline-"));
		roots.push(root);
		const build = (agent: AgentConfig) => buildAsyncRunnerSteps("run-1", {
			chain: [{ agent: "worker", task: "t" }],
			agents: [agent],
			ctx: { pi: {} as ExtensionAPI, cwd: root, currentSessionId: "session" },
			maxSubagentDepth: 1,
			asyncDir: path.join(root, "async"),
			unknownAgentDiagnosticContext: { cwd: root, scope: "both", directories: [], agents: [agent] },
		});
		const plain = build(worker());
		if ("error" in plain) throw new Error(plain.error);
		expect(plain.steps).toHaveLength(1);
		expect(plain.steps[0]).not.toHaveProperty("timeoutMs");

		const declared = build(worker(12_345));
		if ("error" in declared) throw new Error(declared.error);
		expect(declared.steps[0]).toMatchObject({ timeoutMs: 12_345 });
	});

	it("auto-drains past the former 30-minute limit without a deadline", async () => {
		let clock = 0;
		let remainingWaits = 3;
		const calls: Array<{ params: SubagentWaitParams; deps: SubagentWaitDeps }> = [];
		await drainOutstandingWork({
			state: state(),
			now: () => clock,
			hasWork: () => remainingWaits > 0,
			wait: async (params, _signal, deps) => {
				calls.push({ params, deps });
				clock += HOUR_MS;
				remainingWaits -= 1;
				return done("still running");
			},
		});
		expect(clock).toBe(3 * HOUR_MS);
		expect(calls).toHaveLength(3);
		for (const call of calls) {
			expect(call.params).not.toHaveProperty("timeoutMs");
			expect(call.deps.noDefaultTimeout).toBe(true);
		}
	});

	it("still enforces an explicit auto-drain deadline", async () => {
		let clock = 0;
		await expect(drainOutstandingWork({
			state: state(),
			timeoutMs: 1_000,
			now: () => clock,
			hasWork: () => true,
			wait: async () => {
				clock += 1_000;
				return done("still running");
			},
		})).rejects.toThrow(/Auto-drain timed out after 1000ms/);
	});

	it("waits without a deadline only when the caller asks for it", async () => {
		const activeUntil = 3 * HOUR_MS;
		const deps = (clock: { now: number }): SubagentWaitDeps => ({
			state: state(),
			now: () => clock.now,
			pollIntervalMs: 60_000,
			sleep: async (ms) => { clock.now += ms; },
			backgroundWork: {
				snapshot: (_session, nowMs) => ({
					providers: ["fixture"],
					items: nowMs < activeUntil ? [{ provider: "fixture", sessionId: "session", id: "job", label: "job", startedAt: 0 }] : [],
				}),
				wakeChannels: () => [],
			},
		});

		const unbounded = { now: 0 };
		const finished = await waitForSubagents({ all: true }, undefined, { ...deps(unbounded), noDefaultTimeout: true });
		expect(finished.isError).toBeUndefined();
		expect(unbounded.now).toBeGreaterThanOrEqual(activeUntil);

		// The public subagent_wait tool keeps its 30-minute wait; the run itself keeps going.
		const toolDefault = { now: 0 };
		const timedOut = await waitForSubagents({ all: true }, undefined, deps(toolDefault));
		expect(timedOut.isError).toBe(true);
		expect(toolDefault.now).toBe(30 * 60 * 1000);
	});
});
