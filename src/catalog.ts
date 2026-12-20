// Un-overridden built-in catalog baseline: reads pi-ai's static catalog and overlays <agentDir>/models-store.json
// when fresher, matching pi's remote-catalog freshness rule. Lets us always know the true catalog defaults even when
// models.json already overrides a model or pi upgrades its catalog.

import { existsSync, readFileSync } from "node:fs";

import { getBuiltinModelDataGeneratedAt, getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";

import type { Cost, InputKind, PromptCache, SamplingByLevel, ThinkingLevelMap } from "./types.js";

export interface CatalogModelBase {
	provider: string;
	id: string;
	name: string;
	api: string;
	baseUrl?: string;
	contextWindow: number;
	maxTokens: number;
	reasoning: boolean;
	thinkingLevelMap?: ThinkingLevelMap;
	input: InputKind[];
	inputLimits?: Record<string, unknown>;
	cost: Cost;
	promptCache?: PromptCache;
	samplingParams?: Record<string, unknown>;
	samplingParamsByThinkingLevel?: SamplingByLevel;
	compat?: Record<string, unknown>;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

function normalizeModel(providerId: string, raw: Record<string, unknown>): CatalogModelBase | undefined {
	if (typeof raw.id !== "string" || !raw.id) return undefined;
	if (raw.type !== undefined && raw.type !== "chat") return undefined;
	const costRaw = isObject(raw.cost) ? raw.cost : {};
	const cost: Cost = {
		input: typeof costRaw.input === "number" ? costRaw.input : 0,
		output: typeof costRaw.output === "number" ? costRaw.output : 0,
		cacheRead: typeof costRaw.cacheRead === "number" ? costRaw.cacheRead : 0,
		cacheWrite: typeof costRaw.cacheWrite === "number" ? costRaw.cacheWrite : 0,
	};
	if (typeof costRaw.imageOutput === "number") cost.imageOutput = costRaw.imageOutput;
	if (Array.isArray(costRaw.tiers) && costRaw.tiers.length > 0) cost.tiers = structuredClone(costRaw.tiers) as Cost["tiers"];
	const input: InputKind[] = Array.isArray(raw.input) && raw.input.includes("image") ? ["text", "image"] : ["text"];
	return {
		provider: providerId,
		id: raw.id,
		name: typeof raw.name === "string" && raw.name ? raw.name : raw.id,
		api: typeof raw.api === "string" ? raw.api : "openai-completions",
		baseUrl: typeof raw.baseUrl === "string" ? raw.baseUrl : undefined,
		contextWindow: typeof raw.contextWindow === "number" ? raw.contextWindow : 128000,
		maxTokens: typeof raw.maxTokens === "number" ? raw.maxTokens : 16384,
		reasoning: typeof raw.reasoning === "boolean" ? raw.reasoning : false,
		thinkingLevelMap: isObject(raw.thinkingLevelMap) ? (structuredClone(raw.thinkingLevelMap) as ThinkingLevelMap) : undefined,
		input,
		inputLimits: isObject(raw.inputLimits) ? structuredClone(raw.inputLimits) : undefined,
		cost,
		promptCache: isObject(raw.promptCache) ? (structuredClone(raw.promptCache) as PromptCache) : undefined,
		samplingParams: isObject(raw.samplingParams) ? structuredClone(raw.samplingParams) : undefined,
		samplingParamsByThinkingLevel: isObject(raw.samplingParamsByThinkingLevel)
			? (structuredClone(raw.samplingParamsByThinkingLevel) as SamplingByLevel)
			: undefined,
		compat: isObject(raw.compat) ? structuredClone(raw.compat) : undefined,
	};
}

/** Read-only view of pi's un-overridden built-in catalog (bundled + fresher models-store.json). */
export class CatalogBase {
	private readonly providers = new Map<string, Map<string, CatalogModelBase>>();
	readonly staticProviderIds: ReadonlySet<string>;

	constructor(private readonly modelsStorePath?: string) {
		const ids = new Set<string>(["radius"]);
		try {
			for (const id of getBuiltinProviders()) ids.add(id);
		} catch {
			// Degrade gracefully if an older/newer pi-ai changes the subpath.
		}
		this.staticProviderIds = ids;
		this.reload();
	}

	reload(): void {
		this.providers.clear();
		let generatedAt: number | undefined;
		try {
			generatedAt = getBuiltinModelDataGeneratedAt();
			for (const providerId of getBuiltinProviders()) {
				const map = new Map<string, CatalogModelBase>();
				for (const model of getBuiltinModels(providerId)) {
					const parsed = normalizeModel(providerId, model as unknown as Record<string, unknown>);
					if (parsed) map.set(parsed.id, parsed);
				}
				this.providers.set(providerId, map);
			}
		} catch {
			// Bundled catalog unavailable; models-store.json and runtime fallback still work.
		}

		if (!this.modelsStorePath || !existsSync(this.modelsStorePath)) return;
		let stored: unknown;
		try {
			const raw = readFileSync(this.modelsStorePath, "utf8").replace(/^\uFEFF/, "");
			stored = JSON.parse(raw);
		} catch {
			return;
		}
		if (!isObject(stored)) return;
		for (const [providerId, entry] of Object.entries(stored)) {
			if (!isObject(entry) || !Array.isArray(entry.models)) continue;
			// Match pi's remote-catalog rule: only overlay entries newer than the bundled catalog.
			// OpenRouter's personalized list replaces the catalog and may omit lastModified.
			const isOpenRouter = providerId === "openrouter" && entry.models.length > 0;
			const newer = generatedAt === undefined || (typeof entry.lastModified === "number" && entry.lastModified > generatedAt);
			if (!isOpenRouter && !newer) continue;
			const map = isOpenRouter ? new Map<string, CatalogModelBase>() : (this.providers.get(providerId) ?? new Map<string, CatalogModelBase>());
			for (const rawModel of entry.models) {
				if (!isObject(rawModel)) continue;
				const parsed = normalizeModel(providerId, rawModel);
				if (parsed) map.set(parsed.id, parsed);
			}
			this.providers.set(providerId, map);
		}
	}

	get(providerId: string, modelId: string): CatalogModelBase | undefined {
		return this.providers.get(providerId)?.get(modelId);
	}

	modelsOf(providerId: string): readonly CatalogModelBase[] {
		return [...(this.providers.get(providerId)?.values() ?? [])];
	}
}
