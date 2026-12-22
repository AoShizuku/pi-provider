import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Api, Model } from "@earendil-works/pi-ai";
import type { ProviderConfig } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";

import { CatalogBase, type CatalogModelBase } from "./catalog.js";
import { Controller, type ProviderHost, type RegistryLike, type SessionLike } from "./controller.js";
import { formatDoctorReport, runDoctor } from "./doctor.js";
import { buildExport, writeExportFile } from "./export.js";
import { loadModelsJson, updateModelOverrides, validateModelOverride } from "./models-json.js";
import { effective, effectiveBuiltin, formatCostTiers, pruneBuiltinOverride } from "./resolve.js";
import { Store } from "./store.js";
import type { ModelOverride } from "./types.js";

function tempDir(prefix = "pi-provider-bi-"): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

describe("models.json format-preserving store", () => {
	it("preserves comments, CRLF, BOM, trailing commas, and unrelated providers/keys", () => {
		const dir = tempDir();
		const path = join(dir, "models.json");
		const initial =
			"\uFEFF" +
			[
				"{",
				'  "$schema": "https://pi.dev/schemas/models.schema.json",',
				"  // Keep this top comment",
				'  "providers": {',
				'    "handwritten": {',
				'      "baseUrl": "https://example.invalid/v1",',
				'      "api": "openai-completions",',
				'      "models": [{ "id": "m1" }],',
				"    },",
				'    "openai-codex": {',
				"      // Proxy note",
				'      "baseUrl": "https://proxy.example/backend-api",',
				'      "modelOverrides": {',
				'        "gpt-6-astra": {',
				"          // existing field comment",
				'          "maxTokens": 64000,',
				'          "contextWindow": 300000',
				"        }",
				"      }",
				"    }",
				"  }",
				"}",
				"",
			].join("\r\n");
		writeFileSync(path, initial, "utf8");

		const res = updateModelOverrides(
			path,
			"openai-codex",
			new Map<string, ModelOverride | undefined>([
				["gpt-6-astra", { maxTokens: 64000, contextWindow: 400000 }],
				["gpt-6.3-astra", { contextWindow: 400000 }],
			]),
		);
		expect(res).toEqual({ ok: true, changed: true });

		const after = readFileSync(path, "utf8");
		expect(after.startsWith("\uFEFF")).toBe(true);
		expect(after.includes("\r\n")).toBe(true);
		expect(after).toContain("// Keep this top comment");
		expect(after).toContain("// Proxy note");
		expect(after).toContain("// existing field comment");
		expect(after).toContain('"handwritten"');
		expect(after).toContain('"https://proxy.example/backend-api"');

		const loaded = loadModelsJson(path);
		expect(loaded.error).toBeUndefined();
		expect(loaded.providers["openai-codex"]?.modelOverrides).toEqual({
			"gpt-6-astra": { maxTokens: 64000, contextWindow: 400000 },
			"gpt-6.3-astra": { contextWindow: 400000 },
		});
	});

	it("cleans up empty modelOverrides and empty provider sections, while keeping providers with baseUrl", () => {
		const dir = tempDir();
		const path = join(dir, "models.json");
		// Does not create file on no-op deletion.
		expect(updateModelOverrides(path, "openai-codex", new Map([["m1", undefined]]))).toEqual({ ok: true, changed: false });
		expect(existsSync(path)).toBe(false);

		// Creates file on first override.
		expect(updateModelOverrides(path, "openai-codex", new Map([["m1", { contextWindow: 400000 }]]))).toEqual({ ok: true, changed: true });
		expect(loadModelsJson(path).providers["openai-codex"]?.modelOverrides).toEqual({ m1: { contextWindow: 400000 } });

		// Deleting last override removes modelOverrides AND the empty provider section.
		expect(updateModelOverrides(path, "openai-codex", new Map([["m1", undefined]]))).toEqual({ ok: true, changed: true });
		expect(loadModelsJson(path).providers["openai-codex"]).toBeUndefined();

		// When baseUrl is also present, clearing overrides keeps baseUrl and deletes only modelOverrides.
		writeFileSync(
			path,
			JSON.stringify({ providers: { anthropic: { baseUrl: "https://proxy.example", modelOverrides: { c1: { maxTokens: 8000 } } } } }, null, 2),
		);
		expect(updateModelOverrides(path, "anthropic", new Map([["c1", undefined]]))).toEqual({ ok: true, changed: true });
		const snap = loadModelsJson(path);
		expect(snap.providers.anthropic?.baseUrl).toBe("https://proxy.example");
		expect(snap.providers.anthropic?.modelOverrides).toBeUndefined();

		// When imageModelOverrides or classifierModelOverrides are present (pi 1.11+), clearing chat modelOverrides
		// keeps them as valid directive keys and deletes only modelOverrides.
		writeFileSync(
			path,
			JSON.stringify(
				{
					providers: {
						"cloudflare-workers-ai": {
							classifierModelOverrides: { "@cf/cloudflare/clef-2": { contextWindow: 8192 } },
							modelOverrides: { c1: { maxTokens: 4096 } },
						},
						openai: {
							imageModelOverrides: { "gpt-image-1": { cost: { imageOutput: 0.04 } } },
							modelOverrides: { m1: { maxTokens: 4096 } },
						},
					},
				},
				null,
				2,
			),
		);
		expect(updateModelOverrides(path, "cloudflare-workers-ai", new Map([["c1", undefined]]))).toEqual({ ok: true, changed: true });
		expect(updateModelOverrides(path, "openai", new Map([["m1", undefined]]))).toEqual({ ok: true, changed: true });
		const snapOverrides = loadModelsJson(path);
		expect(snapOverrides.providers["cloudflare-workers-ai"]?.modelOverrides).toBeUndefined();
		expect(snapOverrides.providers["cloudflare-workers-ai"]?.classifierModelOverrides).toEqual({
			"@cf/cloudflare/clef-2": { contextWindow: 8192 },
		});
		expect(snapOverrides.providers.openai?.modelOverrides).toBeUndefined();
		expect(snapOverrides.providers.openai?.imageModelOverrides).toEqual({ "gpt-image-1": { cost: { imageOutput: 0.04 } } });

		// Refuses when only an empty imageModelOverrides object remains (pi requires at least one entry).
		writeFileSync(
			path,
			JSON.stringify({ providers: { openai: { imageModelOverrides: {}, modelOverrides: { m1: { maxTokens: 4096 } } } } }, null, 2),
		);
		const emptyNonChat = updateModelOverrides(path, "openai", new Map([["m1", undefined]]));
		expect(emptyNonChat.ok).toBe(false);
		expect(emptyNonChat.error).toMatch(/directive/);

		// Refuses to leave an invalid provider object containing only non-directive keys (e.g. "name").
		writeFileSync(
			path,
			JSON.stringify({ providers: { anthropic: { name: "Custom Label", modelOverrides: { c1: { maxTokens: 8000 } } } } }, null, 2),
		);
		const refused = updateModelOverrides(path, "anthropic", new Map([["c1", undefined]]));
		expect(refused.ok).toBe(false);
		expect(refused.error).toMatch(/directive/);
	});

	it("rejects broken JSON or block comments that pi cannot parse, without overwriting", () => {
		const dir = tempDir();
		const path = join(dir, "models.json");
		const broken = '{\n  /* block comment pi rejects */\n  "providers": {}\n}\n';
		writeFileSync(path, broken, "utf8");
		expect(loadModelsJson(path).error).toMatch(/syntax pi cannot parse/);
		const res = updateModelOverrides(path, "openai-codex", new Map([["m1", { contextWindow: 400000 }]]));
		expect(res.ok).toBe(false);
		expect(readFileSync(path, "utf8")).toBe(broken);
	});

	it("detects concurrent external edits to the same model while merging unrelated edits", () => {
		const dir = tempDir();
		const path = join(dir, "models.json");
		writeFileSync(
			path,
			JSON.stringify({ providers: { "openai-codex": { modelOverrides: { m1: { contextWindow: 300000 }, m2: { contextWindow: 300000 } } } } }, null, 2),
		);
		const expectedM1 = new Map<string, ModelOverride | undefined>([["m1", { contextWindow: 300000 }]]);

		// External edit touches m2 (unrelated) → saving m1 merges cleanly.
		updateModelOverrides(path, "openai-codex", new Map([["m2", { contextWindow: 500000 }]]));
		expect(updateModelOverrides(path, "openai-codex", new Map([["m1", { contextWindow: 400000 }]]), expectedM1)).toEqual({ ok: true, changed: true });
		expect(loadModelsJson(path).providers["openai-codex"]?.modelOverrides).toEqual({
			m1: { contextWindow: 400000 },
			m2: { contextWindow: 500000 },
		});

		// External edit touches m1 → stale expectedM1 is rejected with conflict.
		const conflict = updateModelOverrides(path, "openai-codex", new Map([["m1", { contextWindow: 450000 }]]), expectedM1);
		expect(conflict.ok).toBe(false);
		expect(conflict.conflict).toBe(true);
	});

	it("validates override schema fields before writing", () => {
		expect(validateModelOverride({ contextWindow: 0 })).toMatch(/contextWindow/);
		expect(validateModelOverride({ maxTokens: -1 })).toMatch(/maxTokens/);
		expect(validateModelOverride({ thinkingLevelMap: { bogus: "high" } as never })).toMatch(/unknown level/);
		expect(validateModelOverride({ promptCache: { short: -5 } })).toMatch(/promptCache/);
		expect(validateModelOverride({ inputLimits: { images: { resize: { jpegQuality: 101 } } } })).toMatch(/jpegQuality/);
		expect(validateModelOverride({ headers: { x: 123 as never } })).toMatch(/headers/);
		expect(
			validateModelOverride({
				name: "X",
				contextWindow: 400000,
				maxTokens: 128000,
				reasoning: true,
				input: ["text", "image"],
				thinkingLevelMap: { minimal: null, high: "high" },
				cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
				promptCache: { short: 300, long: 3600 },
				inputLimits: { maxRequestBytes: 1048576, images: { maxPerMessage: 4, resize: { maxWidth: 1568, jpegQuality: 80 } } },
				samplingParams: { temperature: 0.7 },
				samplingParamsByThinkingLevel: { high: { top_p: 0.9 } },
				headers: { "x-test": "1" },
				compat: { supportsDeveloperRole: false },
			}),
		).toBeUndefined();
	});
});

describe("catalog baseline and built-in resolution", () => {
	it("loads bundled pi catalog un-overridden and overlays fresher models-store.json", () => {
		const dir = tempDir();
		const storePath = join(dir, "models-store.json");
		writeFileSync(
			storePath,
			JSON.stringify({
				"openai-codex": {
					lastModified: Date.now() + 86_400_000,
					models: [
						{
							id: "future-codex-model",
							name: "Future Codex",
							api: "openai-codex-responses",
							provider: "openai-codex",
							baseUrl: "https://chatgpt.com/backend-api",
							reasoning: true,
							input: ["text", "image"],
							cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 },
							contextWindow: 272000,
							maxTokens: 128000,
						},
					],
				},
			}),
		);
		const catalog = new CatalogBase(storePath);
		expect(catalog.staticProviderIds.has("openai-codex")).toBe(true);
		expect(catalog.staticProviderIds.has("anthropic")).toBe(true);
		expect(catalog.get("openai-codex", "future-codex-model")?.contextWindow).toBe(272000);
	});

	it("layers pi catalog < models.json override, merges thinkingLevelMap & cost, and prunes unchanged keys", () => {
		const base: CatalogModelBase = {
			provider: "openai-codex",
			id: "gpt-6.3-astra",
			name: "GPT-6.3 Astra",
			api: "openai-codex-responses",
			baseUrl: "https://chatgpt.com/backend-api",
			contextWindow: 272000,
			maxTokens: 128000,
			reasoning: true,
			thinkingLevelMap: { off: null, minimal: null, low: "low", high: "high" },
			input: ["text", "image"],
			cost: {
				input: 8,
				output: 40,
				cacheRead: 0.4,
				cacheWrite: 10,
				tiers: [{ inputTokensAbove: 272000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 }],
			},
		};
		const live: CatalogModelBase = { ...base, contextWindow: 400000 };
		const eff = effectiveBuiltin(live, base, { contextWindow: 400000, thinkingLevelMap: { off: "none" }, cost: { input: 9 } });
		expect(eff.fields.contextWindow).toBe(400000);
		expect(eff.origin.contextWindow).toBe("edited");
		expect(eff.origin.maxTokens).toBe("pi");
		expect(eff.fields.thinkingLevelMap).toEqual({ off: "none", minimal: null, low: "low", high: "high" });
		expect(eff.origin.thinkingLevelMap).toBe("edited");
		expect(eff.fields.cost.input).toBe(9);
		expect(eff.fields.cost.output).toBe(40);
		expect(eff.origin["cost.input"]).toBe("edited");
		expect(eff.origin["cost.output"]).toBe("pi");
		expect(formatCostTiers(eff.fields.cost.tiers)).toContain(">272K");

		// Prunes values matching catalog base.
		expect(
			pruneBuiltinOverride(
				{ contextWindow: 272000, maxTokens: 64000, thinkingLevelMap: { off: null, high: "max" }, cost: { input: 8, output: 50 } },
				base,
			),
		).toEqual({ maxTokens: 64000, thinkingLevelMap: { high: "max" }, cost: { output: 50 } });
		expect(pruneBuiltinOverride({ contextWindow: 272000 }, base)).toBeUndefined();
	});

	it("flags custom model fields shadowed by models.json", () => {
		const res = effective(
			{ id: "m1", patch: { contextWindow: 64000 } },
			undefined,
			{ contextWindow: 128000, cost: { input: 2 } },
		);
		expect(res.origin.contextWindow).toBe("models.json");
		expect(res.origin["cost.input"]).toBe("models.json");
		expect(res.origin.maxTokens).toBe("default");
	});
});

describe("controller built-in lifecycle, doctor, and export", () => {
	function makeHarness() {
		const agentDir = tempDir("pi-provider-agent-");
		const store = new Store(join(agentDir, "pi-provider"), agentDir);
		const registered = new Map<string, ProviderConfig>();
		const setModelCalls: Model<Api>[] = [];
		const refreshCalls: unknown[] = [];

		let codexContextWindow = 272000;
		const makeCodexModel = (): Model<Api> =>
			({
				provider: "openai-codex",
				id: "gpt-6.3-astra",
				name: "GPT-6.3 Astra",
				api: "openai-codex-responses",
				baseUrl: "https://chatgpt.com/backend-api",
				reasoning: true,
				input: ["text", "image"],
				contextWindow: codexContextWindow,
				maxTokens: 128000,
				cost: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
			}) as unknown as Model<Api>;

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

		const handwrittenModel = {
			provider: "legacy-manual",
			id: "m1",
			name: "M1",
			api: "openai-completions",
			baseUrl: "https://legacy.invalid/v1",
			reasoning: false,
			input: ["text"],
			contextWindow: 128000,
			maxTokens: 16384,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		} as unknown as Model<Api>;

		let activeModel: Model<Api> | undefined = makeCodexModel();
		const host: ProviderHost = {
			registerProvider: (name, config) => registered.set(name, config),
			unregisterProvider: (name) => registered.delete(name),
			setModel: async (model) => {
				activeModel = model;
				setModelCalls.push(model);
				return true;
			},
		};
		const allModels = () => [makeCodexModel(), anthropicModel, handwrittenModel];
		const registry: RegistryLike = {
			getAll: allModels,
			getAvailable: () => [makeCodexModel()],
			find: (provider, id) => allModels().find((m) => m.provider === provider && m.id === id),
			getProviderAuthStatus: (provider) =>
				provider === "openai-codex" ? { configured: true, source: "stored" } : { configured: false },
			refresh: async (options) => {
				refreshCalls.push(options);
				const snap = loadModelsJson(store.modelsJsonPath);
				codexContextWindow = snap.providers["openai-codex"]?.modelOverrides?.["gpt-6.3-astra"]?.contextWindow ?? 272000;
				return { aborted: false, errors: new Map() };
			},
			complete: async () => ({ stopReason: "stop" }),
		};
		const controller = new Controller(store, host);
		const session: SessionLike = {
			modelRegistry: registry,
			get model() {
				return activeModel;
			},
		};
		controller.attach(session);
		return { agentDir, store, controller, setModelCalls, refreshCalls, getActive: () => activeModel };
	}

	it("shows authenticated built-in providers by default, excludes non-builtin providers, and syncs active model on save", async () => {
		const { controller, store, setModelCalls, refreshCalls, getActive } = makeHarness();

		// Default: openai-codex (authenticated); excludes anthropic (unconfigured) AND legacy-manual (not built-in).
		expect(controller.builtinProviders(false).map((p) => p.id)).toEqual(["openai-codex"]);
		expect(controller.builtinProviders(true).map((p) => p.id)).toEqual(["anthropic", "openai-codex"]);

		// Save override for currently active model → writes models.json, calls refresh, AND calls host.setModel.
		const err = await controller.saveBuiltinOverrides("openai-codex", new Map([["gpt-6.3-astra", { contextWindow: 400000 }]]));
		expect(err).toBeUndefined();
		expect(loadModelsJson(store.modelsJsonPath).providers["openai-codex"]?.modelOverrides?.["gpt-6.3-astra"]).toEqual({ contextWindow: 400000 });
		expect(refreshCalls).toEqual([{ allowNetwork: false, providers: ["openai-codex"] }]);
		expect(setModelCalls).toHaveLength(1);
		expect(getActive()?.contextWindow).toBe(400000);

		// Test authenticated built-in succeeds; unauthenticated returns clear error.
		const okTest = await controller.test("openai-codex");
		expect(okTest.ok).toBe(true);
		const failTest = await controller.test("anthropic");
		expect(failTest.ok).toBe(false);
		expect(failTest.message).toMatch(/\/login anthropic/);

		// Reset clears models.json and restores active model contextWindow to 272000.
		expect(await controller.resetBuiltinOverrides("openai-codex")).toBeUndefined();
		expect(loadModelsJson(store.modelsJsonPath).providers["openai-codex"]).toBeUndefined();
		expect(getActive()?.contextWindow).toBe(272000);
	});

	it("runs doctor diagnostics and redacts secrets on export", () => {
		const { controller, store, agentDir } = makeHarness();
		controller.saveProvider(
			{
				id: "relay",
				name: "Relay",
				api: "openai-completions",
				baseUrl: "https://relay.example/v1",
				auth: { mode: "literal", value: "sk-super-secret" },
				headers: { "X-Secret": "plain-token", "X-Env": "$PUBLIC_REF" },
				discovery: { mode: "manual" },
				enabled: true,
			},
			[{ id: "mystery", visible: true, origin: "manual", patch: { headers: { Authorization: "Bearer secret" } } }],
		);
		writeFileSync(
			store.modelsJsonPath,
			JSON.stringify(
				{
					providers: {
						relay: { modelOverrides: { mystery: { contextWindow: 64000 } } },
						"openai-codex": {
							modelOverrides: {
								"gpt-6.3-astra": { contextWindow: 400000, headers: { "X-Api": "secret-val", "X-From-Env": "$KEEP_ME" } },
								"nonexistent-model": { contextWindow: 500000 },
							},
						},
						"typo-provider": { modelOverrides: { x: { contextWindow: 100000 } } },
					},
				},
				null,
				2,
			),
		);

		const report = formatDoctorReport(runDoctor(controller));
		expect(report.severity).toBe("warning");
		expect(report.text).toContain("shadowed by models.json");
		expect(report.text).toContain('unknown model "openai-codex/nonexistent-model"');
		expect(report.text).toContain('unknown provider "typo-provider"');
		expect(report.text).toContain("models.dev snapshot missing");

		const exported = buildExport(controller);
		expect(exported.providers.relay?.apiKey).toBe("<REDACTED>");
		expect(exported.providers.relay?.headers).toEqual({ "X-Secret": "<REDACTED>", "X-Env": "$PUBLIC_REF" });
		const relayModels = exported.providers.relay?.models as { headers?: Record<string, string> }[];
		expect(relayModels[0]?.headers).toEqual({ Authorization: "<REDACTED>" });
		const codexOverrides = exported.providers["openai-codex"]?.modelOverrides as Record<string, ModelOverride>;
		expect(codexOverrides["gpt-6.3-astra"]?.headers).toEqual({ "X-Api": "<REDACTED>", "X-From-Env": "$KEEP_ME" });

		const outPath = writeExportFile(controller, "exported.json", agentDir);
		const diskText = readFileSync(outPath, "utf8");
		expect(diskText).not.toContain("sk-super-secret");
		expect(diskText).not.toContain("plain-token");
		expect(diskText).not.toContain("secret-val");
	});
});
