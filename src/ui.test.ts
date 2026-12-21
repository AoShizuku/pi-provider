import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext, KeybindingsManager, ProviderConfig, Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it } from "vitest";

import { Controller, type RegistryLike, type SessionLike } from "./controller.js";
import { loadModelsJson } from "./models-json.js";
import { Store } from "./store.js";
import { FormView } from "./ui/form.js";
import { modelForm } from "./ui/model-form.js";
import { openPanel } from "./ui/open.js";
import { providerForm } from "./ui/provider-form.js";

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

		// Enter on the first model → model form; Tab to Context (ID, Name, Label, Rank, Visible, Metadata, Lookup as, Context).
		press(panel, ENTER);
		await flush();
		const modelForm = ui.top();
		press(modelForm, TAB, TAB, TAB, TAB, TAB, TAB, TAB);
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

	it("manages built-in providers side by side: inspect, single edit, batch edit, reset, and b toggle", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-provider-ui-bi-"));
		const store = new Store(join(dir, "pi-provider"), dir);
		const registered = new Map<string, ProviderConfig>();
		const setModelCalls: Model<Api>[] = [];
		const overrides = () => loadModelsJson(store.modelsJsonPath).providers["openai-codex"]?.modelOverrides ?? {};
		const codexModels = () =>
			["gpt-6.3-astra", "gpt-6.2-astra"].map((id) => ({
				provider: "openai-codex",
				id,
				name: id,
				api: "openai-codex-responses",
				baseUrl: "https://chatgpt.com/backend-api",
				reasoning: true,
				input: ["text", "image"],
				contextWindow: overrides()[id]?.contextWindow ?? 272000,
				maxTokens: overrides()[id]?.maxTokens ?? 128000,
				cost: {
					input: 8,
					output: 40,
					cacheRead: 0.4,
					cacheWrite: 10,
					tiers: [{ inputTokensAbove: 272000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 }],
				},
			})) as unknown as Model<Api>[];
		const anthropicModel = {
			provider: "anthropic",
			id: "claude-opus-4-1",
			name: "Claude Opus 4.1",
			api: "anthropic-messages",
			baseUrl: "https://api.anthropic.com",
			reasoning: true,
			input: ["text", "image"],
			contextWindow: 200000,
			maxTokens: 32000,
			cost: { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
		} as unknown as Model<Api>;
		const all = () => [...codexModels(), anthropicModel];
		let active: Model<Api> | undefined = codexModels()[0];
		const controller = new Controller(store, {
			registerProvider: (name, config) => registered.set(name, config),
			unregisterProvider: (name) => registered.delete(name),
			setModel: async (model) => {
				active = model;
				setModelCalls.push(model);
				return true;
			},
		});
		controller.attach({
			modelRegistry: {
				getAll: all,
				getAvailable: codexModels,
				find: (p, id) => all().find((m) => m.provider === p && m.id === id),
				getProviderAuthStatus: (p) => (p === "openai-codex" ? { configured: true, source: "stored" } : { configured: false }),
				refresh: async () => ({ aborted: false, errors: new Map() }),
				complete: async () => ({ stopReason: "stop" }),
			},
			get model() {
				return active;
			},
		});
		controller.snapshot = { fetchedAt: Date.now(), providers: [] };

		const ui = fakeUi();
		const opened = openPanel(ui.ctx, controller, { tab: "providers" });
		const panel = ui.top();
		cleanups.push(() => panel.dispose?.());

		// Authenticated built-in shows by default; unauthenticated anthropic appears only after pressing b.
		expect(panel.render(120).join("\n")).toContain("openai-codex");
		expect(panel.render(120).join("\n")).not.toContain("anthropic");
		press(panel, "b");
		expect(panel.render(120).join("\n")).toContain("anthropic");
		press(panel, "b");
		expect(panel.render(120).join("\n")).not.toContain("anthropic");

		// e opens read-only built-in provider view.
		press(panel, "e");
		await flush();
		const roForm = ui.top();
		expect(roForm.render(120).join("\n")).toContain("openai-codex (built-in)");
		for (const width of [50, 79, 99, 140]) {
			for (const line of roForm.render(width)) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		}
		press(roForm, "\x1b");
		await flush();

		// Enter jumps to Models tab for openai-codex; Enter edits gpt-6.3-astra.
		press(panel, ENTER);
		expect(panel.render(120).join("\n")).toContain("built-in · 2 models");
		press(panel, ENTER);
		await flush();
		const mForm = ui.top();
		const beforeText = mForm.render(120).join("\n");
		expect(beforeText).toContain("gpt-6.3-astra (built-in)");
		expect(beforeText).toContain(">272K");
		expect(beforeText).toMatch(/^│   Tiers \(read-only\): /m);
		// Focus order: ID (readonly) -> Name -> Context
		press(mForm, TAB, TAB);
		press(mForm, ...Array(6).fill(BACKSPACE));
		type(mForm, "400k");
		expect(mForm.render(120).join("\n")).toContain("edited");
		for (const width of [50, 79, 99, 140]) {
			for (const line of mForm.render(width)) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		}
		press(mForm, CTRL_S);
		await flush();

		expect(existsSync(store.modelsJsonPath)).toBe(true);
		expect(overrides()["gpt-6.3-astra"]).toEqual({ contextWindow: 400000 });
		expect(setModelCalls).toHaveLength(1);
		expect(active?.contextWindow).toBe(400000);

		// Space marks both models, Enter opens builtinBatchForm → set Context to 500k.
		press(panel, " ", DOWN, " ", ENTER);
		await flush();
		const batch = ui.top();
		expect(batch.render(120).join("\n")).toContain("Edit 2 models · openai-codex (built-in)");
		type(batch, "500k");
		press(batch, CTRL_S);
		await flush();
		expect(overrides()).toEqual({
			"gpt-6.3-astra": { contextWindow: 500000 },
			"gpt-6.2-astra": { contextWindow: 500000 },
		});

		// x x on selected model resets its override without deleting the model.
		press(panel, "x");
		expect(panel.render(120).join("\n")).toContain("reset overrides");
		press(panel, "x");
		await flush();
		expect(overrides()["gpt-6.2-astra"]).toBeUndefined();
		expect(overrides()["gpt-6.3-astra"]).toEqual({ contextWindow: 500000 });

		// Tab back to Providers, x x resets remaining provider overrides.
		press(panel, TAB);
		press(panel, "x");
		expect(panel.render(120).join("\n")).toContain("reset 1 override");
		press(panel, "x");
		await flush();
		expect(loadModelsJson(store.modelsJsonPath).providers["openai-codex"]).toBeUndefined();
		expect(readFileSync(store.modelsJsonPath, "utf8")).toContain('"providers"');

		press(panel, "\x1b");
		await opened;
	});

	it("searches models with / or 、, clears the kept filter on esc before closing, and closes directly on q", async () => {
		const { controller } = setup();
		controller.saveProvider(
			{ id: "relay", name: "Relay", api: "anthropic-messages", baseUrl: "https://relay.example/v1", auth: { mode: "none" }, discovery: { mode: "manual" }, enabled: true },
			[
				{ id: "claude-opus-4-1", visible: true, origin: "manual", patch: {} },
				{ id: "mystery-model", visible: true, origin: "manual", patch: {} },
			],
		);
		const ui = fakeUi();
		const opened = openPanel(ui.ctx, controller, { tab: "models" });
		const panel = ui.top();
		cleanups.push(() => panel.dispose?.());

		press(panel, "/");
		type(panel, "mystery");
		expect(panel.render(120).join("\n")).toContain("1/2 models");
		expect(panel.render(120).join("\n")).toContain("mystery-model");
		expect(panel.render(120).join("\n")).not.toContain("claude-opus-4-1");
		press(panel, ENTER);
		expect(panel.render(120).at(-1)).toContain('/ search "mystery"');
		expect(panel.render(120).at(-1)).toContain("esc clear");

		// First esc clears the kept search filter without closing the panel.
		press(panel, "\x1b");
		expect(ui.calls[0]?.settled).toBe(false);
		expect(panel.render(120).join("\n")).toContain("claude-opus-4-1");

		// Chinese punctuation 、 also opens search; empty backspace leaves search; q closes directly.
		press(panel, "、");
		expect(panel.render(120).at(-1)).toContain("enter keep · esc clear");
		press(panel, BACKSPACE);
		expect(panel.render(120).at(-1)).toContain("/ search");
		press(panel, "q");
		await opened;
	});

	it("aligns value columns across text, choice and section rows, keeps Cost flush, and preserves long labels", () => {
		const { controller } = setup();
		controller.saveProvider(
			{ id: "ds", name: "DeepSeek", api: "anthropic-messages", baseUrl: "https://api.deepseek.com/anthropic", auth: { mode: "none" }, discovery: { mode: "manual" }, enabled: true },
			[
				{
					id: "deepseek-flash",
					visible: true,
					origin: "manual",
					patch: {
						reasoning: true,
						thinkingLevelMap: { off: "off", minimal: null, low: "low", medium: null, high: "high", xhigh: "xhigh", max: "max" },
						cost: { input: 0.3, output: 1.2, cacheRead: 0.01, cacheWrite: 0 },
					},
				},
			],
		);
		const entry = controller.provider("ds")!;
		const state = entry.models[0]!;
		const host = { requestRender: () => {}, terminal: { rows: 50 } };
		const plain = (line: string) => line.replace(/\x1b\[[0-9;]*m/g, "");
		const colOf = (rows: string[], match: string, token: string): number => {
			const line = rows.find((item) => item.includes(match));
			expect(line, `missing row matching ${match}`).toBeDefined();
			return plain(line!).indexOf(token);
		};

		const mForm = new FormView(host, theme, keybindings, modelForm(controller, entry, state, false, () => undefined), () => {});
		const lines = mForm.render(120);
		const thinkingLine = lines.find((line) => line.includes("Thinking levels"));
		expect(thinkingLine).toMatch(/│   ▸ Thinking levels {3}off · minimal ✗/);

		// TextRow, ChoiceRow and SectionRow all start their value text at the exact same column.
		const valueCol = colOf(lines, "Context", "128000");
		expect(colOf(lines, "Reasoning", "yes")).toBe(valueCol);
		expect(colOf(lines, "Thinking levels", "off · minimal ✗")).toBe(valueCol);
		expect(colOf(lines, "0.30", "0.30")).toBe(valueCol);
		expect(colOf(lines, "▸ Advanced", "headers · compat")).toBe(valueCol);

		// Focusing Reasoning puts ‹ in the 2-cell slot to the left without shifting `yes`.
		// Focus order: ID -> Name -> Label -> Rank -> Visible -> Metadata -> Lookup as -> Context -> Max output -> Input -> Reasoning.
		for (let i = 0; i < 10; i++) press(mForm, TAB);
		const focusedLines = mForm.render(120);
		const focusedReasoning = plain(focusedLines.find((line) => line.includes("Reasoning")) ?? "");
		expect(focusedReasoning).toContain("‹ yes ›");
		expect(focusedReasoning.indexOf("yes")).toBe(valueCol);

		// Expanding Thinking levels and focusing a LevelRow keeps its value aligned too.
		press(mForm, TAB, RIGHT, TAB);
		const expandedLines = mForm.render(120);
		const focusedOff = expandedLines.map(plain).find((line) => line.startsWith("│ ▎   off ")) ?? "";
		expect(focusedOff).toContain("‹ value ›");
		expect(focusedOff.indexOf("value")).toBe(valueCol);

		// Cost rows sit flush at col 2 alongside Limits / Capabilities fields.
		const costHeadingIndex = lines.findIndex((line) => line.includes("Cost  $ / 1M tokens"));
		expect(costHeadingIndex).toBeGreaterThan(0);
		expect(lines[costHeadingIndex + 1]).toMatch(/^│   Input {3,}/);
		expect(lines[costHeadingIndex + 2]).toMatch(/^│   Output {3,}/);
		expect(lines[costHeadingIndex + 3]).toMatch(/^│   Cache read {3,}/);
		expect(lines[costHeadingIndex + 4]).toMatch(/^│   Cache write {3,}/);

		// Exactly one blank line separates Cost from Advanced.
		const advIndex = lines.findIndex((line) => line.includes("▸ Advanced"));
		expect(advIndex).toBe(costHeadingIndex + 6);
		expect(lines[advIndex - 1]).toMatch(/^│ +│$/);
		expect(lines[advIndex]).toMatch(/^│   ▸ Advanced {3,}headers · compat/);

		// Expanding Compatibility in providerForm never truncates long indented labels or glues them to ‹ value ›.
		const { models: _models, ...fields } = entry;
		const pForm = new FormView(host, theme, keybindings, providerForm(controller, fields, "edit", () => undefined), () => {});
		// Focus Compatibility (Name, ID, Protocol, Base URL, Auth, Bearer, Headers, Discovery, Enabled -> Compatibility).
		for (let i = 0; i < 9; i++) press(pForm, TAB);
		press(pForm, RIGHT);
		// Move focus to Adaptive thinking (Cache on tools, Eager tool input, Adaptive thinking).
		press(pForm, TAB, TAB, TAB);
		const pLines = pForm.render(120);
		const adaptiveLine = pLines.find((line) => line.includes("Adaptive thinking"));
		expect(adaptiveLine).toBeDefined();
		expect(plain(adaptiveLine!)).toContain("  Adaptive thinking ‹ auto ›");
		expect(adaptiveLine).not.toContain("…");
		expect(colOf(pLines, "Adaptive thinking", "auto")).toBe(colOf(pLines, "Cache on tools", "auto"));
	});

	it("edits rank and label on custom models, registers them, searches by label, and accepts modifyOtherKeys", async () => {
		const { controller, registered } = setup();
		controller.saveProvider(
			{ id: "relay", name: "Relay", api: "anthropic-messages", baseUrl: "https://relay.example/v1", auth: { mode: "none" }, discovery: { mode: "manual" }, enabled: true },
			[
				{ id: "claude-opus-4-1", visible: true, origin: "manual", patch: {} },
				{ id: "backup-model", visible: true, origin: "manual", patch: {} },
			],
		);
		const ui = fakeUi();
		const opened = openPanel(ui.ctx, controller, { tab: "models" });
		const panel = ui.top();
		cleanups.push(() => panel.dispose?.());

		// Edit claude-opus-4-1: ID -> Name -> Label -> Rank.
		press(panel, ENTER);
		await flush();
		const form = ui.top();
		press(form, TAB, TAB);
		type(form, "primary");
		press(form, TAB);
		type(form, "-2");
		press(form, CTRL_S);
		await flush();

		expect(controller.provider("relay")?.models[0]?.patch).toEqual({ label: "primary", rank: -2 });
		expect(registered.get("relay")?.models?.[0]).toMatchObject({ id: "claude-opus-4-1", label: "primary", rank: -2 });

		// Search matches label and decodes xterm modifyOtherKeys shifted letters (Shift+P = \x1b[27;2;80~).
		press(panel, "/");
		press(panel, "\x1b[27;2;80~");
		type(panel, "rimary");
		const filtered = panel.render(120).join("\n");
		expect(filtered).toContain("search Primary");
		expect(filtered).toContain("claude-opus-4-1");
		expect(filtered).not.toContain("backup-model");

		press(panel, "\x1b", "\x1b");
		await opened;
	});
});
