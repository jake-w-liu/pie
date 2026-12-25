import { fauxAssistantMessage, fauxText, fauxThinking } from "@earendil-works/pi-ai/compat";
import { describe, expect, it, vi } from "vitest";
import type { AgentSessionEvent } from "../src/core/agent-session.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import { createInteractiveHarness, deferred } from "./tui-audit-helpers.ts";

function callPrivate(instance: object, name: string, ...args: unknown[]): unknown {
	const method = Reflect.get(instance, name) as (...methodArgs: unknown[]) => unknown;
	return method.call(instance, ...args);
}

describe("interactive confirmed regressions", () => {
	it("aborts a prompt interrupted during before_agent_start", async () => {
		const entered = deferred<void>();
		const release = deferred<void>();
		const harness = await createInteractiveHarness({
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", async () => {
						entered.resolve();
						await release.promise;
						return undefined;
					});
				},
			],
		});
		try {
			await callPrivate(harness.mode, "bindCurrentSessionExtensions");
			callPrivate(harness.mode, "setupKeyHandlers");
			harness.setResponses([fauxAssistantMessage("model was called")]);

			const prompt = harness.session.prompt("hello");
			await entered.promise;
			harness.editor.onEscape?.();
			release.resolve();

			await expect(prompt).rejects.toThrow("Prompt cancelled");
			expect(harness.getPendingResponseCount()).toBe(1);
			expect(harness.session.messages.some((message) => message.role === "assistant")).toBe(false);
		} finally {
			harness.cleanup();
		}
	}, 30_000);

	it("shuts down at once when an extension shortcut requests shutdown while idle", async () => {
		const harness = await createInteractiveHarness({
			extensionFactories: [
				(pi) => {
					pi.registerShortcut("alt+y", {
						description: "Quit",
						handler: (ctx) => {
							ctx.shutdown();
						},
					});
				},
			],
		});
		try {
			const shutdown = vi.fn(async () => {});
			Reflect.set(harness.mode, "shutdown", shutdown);
			await callPrivate(harness.mode, "bindCurrentSessionExtensions");
			expect(harness.session.isIdle).toBe(true);

			expect(harness.editor.onExtensionShortcut?.("\x1by")).toBe(true);

			expect(shutdown).toHaveBeenCalledTimes(1);
		} finally {
			harness.cleanup();
		}
	}, 30_000);

	it("renders one error for a failed manual compaction", async () => {
		const harness = await createInteractiveHarness();
		try {
			callPrivate(harness.mode, "subscribeToAgent");
			await callPrivate(harness.mode, "handleCompactCommand");

			const transcript = harness.chat.render(120).map(stripAnsi).join("\n");
			expect(transcript.match(/Error:/g)).toHaveLength(1);
			expect(transcript).toContain("Compaction failed: Nothing to compact");
		} finally {
			harness.cleanup();
		}
	}, 30_000);

	it("warns when a hidden-thinking reply ends without a response", async () => {
		const harness = await createInteractiveHarness({
			settings: { retry: { enabled: false }, hideThinkingBlock: true },
		});
		try {
			const notice = "The model ended its turn without a reply (no text or tool call).";
			const handle = Reflect.get(harness.mode, "handleEvent") as (event: AgentSessionEvent) => Promise<void>;
			const pending: Promise<void>[] = [];
			const unsubscribe = harness.session.subscribe((event) => {
				pending.push(handle.call(harness.mode, event));
			});
			try {
				harness.setResponses([fauxAssistantMessage([fauxThinking("private reasoning")])]);
				await harness.session.prompt("hello");
				await Promise.all(pending);
			} finally {
				unsubscribe();
			}

			const transcript = harness.chat.render(120).map(stripAnsi).join("\n");
			expect(transcript).not.toContain("private reasoning");
			expect(transcript).toContain("Thinking...");
			expect(transcript).toContain(notice);

			harness.chat.clear();
			harness.mode.renderInitialMessages();
			const rebuilt = harness.chat.render(120).map(stripAnsi).join("\n");
			expect(rebuilt).not.toContain("private reasoning");
			expect(rebuilt).toContain(notice);
		} finally {
			harness.cleanup();
		}
	}, 30_000);

	it("auto thinking visibility shows open models and collapses Claude in interactive transcripts", async () => {
		for (const { modelId, showReasoning } of [
			{ modelId: "deepseek-v4-flash", showReasoning: true },
			{ modelId: "claude-opus-4-8", showReasoning: false },
		]) {
			const harness = await createInteractiveHarness({
				models: [{ id: modelId }],
				settings: { retry: { enabled: false }, hideThinkingBlock: "auto" },
			});
			try {
				const handle = Reflect.get(harness.mode, "handleEvent") as (event: AgentSessionEvent) => Promise<void>;
				const pending: Promise<void>[] = [];
				const unsubscribe = harness.session.subscribe((event) => {
					pending.push(handle.call(harness.mode, event));
				});
				try {
					harness.setResponses([fauxAssistantMessage([fauxThinking("private reasoning"), fauxText("answer")])]);
					await harness.session.prompt("hello");
					await Promise.all(pending);
				} finally {
					unsubscribe();
				}

				const checkTranscript = (transcript: string, label: string) => {
					if (showReasoning) {
						expect(transcript, label).toContain("private reasoning");
						expect(transcript, label).not.toContain("Thinking...");
					} else {
						expect(transcript, label).not.toContain("private reasoning");
						expect(transcript, label).toContain("Thinking...");
					}
					expect(transcript, label).toContain("answer");
				};

				checkTranscript(harness.chat.render(120).map(stripAnsi).join("\n"), `${modelId} live`);
				harness.chat.clear();
				harness.mode.renderInitialMessages();
				checkTranscript(harness.chat.render(120).map(stripAnsi).join("\n"), `${modelId} rebuilt`);
			} finally {
				harness.cleanup();
			}
		}
	}, 30_000);

	it.each([
		{
			kind: "select",
			open: (harness: Awaited<ReturnType<typeof createInteractiveHarness>>, title: string) =>
				harness.context.select(title, ["chosen"]),
			submit: (harness: Awaited<ReturnType<typeof createInteractiveHarness>>) =>
				harness.tui.getFocusedComponent()?.handleInput?.("\r"),
			expected: "chosen",
		},
		{
			kind: "input",
			open: (harness: Awaited<ReturnType<typeof createInteractiveHarness>>, title: string) =>
				harness.context.input(title),
			submit: (harness: Awaited<ReturnType<typeof createInteractiveHarness>>) => {
				harness.tui.getFocusedComponent()?.handleInput?.("value");
				harness.tui.getFocusedComponent()?.handleInput?.("\r");
			},
			expected: "value",
		},
		{
			kind: "editor",
			open: (harness: Awaited<ReturnType<typeof createInteractiveHarness>>, title: string) =>
				harness.context.editor(title, "value"),
			submit: (harness: Awaited<ReturnType<typeof createInteractiveHarness>>) =>
				harness.tui.getFocusedComponent()?.handleInput?.("\r"),
			expected: "value",
		},
	])(
		"settles reset and superseded $kind dialogs",
		async ({ open, submit, expected }) => {
			const harness = await createInteractiveHarness();
			try {
				const resetDialog = open(harness, "reset");
				callPrivate(harness.mode, "resetExtensionUI");
				await expect(resetDialog).resolves.toBeUndefined();

				const superseded = open(harness, "first");
				const active = open(harness, "second");
				await expect(superseded).resolves.toBeUndefined();
				submit(harness);
				await expect(active).resolves.toBe(expected);
			} finally {
				harness.cleanup();
			}
		},
		30_000,
	);
});
