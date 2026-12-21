import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { escapeLiteral, resolveAuth, resolveValue, toPiApiKey } from "./auth.js";
import { discoverModels, extractIds, modelListUrls } from "./discover.js";
import { MetaIndex, normalizeId, type PiModelLike, pickAuto, resolveMeta } from "./metadata.js";
import { npmToApi, parseModelsDev, presetsFrom } from "./models-dev.js";
import { cleanOverride } from "./models-json.js";
import { effective, formatTokens, parseTokens, providerConfig, prunePatch } from "./resolve.js";
import { checkConfig, Store } from "./store.js";
import type { ModelState, ProviderEntry } from "./types.js";

const piModel = (provider: string, id: string, contextWindow = 200000, extra: Partial<PiModelLike> = {}): PiModelLike => ({
	provider,
	id,
	name: id.toUpperCase(),
	reasoning: true,
	thinkingLevelMap: { minimal: null },
	input: ["text", "image"],
	contextWindow,
	maxTokens: 64000,
	cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
	...extra,
});

const devCatalog = parseModelsDev({
	deepseek: {
		id: "deepseek",
		name: "DeepSeek",
		npm: "@ai-sdk/openai-compatible",
		api: "https://api.deepseek.com",
		models: {
			"deepseek-chat": { id: "deepseek-chat", name: "DeepSeek Chat", reasoning: false, modalities: { input: ["text"] }, limit: { context: 128000, output: 8192 }, cost: { input: 0.27, output: 1.1, cache_read: 0.07 } },
		},
	},
	minimax: { id: "minimax", name: "MiniMax", npm: "@ai-sdk/anthropic", api: "https://api.minimax.io/anthropic/v1", models: {} },
	anthropic: { id: "anthropic", name: "Anthropic", npm: "@ai-sdk/anthropic", models: { "claude-x": { id: "claude-x", limit: { context: 200000, output: 32000 } } } },
});

describe("auth values", () => {
	it("escapes literals so pi's template parser returns them unchanged", () => {
		for (const literal of ["sk-plain", "$weird$key", "!bang", "a$$b", "x${Y}"]) {
			expect(resolveValue(escapeLiteral(literal), {})).toEqual({ ok: true, value: literal });
		}
		expect(toPiApiKey({ mode: "env", name: "RELAY_KEY" })).toBe("$RELAY_KEY");
		expect(toPiApiKey({ mode: "command", command: "op read x" })).toBe("!op read x");
	});

	it("resolves env references and reports missing ones", () => {
		expect(resolveAuth({ mode: "env", name: "K" }, { K: "v" })).toEqual({ ok: true, value: "v" });
		expect(resolveAuth({ mode: "env", name: "K" }, {})).toEqual({ ok: false, error: "$K is not set" });
		expect(resolveValue("Bearer ${K}", { K: "v" })).toEqual({ ok: true, value: "Bearer v" });
	});
});

describe("metadata matching", () => {
	it("normalizes vendor prefixes, suffixes and dates", () => {
		expect(normalizeId("anthropic/Claude-Sonnet-4-5-20250929")).toBe("claude-sonnet-4-5");
		expect(normalizeId("models/gemini-2.5-pro")).toBe("gemini-2-5-pro");
		expect(normalizeId("anthropic/claude-opus-4.1")).toBe(normalizeId("claude-opus-4-1@20250805"));
		expect(normalizeId("deepseek/deepseek-r1:free")).toBe("deepseek-r1");
		expect(normalizeId("gpt-4o-latest")).toBe("gpt-4o");
	});

	it("applies exact and normalized matches, prefers the preset's models.dev provider, never fuzzy", () => {
		const index = new MetaIndex([piModel("openrouter", "deepseek/deepseek-chat", 64000)], devCatalog);
		const exact = resolveMeta(index, { id: "deepseek-chat" }, "deepseek");
		expect(exact.meta?.ref).toEqual({ kind: "models.dev", provider: "deepseek", id: "deepseek-chat" });
		expect(exact.meta?.match).toBe("exact");
		// gpt-4o-mini must not borrow gpt-4o's numbers.
		const fuzzyOnly = new MetaIndex([piModel("openai", "gpt-4o-mini")], []);
		expect(resolveMeta(fuzzyOnly, { id: "gpt-4o" }, undefined).meta).toBeUndefined();
		expect(fuzzyOnly.candidates("gpt-4o").map((candidate) => candidate.match)).toEqual(["fuzzy"]);
	});

	it("trusts pi's catalog and first-party vendors over gateways, whatever the match", () => {
		const gateways = parseModelsDev({
			helicone: { id: "helicone", models: { "claude-x": { id: "claude-x", limit: { context: 100000, output: 4096 } } } },
			anthropic: { id: "anthropic", models: { "claude-x": { id: "claude-x", limit: { context: 200000, output: 64000 } } } },
		});
		const withPi = new MetaIndex([piModel("anthropic", "claude-x-20250101")], gateways);
		expect(resolveMeta(withPi, { id: "claude-x" }, undefined).meta?.ref).toEqual({ kind: "pi", provider: "anthropic", id: "claude-x-20250101" });
		const devOnly = new MetaIndex([piModel("anthropic", "unrelated")], gateways);
		expect(resolveMeta(devOnly, { id: "claude-x" }, undefined).meta?.ref.provider).toBe("anthropic");
	});

	it("flags ties that disagree as ambiguous instead of picking one", () => {
		const index = new MetaIndex([piModel("a", "vendor/m1", 100000), piModel("b", "other/m1", 200000)], []);
		const result = pickAuto(index.candidates("m1"));
		expect(result).toEqual({ ambiguous: true });
	});

	it("honours a pin, a lookup alias and none", () => {
		const index = new MetaIndex([piModel("anthropic", "claude-opus-4-1")], devCatalog);
		expect(resolveMeta(index, { id: "opus", lookup: "claude-opus-4-1" }, undefined).meta?.ref.id).toBe("claude-opus-4-1");
		expect(resolveMeta(index, { id: "claude-opus-4-1", source: { kind: "none" } }, undefined).meta).toBeUndefined();
		const pinned = resolveMeta(index, { id: "whatever", source: { kind: "models.dev", provider: "deepseek", id: "deepseek-chat" } }, undefined);
		expect(pinned.meta?.match).toBe("pinned");
	});
});

describe("models.dev", () => {
	it("maps npm packages to pi APIs and builds presets only for providers with a URL", () => {
		expect(npmToApi("@ai-sdk/anthropic")).toBe("anthropic-messages");
		expect(npmToApi("@ai-sdk/openai-compatible")).toBe("openai-completions");
		const presets = presetsFrom({ fetchedAt: 0, providers: devCatalog }, new Set(["deepseek"]));
		expect(presets.map((preset) => [preset.id, preset.api, preset.builtin])).toEqual([
			["deepseek", "openai-completions", true],
			["minimax", "anthropic-messages", false],
		]);
		expect(devCatalog[0]?.models[0]?.fields.cost).toEqual({ input: 0.27, output: 1.1, cacheRead: 0.07, cacheWrite: 0 });
	});
});

describe("effective values", () => {
	const model: ModelState = { id: "m", visible: true, origin: "discovered", patch: { maxTokens: 9000, cost: { input: 1 } } };
	const meta = { ref: { kind: "pi" as const, provider: "x", id: "m" }, match: "exact" as const, fields: { contextWindow: 200000, maxTokens: 64000, reasoning: true, cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 } } };

	it("layers default < metadata < patch and records the origin of each field", () => {
		const { fields, origin } = effective(model, meta);
		expect(fields.contextWindow).toBe(200000);
		expect(origin.contextWindow).toBe("pi");
		expect(fields.maxTokens).toBe(9000);
		expect(origin.maxTokens).toBe("edited");
		expect(origin["cost.input"]).toBe("edited");
		expect(origin["cost.output"]).toBe("pi");
		expect(effective(model, undefined).origin.contextWindow).toBe("default");
	});

	it("prunes patch values equal to the layer below", () => {
		expect(prunePatch({ ...model, patch: { contextWindow: 200000, maxTokens: 9000, cost: { input: 3 } } }, meta)).toEqual({ maxTokens: 9000 });
	});

	it("builds a registration with provider compat folded into every model, skipping hidden ones", () => {
		const entry: ProviderEntry = {
			id: "relay",
			name: "Relay",
			api: "openai-completions",
			baseUrl: "https://relay.example/v1",
			auth: { mode: "literal", value: "$k" },
			compat: { supportsDeveloperRole: false },
			discovery: { mode: "endpoint" },
			enabled: true,
			models: [model, { id: "gone", visible: false, origin: "manual", patch: {} }],
		};
		const config = providerConfig(entry, () => meta);
		expect(config?.apiKey).toBe("$$k");
		expect(config?.models?.map((item) => item.id)).toEqual(["m"]);
		expect(config?.models?.[0]).toMatchObject({ contextWindow: 200000, maxTokens: 9000, reasoning: true, compat: { supportsDeveloperRole: false } });
		expect(providerConfig({ ...entry, enabled: false }, () => meta)).toBeUndefined();
	});

	it("parses and formats token counts", () => {
		expect(parseTokens("128k")).toBe(128000);
		expect(parseTokens("1.5M")).toBe(1500000);
		expect(parseTokens("131072")).toBe(131072);
		expect(parseTokens("lots")).toBeUndefined();
		expect(formatTokens(131072)).toBe("131K");
		expect(formatTokens(1_000_000)).toBe("1M");
	});
});

describe("discovery", () => {
	it("tries /models then /v1/models only when the base has no version", () => {
		expect(modelListUrls("https://x.dev")).toEqual(["https://x.dev/models", "https://x.dev/v1/models"]);
		expect(modelListUrls("https://x.dev/v1/")).toEqual(["https://x.dev/v1/models"]);
		expect(modelListUrls("https://x.dev", "list")).toEqual(["https://x.dev/list"]);
	});

	it("accepts the common response shapes", () => {
		expect(extractIds({ data: [{ id: "a" }, { id: "b", available: false }] })).toEqual(["a"]);
		expect(extractIds({ models: [{ name: "models/gemini" }] })).toEqual(["gemini"]);
		expect(extractIds(["x", { model: "y" }])).toEqual(["x", "y"]);
	});

	it("falls back to /v1/models on 404 and sends the resolved key", async () => {
		const seen: { url: string; auth?: string }[] = [];
		const fetchFn = (async (url: string, init?: RequestInit) => {
			const headers = init?.headers as Record<string, string>;
			seen.push({ url, auth: headers.authorization });
			if (url.endsWith("/v1/models")) return new Response(JSON.stringify({ data: [{ id: "m1" }] }), { status: 200 });
			return new Response("nope", { status: 404 });
		}) as typeof fetch;
		const result = await discoverModels({ api: "openai-completions", baseUrl: "https://x.dev", auth: { mode: "literal", value: "sk" }, discovery: { mode: "endpoint" } }, fetchFn);
		expect(result).toEqual({ ok: true, ids: ["m1"], url: "https://x.dev/v1/models" });
		expect(seen.map((item) => item.auth)).toEqual(["Bearer sk", "Bearer sk"]);
	});

	it("stops on a rejected key instead of trying more URLs", async () => {
		let calls = 0;
		const fetchFn = (async () => {
			calls++;
			return new Response("bad key", { status: 401 });
		}) as unknown as typeof fetch;
		const result = await discoverModels({ api: "openai-completions", baseUrl: "https://x.dev", auth: { mode: "literal", value: "sk" }, discovery: { mode: "endpoint" } }, fetchFn);
		expect(result).toEqual({ ok: false, error: "HTTP 401: key rejected" });
		expect(calls).toBe(1);
	});
});

describe("store", () => {
	it("rejects unusable configs without overwriting them", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-provider-"));
		const store = new Store(dir);
		writeFileSync(store.configPath, "{ not json");
		expect(store.loadConfig().error).toBeDefined();
		expect(() => store.updateConfig(() => {})).toThrow();
		expect(readFileSync(store.configPath, "utf8")).toBe("{ not json");
		expect(checkConfig({ version: 1, providers: [{ id: "a" }] })).toMatch(/name/);
	});

	it("re-reads before writing so another process's provider survives", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-provider-"));
		const store = new Store(dir);
		const base = { name: "n", api: "openai-completions", baseUrl: "https://x", auth: { mode: "none" }, discovery: { mode: "manual" }, enabled: true, models: [] };
		store.updateConfig((config) => config.providers.push({ id: "a", ...base } as ProviderEntry));
		// Another process adds b.
		writeFileSync(store.configPath, JSON.stringify({ version: 1, providers: [{ id: "a", ...base }, { id: "b", ...base }] }));
		const next = store.updateConfig((config) => {
			const a = config.providers.find((entry) => entry.id === "a");
			if (a) a.name = "changed";
		});
		expect(next.providers.map((entry) => [entry.id, entry.name])).toEqual([
			["a", "changed"],
			["b", "n"],
		]);
	});
});

describe("custom model rank and label", () => {
	it("prunes default rank/blank label, forwards non-default values to registerProvider, and keeps them out of models.json overrides", () => {
		expect(prunePatch({ id: "m1", visible: true, origin: "manual", patch: { rank: 0, label: "   " } }, undefined)).toEqual({});
		expect(prunePatch({ id: "m1", visible: true, origin: "manual", patch: { rank: -1, label: " fast " } }, undefined)).toEqual({
			rank: -1,
			label: "fast",
		});

		const entry: ProviderEntry = {
			id: "relay",
			name: "Relay",
			api: "openai-completions",
			baseUrl: "https://relay.example/v1",
			auth: { mode: "none" },
			discovery: { mode: "manual" },
			enabled: true,
			models: [{ id: "m1", visible: true, origin: "manual", patch: { rank: -1, label: "fast" } }],
		};
		const config = providerConfig(entry, () => undefined);
		expect(config?.models?.[0]).toMatchObject({ id: "m1", rank: -1, label: "fast" });
		// Built-in models.json overrides do not accept rank/label.
		expect(cleanOverride({ contextWindow: 64000, rank: -1, label: "fast" } as never)).toEqual({ contextWindow: 64000 });
	});
});
