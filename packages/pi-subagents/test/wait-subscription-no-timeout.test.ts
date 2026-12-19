import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupAsyncRetention } from "../src/runs/background/async-retention.ts";
import { updateTerminalRunIndex } from "../src/runs/background/terminal-run-index.ts";
import { createWaitSubscriptionManager, formatWaitSubscriptions } from "../src/runs/background/wait-subscriptions.ts";
import type { AsyncStatus, SubagentState, WaitSubscriptionRecord } from "../src/shared/types.ts";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const SESSION = "/sessions/owner.jsonl";
const OTHER_SESSION = "/sessions/other.jsonl";
const RUN_ID = "11111111-2222-4333-8444-555555555555";
const roots: string[] = [];

afterEach(() => {
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function layout() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-no-timeout-"));
	roots.push(root);
	const dirs = {
		asyncDirRoot: path.join(root, "async"),
		resultsDir: path.join(root, "results"),
		subscriptionsDir: path.join(root, "wait-subscriptions"),
	};
	for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true });
	return dirs;
}

// A live owner rewrites a running status at least every ASYNC_STATUS_HEARTBEAT_MS, so a fixture
// that advances the clock while the run is running passes the refresh time as updatedAt.
function writeRun(asyncDirRoot: string, state: AsyncStatus["state"], startedAt: number, updatedAt = startedAt): void {
	const runDir = path.join(asyncDirRoot, RUN_ID);
	fs.mkdirSync(runDir, { recursive: true });
	const status = {
		runId: RUN_ID, sessionId: SESSION, mode: "single", state, pid: 424242,
		startedAt, lastUpdate: updatedAt, ...(state === "running" ? {} : { endedAt: updatedAt }), steps: [],
	};
	fs.writeFileSync(path.join(runDir, "status.json"), JSON.stringify(status));
}

function harness(dirs: ReturnType<typeof layout>, sessionId: string, clock: { now: number }, alive: (pid: number) => boolean) {
	const sent: string[] = [];
	const state = { currentSessionId: sessionId, waitSubscriptions: new Map() } as unknown as SubagentState;
	const pi = { events: { on: () => () => {} }, sendMessage(message: { content: string }) { sent.push(message.content); } };
	const kill = (pid: number) => {
		if (alive(pid)) return true;
		throw Object.assign(new Error("no such process"), { code: "ESRCH" });
	};
	const manager = createWaitSubscriptionManager(pi as never, state, { ...dirs, now: () => clock.now, pollIntervalMs: 1_000_000, kill });
	return { manager, sent, state };
}

describe("non-blocking wait subscriptions without a timeout", () => {
	it("persist no expiry and record the arming process", () => {
		const dirs = layout();
		const clock = { now: 1_000 };
		writeRun(dirs.asyncDirRoot, "running", clock.now);
		const { manager, state } = harness(dirs, SESSION, clock, () => true);
		const record = manager.arm({ targetKind: "async", runId: RUN_ID, requestedId: RUN_ID });
		manager.dispose();
		expect(record.expiresAt).toBeUndefined();
		expect(record.ownerPid).toBe(process.pid);
		const persisted = JSON.parse(fs.readFileSync(path.join(dirs.subscriptionsDir, `${record.token}.json`), "utf-8")) as WaitSubscriptionRecord;
		expect(persisted).not.toHaveProperty("expiresAt");
		state.waitSubscriptions = new Map([[record.token, record]]);
		expect(formatWaitSubscriptions(state, clock.now)).toContain("no timeout");
	});

	it("wake their session when the run ends, however long it takes", () => {
		const dirs = layout();
		const clock = { now: 1_000 };
		writeRun(dirs.asyncDirRoot, "running", clock.now);
		const { manager, sent } = harness(dirs, SESSION, clock, () => true);
		manager.arm({ targetKind: "async", runId: RUN_ID, requestedId: RUN_ID });
		const startedAt = clock.now;
		clock.now += 50 * HOUR_MS;
		writeRun(dirs.asyncDirRoot, "running", startedAt, clock.now);
		manager.reconcile();
		expect(sent).toEqual([]);
		writeRun(dirs.asyncDirRoot, "complete", startedAt, clock.now);
		manager.reconcile();
		manager.dispose();
		expect(sent).toHaveLength(1);
		expect(sent[0]).toContain(": completed.");
	});

	it("still time out when the caller gives a timeout", () => {
		const dirs = layout();
		const clock = { now: 1_000 };
		writeRun(dirs.asyncDirRoot, "running", clock.now);
		const { manager, sent } = harness(dirs, SESSION, clock, () => true);
		const record = manager.arm({ targetKind: "async", runId: RUN_ID, requestedId: RUN_ID, timeoutMs: 10_000 });
		expect(record.expiresAt).toBe(11_000);
		clock.now += 10_000;
		manager.reconcile();
		manager.dispose();
		expect(sent).toHaveLength(1);
		expect(sent[0]).toContain(": timed out.");
	});

	it("are kept for another session while their async run is active and swept a day after it ends", () => {
		const dirs = layout();
		const clock = { now: 1_000 };
		writeRun(dirs.asyncDirRoot, "running", clock.now);
		const owner = harness(dirs, SESSION, clock, () => true);
		const record = owner.manager.arm({ targetKind: "async", runId: RUN_ID, requestedId: RUN_ID });
		owner.manager.dispose();
		const file = path.join(dirs.subscriptionsDir, `${record.token}.json`);

		const startedAt = clock.now;
		clock.now += 3 * DAY_MS;
		writeRun(dirs.asyncDirRoot, "running", startedAt, clock.now);
		const other = harness(dirs, OTHER_SESSION, clock, () => true);
		other.manager.restore();
		expect(fs.existsSync(file)).toBe(true);

		writeRun(dirs.asyncDirRoot, "complete", startedAt, clock.now);
		clock.now += DAY_MS - 1;
		other.manager.restore();
		expect(fs.existsSync(file)).toBe(true);
		clock.now += 1;
		other.manager.restore();
		other.manager.dispose();
		expect(fs.existsSync(file)).toBe(false);
		expect(other.sent).toEqual([]);
	});

	it("keep a foreground wait while its arming process lives and sweep it once that process has exited", () => {
		const dirs = layout();
		const clock = { now: 1_000 };
		let ownerAlive = true;
		const owner = harness(dirs, SESSION, clock, () => ownerAlive);
		const record = owner.manager.arm({ targetKind: "foreground", runId: RUN_ID, requestedId: RUN_ID });
		owner.manager.dispose();
		const file = path.join(dirs.subscriptionsDir, `${record.token}.json`);

		const other = harness(dirs, OTHER_SESSION, clock, () => ownerAlive);
		clock.now += 5 * DAY_MS;
		other.manager.restore();
		expect(fs.existsSync(file)).toBe(true);
		ownerAlive = false;
		other.manager.restore();
		other.manager.dispose();
		expect(fs.existsSync(file)).toBe(false);
	});

	it("are kept for another session while their run waits in the queue for days", () => {
		const dirs = layout();
		const clock = { now: 1_000 };
		writeRun(dirs.asyncDirRoot, "running", clock.now);
		const owner = harness(dirs, SESSION, clock, () => true);
		const record = owner.manager.arm({ targetKind: "async", runId: RUN_ID, requestedId: RUN_ID });
		owner.manager.dispose();
		const file = path.join(dirs.subscriptionsDir, `${record.token}.json`);
		// A queued run has no runner PID yet, so reconciliation leaves its old lastUpdate as is.
		const queued = { runId: RUN_ID, sessionId: SESSION, mode: "single", state: "queued", startedAt: clock.now, lastUpdate: clock.now, steps: [] };
		fs.writeFileSync(path.join(dirs.asyncDirRoot, RUN_ID, "status.json"), JSON.stringify(queued));

		clock.now += 3 * DAY_MS;
		const other = harness(dirs, OTHER_SESSION, clock, () => true);
		other.manager.restore();
		other.manager.dispose();
		expect(fs.existsSync(file)).toBe(true);
	});

	it("let retention run while they reference an active run", async () => {
		const dirs = layout();
		const old = Date.now() - 40 * DAY_MS;
		const oldRunId = "0198e6a1-1111-7000-8000-000000000000";
		const oldRunDir = path.join(dirs.asyncDirRoot, oldRunId);
		fs.mkdirSync(oldRunDir, { recursive: true });
		const oldStatus = { runId: oldRunId, sessionId: SESSION, state: "complete", mode: "single", startedAt: old, endedAt: old, lastUpdate: old, steps: [] };
		fs.writeFileSync(path.join(oldRunDir, "status.json"), JSON.stringify(oldStatus));
		updateTerminalRunIndex(oldRunDir, oldStatus as AsyncStatus);
		fs.utimesSync(path.join(oldRunDir, "status.json"), old / 1_000, old / 1_000);
		fs.utimesSync(oldRunDir, old / 1_000, old / 1_000);
		const referencedRunDir = path.join(dirs.asyncDirRoot, RUN_ID);
		fs.mkdirSync(referencedRunDir, { recursive: true });
		fs.writeFileSync(path.join(referencedRunDir, "status.json"), JSON.stringify({ ...oldStatus, runId: RUN_ID }));
		updateTerminalRunIndex(referencedRunDir, { ...oldStatus, runId: RUN_ID } as AsyncStatus);
		fs.utimesSync(path.join(referencedRunDir, "status.json"), old / 1_000, old / 1_000);
		fs.utimesSync(referencedRunDir, old / 1_000, old / 1_000);
		const record: WaitSubscriptionRecord = { version: 1, token: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", sessionId: SESSION, targetKind: "async", runId: RUN_ID, requestedId: RUN_ID, createdAt: Date.now(), ownerPid: process.pid };
		fs.writeFileSync(path.join(dirs.subscriptionsDir, `${record.token}.json`), JSON.stringify(record));

		const result = await cleanupAsyncRetention({ asyncDirRoot: dirs.asyncDirRoot, resultsDir: dirs.resultsDir, waitSubscriptionsDir: dirs.subscriptionsDir, now: () => Date.now() });
		expect(result.skipped["wait-references-unknown"]).toBeUndefined();
		expect(result.deletedRuns).toBe(1);
		expect(fs.existsSync(oldRunDir)).toBe(false);
		expect(fs.existsSync(referencedRunDir)).toBe(true);
	});
});
