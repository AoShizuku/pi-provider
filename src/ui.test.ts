import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ExtensionContext, KeybindingsManager, ProviderConfig, Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it } from "vitest";

import { Controller, type RegistryLike, type SessionLike } from "./controller.js";
import { Store } from "./store.js";
import { openPanel } from "./ui/open.js";

const SELECTED_BG = "\x1b[41m";
const theme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
	inverse: (text: string) => text,
	bg: (_color: string, text: string) => `${SELECTED_BG}${text}\x1b[0m`,
	getBgAnsi: () => SELECTED_BG,
} as unknown as Theme;
const KEYS: Record<string, string> = { "tui.select.cancel": "\x1b", "tui.select.up": "\x1b[A", "tui.select.down": "\x1b[B", "tui.select.confirm": "\r" };
const keybindings = { matches: (data: string, id: string) => KEYS[id] === data } as unknown as KeybindingsManager;

const ENTER = "\r";
const TAB = "\t";
const DOWN = "\x1b[B";
const RIGHT = "\x1b[C";
const BACKSPACE = "\x7f";
const CTRL_S = "\x13";

interface Component {
	render(width: number): string[];
	handleInput(data: string): void;
	dispose?(): void;
}

interface Call {
	overlay: boolean;
	component: Component;
	settled: boolean;
}

function fakeUi() {
	const calls: Call[] = [];
	const host = { requestRender: () => {}, terminal: { rows: 40 } };
	const custom = (factory: (...args: unknown[]) => Component, options?: { overlay?: boolean }) =>
		new Promise<unknown>((resolve) => {
			const call = { overlay: options?.overlay === true, settled: false } as Call;
			call.component = factory(host, theme, keybindings, (value: unknown) => {
				call.settled = true;
				call.component.dispose?.();
				resolve(value);
			});
			calls.push(call);
		});
	const top = () => {
		const open = calls.filter((call) => !call.settled);
		const last = open[open.length - 1];
		if (!last) throw new Error("nothing open");
		return last.component;
	};
	return { ctx: { ui: { custom } } as unknown as Pick<ExtensionContext, "ui">, calls, top };
}

const flush = async () => {
	for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

function type(component: Component, text: string): void {
	for (const char of text) component.handleInput(char);
}

function press(component: Component, ...keys: string[]): void {
	for (const key of keys) component.handleInput(key);
}

function setup() {
	const dir = mkdtempSync(join(tmpdir(), "pi-provider-ui-"));
	const registered = new Map<string, ProviderConfig>();
	const host = {
		registerProvider: (name: string, config: ProviderConfig) => registered.set(name, config),
		unregisterProvider: (name: string) => registered.delete(name),
	};
	const catalog = [
		{ provider: "anthropic", id: "claude-opus-4-1", api: "anthropic-messages", name: "Claude Opus 4.1", reasoning: true, input: ["text", "image"], contextWindow: 200000, maxTokens: 32000, cost: { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 } },
	];
	const registry: RegistryLike = {
		getAll: () => catalog as never,
		find: (provider, id) => (registered.get(provider)?.models?.some((model) => model.id === id) ? ({ provider, id } as never) : undefined),
		complete: async () => ({ stopReason: "stop" }),
	};
	const controller = new Controller(new Store(dir), host);
	controller.registerAll();
	const session: SessionLike = { modelRegistry: registry, model: undefined };
	controller.attach(session);
	return { controller, registered, dir };
}

describe("panel flows", () => {
	const cleanups: (() => void)[] = [];
	afterEach(() => {
		for (const cleanup of cleanups.splice(0)) cleanup();
	});

	it("adds a custom provider with manual ids, edits one model, batch-edits two, deletes one", async () => {
		const { controller, registered } = setup();
		// No network in tests: pretend the snapshot is fresh.
		controller.snapshot = { fetchedAt: Date.now(), providers: [] };
		const ui = fakeUi();
		const opened = openPanel(ui.ctx, controller, { tab: "providers" });
		const panel = ui.top();
		cleanups.push(() => panel.dispose?.());

		// a → preset picker; Enter on "Custom endpoint…" → provider form.
		press(panel, "a");
		await flush();
		press(ui.top(), ENTER);
		await flush();
		const form = ui.top();
		type(form, "Relay");
		press(form, TAB); // ID (auto: relay)
		press(form, TAB); // Protocol
		press(form, TAB); // Base URL
		type(form, "https://relay.example/v1");
		press(form, TAB); // Auth
		press(form, TAB); // Key
		type(form, "sk-test");
		press(form, TAB, TAB); // Bearer, Headers
		press(form, TAB, RIGHT); // Discovery → manual ids
		press(form, TAB); // Model IDs
		type(form, "claude-opus-4-1 mystery-model");
		press(form, CTRL_S);
		await flush();

		// The checklist: manual ids come pre-checked.
		const checklist = ui.top();
		expect(checklist.render(120).join("\n")).toContain("mystery-model");
		press(checklist, ENTER);
		await flush();

		const entry = controller.provider("relay");
		expect(entry?.models.map((model) => model.id)).toEqual(["claude-opus-4-1", "mystery-model"]);
		expect(entry?.auth).toEqual({ mode: "literal", value: "sk-test" });
		const config = registered.get("relay");
		expect(config?.apiKey).toBe("sk-test");
		// Metadata from pi's catalog (exact match), defaults for the unknown one.
		expect(config?.models?.map((model) => [model.id, (model as { contextWindow: number }).contextWindow])).toEqual([
			["claude-opus-4-1", 200000],
			["mystery-model", 128000],
		]);
		const panelLines = panel.render(120);
		const panelText = panelLines.join("\n");
		expect(panelText).toContain("Models");
		expect(panelText).toContain("⚠");
		// The tabs sit on the top edge; each provider's chapter opens with a divider of the same shape.
		expect(panelLines[0]).toMatch(/^─ Providers {2}Models ─+ .+ ─$/);
		expect(panelLines.some((line) => /^─ relay ─+ .+ · \d+\/2 ─$/.test(line))).toBe(true);

		// Enter on the first model → model form; Tab to Context (ID, Name, Visible, Metadata, Lookup as, Context).
		press(panel, ENTER);
		await flush();
		const modelForm = ui.top();
		press(modelForm, TAB, TAB, TAB, TAB, TAB);
		press(modelForm, ...Array(6).fill(BACKSPACE));
		type(modelForm, "64k");
		expect(modelForm.render(120).join("\n")).toContain("edited");
		press(modelForm, CTRL_S);
		await flush();
		expect(controller.provider("relay")?.models[0]?.patch).toEqual({ contextWindow: 64000 });
		expect((registered.get("relay")?.models?.[0] as { contextWindow: number }).contextWindow).toBe(64000);

		// Mark both, Enter → batch form; Tab past Visible and Context to Max output.
		press(panel, " ", DOWN, " ", ENTER);
		await flush();
		const batch = ui.top();
		expect(batch.render(120).join("\n")).toContain("Edit 2 models");
		press(batch, TAB, TAB);
		press(batch, ...Array(8).fill(BACKSPACE));
		type(batch, "8k");
		press(batch, CTRL_S);
		await flush();
		expect(controller.provider("relay")?.models.map((model) => model.patch.maxTokens)).toEqual([8000, 8000]);
		// The first model keeps its own context patch: batch only writes what changed.
		expect(controller.provider("relay")?.models[0]?.patch.contextWindow).toBe(64000);

		// x x deletes the selected model.
		press(panel, "x");
		expect(panel.render(120).join("\n")).toContain("press x again");
		press(panel, "x");
		expect(controller.provider("relay")?.models.map((model) => model.id)).toEqual(["claude-opus-4-1"]);

		press(panel, "\x1b");
		await opened;
	});

	it("keeps models when the provider form is saved, and esc twice discards edits", async () => {
		const { controller } = setup();
		controller.saveProvider(
			{ id: "local", name: "Local", api: "openai-completions", baseUrl: "http://localhost:8000/v1", auth: { mode: "none" }, discovery: { mode: "endpoint" }, enabled: true },
			[{ id: "qwen", visible: true, origin: "discovered", patch: { contextWindow: 32000 } }],
		);
		const ui = fakeUi();
		const opened = openPanel(ui.ctx, controller, { tab: "providers" });
		const panel = ui.top();
		cleanups.push(() => panel.dispose?.());

		press(panel, "e");
		await flush();
		const form = ui.top();
		type(form, " LLM");
		press(form, CTRL_S);
		await flush();
		expect(controller.provider("local")?.name).toBe("Local LLM");
		expect(controller.provider("local")?.models[0]?.patch).toEqual({ contextWindow: 32000 });

		press(panel, "e");
		await flush();
		const second = ui.top();
		type(second, "!!");
		press(second, "\x1b");
		expect(second.render(100).join("\n")).toContain("esc again to discard");
		press(second, "\x1b");
		await flush();
		expect(controller.provider("local")?.name).toBe("Local LLM");

		press(panel, "\x1b");
		await opened;
	});

	it("renders every view inside the width", async () => {
		const { controller } = setup();
		controller.saveProvider(
			{ id: "relay-with-a-really-long-identifier", name: "Relay", api: "anthropic-messages", baseUrl: "https://relay.example/v1", auth: { mode: "env", name: "RELAY_KEY" }, discovery: { mode: "endpoint" }, enabled: true },
			[
				{ id: "claude-opus-4-1", visible: true, origin: "discovered", patch: {} },
				{ id: "an-extremely-long-model-identifier-that-goes-on-and-on", visible: false, origin: "manual", patch: { maxTokens: 1000 } },
			],
		);
		const ui = fakeUi();
		const opened = openPanel(ui.ctx, controller, { tab: "providers" });
		const panel = ui.top();
		cleanups.push(() => panel.dispose?.());
		const check = (component: Component) => {
			for (const width of [50, 79, 99, 140]) {
				for (const line of component.render(width)) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			}
		};
		check(panel);
		press(panel, TAB);
		check(panel);
		press(panel, ENTER);
		await flush();
		const form = ui.top();
		for (let i = 0; i < 20; i++) {
			check(form);
			press(form, TAB);
		}
		press(form, "\x1b");
		await flush();
		press(panel, "\x1b");
		await opened;
	});
});
