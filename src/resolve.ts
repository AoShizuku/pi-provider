// Effective values (DESIGN.md §3.2):
// - Custom models: default < metadata < user patch (with optional models.json shadow warning).
// - Built-in models: pi catalog < models.json modelOverrides.
// Every field carries its provenance tag; registration uses the computed values.

import type { ProviderConfig, ProviderModelConfig } from "@earendil-works/pi-coding-agent";

import { toPiApiKey } from "./auth.js";
import type { CatalogModelBase } from "./catalog.js";
import { cleanOverride } from "./models-json.js";
import {
	COST_KEYS,
	type CostKey,
	type CostTier,
	DEFAULT_FIELDS,
	type MetaSnapshot,
	type ModelFields,
	type ModelOverride,
	type ModelPatch,
	type ModelState,
	type ProviderEntry,
	THINKING_LEVELS,
	type ThinkingLevelMap,
} from "./types.js";

type ChatModelConfig = Extract<ProviderModelConfig, { reasoning: boolean }>;

export type Origin = "default" | "pi" | "models.dev" | "edited" | "models.json";
export type FieldKey = "name" | "contextWindow" | "maxTokens" | "reasoning" | "thinkingLevelMap" | "input" | `cost.${CostKey}`;

export interface Effective {
	fields: ModelFields;
	origin: Record<FieldKey, Origin>;
}

/** Custom model effective values; when `shadow` (from models.json modelOverrides) covers a field, its origin is "models.json". */
export function effective(model: Pick<ModelState, "id" | "patch">, meta: MetaSnapshot | undefined, shadow?: ModelOverride): Effective {
	const metaOrigin: Origin = meta ? meta.ref.kind : "default";
	const metaFields = meta?.fields ?? {};
	const patch = model.patch;
	const origin = {} as Record<FieldKey, Origin>;

	const pick = <K extends "name" | "contextWindow" | "maxTokens" | "reasoning" | "input">(key: K, fallback: ModelFields[K]): ModelFields[K] => {
		const patched = patch[key] as ModelFields[K] | undefined;
		let value: ModelFields[K];
		if (patched !== undefined) {
			origin[key] = "edited";
			value = patched;
		} else {
			const fromMeta = metaFields[key] as ModelFields[K] | undefined;
			if (fromMeta !== undefined) {
				origin[key] = metaOrigin;
				value = fromMeta;
			} else {
				origin[key] = "default";
				value = fallback;
			}
		}
		if (shadow?.[key] !== undefined) origin[key] = "models.json";
		return value;
	};

	const fields: ModelFields = {
		name: pick("name", model.id),
		contextWindow: pick("contextWindow", DEFAULT_FIELDS.contextWindow),
		maxTokens: pick("maxTokens", DEFAULT_FIELDS.maxTokens),
		reasoning: pick("reasoning", DEFAULT_FIELDS.reasoning),
		input: pick("input", DEFAULT_FIELDS.input),
		cost: { ...DEFAULT_FIELDS.cost },
	};
	// The name of a model without metadata is its id: that is not a "default" worth flagging.
	if (origin.name === "default") origin.name = metaOrigin === "default" ? "default" : metaOrigin;

	if (patch.thinkingLevelMap !== undefined) {
		fields.thinkingLevelMap = patch.thinkingLevelMap;
		origin.thinkingLevelMap = "edited";
	} else if (metaFields.thinkingLevelMap !== undefined) {
		fields.thinkingLevelMap = metaFields.thinkingLevelMap;
		origin.thinkingLevelMap = metaOrigin;
	} else {
		origin.thinkingLevelMap = "default";
	}
	if (shadow?.thinkingLevelMap && Object.keys(shadow.thinkingLevelMap).length > 0) origin.thinkingLevelMap = "models.json";

	for (const key of COST_KEYS) {
		const patched = patch.cost?.[key];
		const fromMeta = metaFields.cost?.[key];
		if (patched !== undefined) {
			fields.cost[key] = patched;
			origin[`cost.${key}`] = "edited";
		} else if (fromMeta !== undefined) {
			fields.cost[key] = fromMeta;
			origin[`cost.${key}`] = metaOrigin;
		} else {
			origin[`cost.${key}`] = "default";
		}
		if (shadow?.cost?.[key] !== undefined) origin[`cost.${key}`] = "models.json";
	}
	return { fields, origin };
}

/** Built-in model effective values: pi catalog < models.json modelOverrides (with pi's merge semantics). */
export function effectiveBuiltin(live: CatalogModelBase, base: CatalogModelBase | undefined, override: ModelOverride): Effective {
	const source = base ?? live;
	const origin = {} as Record<FieldKey, Origin>;
	const pick = <K extends "name" | "contextWindow" | "maxTokens" | "reasoning" | "input">(key: K): ModelFields[K] => {
		const patched = override[key] as ModelFields[K] | undefined;
		if (patched !== undefined) {
			origin[key] = "edited";
			return patched;
		}
		origin[key] = "pi";
		return source[key];
	};
	const cost: ModelFields["cost"] = {
		input: source.cost.input,
		output: source.cost.output,
		cacheRead: source.cost.cacheRead,
		cacheWrite: source.cost.cacheWrite,
		...(source.cost.imageOutput !== undefined ? { imageOutput: source.cost.imageOutput } : {}),
		...(source.cost.tiers ? { tiers: source.cost.tiers } : {}),
	};
	for (const key of COST_KEYS) {
		const patched = override.cost?.[key];
		if (patched !== undefined) {
			cost[key] = patched;
			origin[`cost.${key}`] = "edited";
		} else {
			origin[`cost.${key}`] = "pi";
		}
	}
	if (override.cost?.imageOutput !== undefined) cost.imageOutput = override.cost.imageOutput;
	if (override.cost?.tiers !== undefined) cost.tiers = override.cost.tiers;

	const fields: ModelFields = {
		name: pick("name"),
		contextWindow: pick("contextWindow"),
		maxTokens: pick("maxTokens"),
		reasoning: pick("reasoning"),
		input: pick("input"),
		cost,
	};

	if (override.thinkingLevelMap && Object.keys(override.thinkingLevelMap).length > 0) {
		fields.thinkingLevelMap = { ...source.thinkingLevelMap, ...override.thinkingLevelMap };
		origin.thinkingLevelMap = "edited";
	} else {
		fields.thinkingLevelMap = source.thinkingLevelMap;
		origin.thinkingLevelMap = "pi";
	}
	return { fields, origin };
}

/** No metadata at all: every limit is a guess (the ⚠ marker). */
export function isUnsourced(model: ModelState, meta: MetaSnapshot | undefined): boolean {
	return meta === undefined && model.patch.contextWindow === undefined && model.patch.maxTokens === undefined;
}

export function isEdited(patch: ModelPatch | undefined): boolean {
	return patch !== undefined && Object.keys(patch).length > 0;
}

/** Drop patch keys whose value equals what the layer below gives (no redundant patches). */
export function prunePatch(model: ModelState, meta: MetaSnapshot | undefined): ModelPatch {
	const below = effective({ id: model.id, patch: {} }, meta).fields;
	const patch: ModelPatch = { ...model.patch };
	for (const key of ["name", "contextWindow", "maxTokens", "reasoning"] as const) {
		if (patch[key] !== undefined && patch[key] === below[key]) delete patch[key];
	}
	if (patch.input && sameJson(patch.input, below.input)) delete patch.input;
	if (patch.thinkingLevelMap && sameJson(patch.thinkingLevelMap, below.thinkingLevelMap)) delete patch.thinkingLevelMap;
	if (patch.cost) {
		const cost = { ...patch.cost };
		for (const key of COST_KEYS) if (cost[key] !== undefined && cost[key] === below.cost[key]) delete cost[key];
		if (Object.keys(cost).length === 0) delete patch.cost;
		else patch.cost = cost;
	}
	for (const key of ["headers", "compat", "samplingParams", "inputLimits", "promptCache", "samplingParamsByThinkingLevel"] as const) {
		const value = patch[key];
		if (value && Object.keys(value).length === 0) delete patch[key];
	}
	const cleaned: ModelPatch = cleanOverride(patch) ?? {};
	const label = patch.label?.trim();
	if (label) cleaned.label = label;
	if (patch.rank !== undefined && Number.isFinite(patch.rank) && patch.rank !== 0) cleaned.rank = patch.rank;
	return cleaned;
}

/** Drop built-in override keys that match the un-overridden catalog base (pi merges thinkingLevelMap / cost per key). */
export function pruneBuiltinOverride(raw: ModelOverride | undefined, base: CatalogModelBase | undefined): ModelOverride | undefined {
	const cleaned = cleanOverride(raw);
	if (!cleaned) return undefined;
	if (!base) return cleaned;
	const next: ModelOverride = structuredClone(cleaned);
	for (const key of ["name", "contextWindow", "maxTokens", "reasoning"] as const) {
		if (next[key] !== undefined && next[key] === base[key]) delete next[key];
	}
	if (next.input && sameJson(next.input, base.input)) delete next.input;
	if (next.thinkingLevelMap) {
		const map: ThinkingLevelMap = { ...next.thinkingLevelMap };
		for (const level of THINKING_LEVELS) {
			if (!(level in map)) continue;
			if (base.thinkingLevelMap && level in base.thinkingLevelMap && base.thinkingLevelMap[level] === map[level]) {
				delete map[level];
			}
		}
		if (Object.keys(map).length === 0) delete next.thinkingLevelMap;
		else next.thinkingLevelMap = map;
	}
	if (next.cost) {
		const cost = { ...next.cost };
		for (const key of COST_KEYS) {
			if (cost[key] !== undefined && cost[key] === base.cost[key]) delete cost[key];
		}
		if (cost.imageOutput !== undefined && cost.imageOutput === base.cost.imageOutput) delete cost.imageOutput;
		if (cost.tiers !== undefined && sameJson(cost.tiers, base.cost.tiers)) delete cost.tiers;
		if (Object.keys(cost).length === 0) delete next.cost;
		else next.cost = cost;
	}
	return cleanOverride(next);
}

function sameJson(a: unknown, b: unknown): boolean {
	return JSON.stringify(a) === JSON.stringify(b);
}

/** OpenAI-compatible APIs that pi applies samplingParams / samplingParamsByThinkingLevel to. */
export function supportsSamplingParams(api: string): boolean {
	return api === "openai-completions" || api === "openai-responses" || api === "azure-openai-responses";
}

/** The registration for one provider, or undefined when nothing should be registered. */
export function providerConfig(entry: ProviderEntry, metaOf: (modelId: string) => MetaSnapshot | undefined): ProviderConfig | undefined {
	if (!entry.enabled) return undefined;
	const models: ProviderModelConfig[] = entry.models
		.filter((model) => model.visible)
		.map((model) => {
			const { fields } = effective(model, metaOf(model.id));
			const compat = entry.compat || model.patch.compat ? { ...entry.compat, ...model.patch.compat } : undefined;
			const config: ChatModelConfig = {
				id: model.id,
				name: fields.name,
				reasoning: fields.reasoning,
				input: fields.input,
				cost: fields.cost,
				contextWindow: fields.contextWindow,
				maxTokens: fields.maxTokens,
			};
			if (fields.reasoning && fields.thinkingLevelMap) config.thinkingLevelMap = fields.thinkingLevelMap as ChatModelConfig["thinkingLevelMap"];
			if (model.patch.rank !== undefined && Number.isFinite(model.patch.rank)) config.rank = model.patch.rank;
			if (model.patch.label) config.label = model.patch.label;
			if (compat) (config as { compat?: unknown }).compat = compat;
			if (model.patch.headers) config.headers = model.patch.headers;
			if (model.patch.samplingParams) (config as { samplingParams?: Record<string, unknown> }).samplingParams = model.patch.samplingParams;
			if (model.patch.samplingParamsByThinkingLevel) {
				(config as { samplingParamsByThinkingLevel?: unknown }).samplingParamsByThinkingLevel = model.patch.samplingParamsByThinkingLevel;
			}
			if (model.patch.promptCache) (config as { promptCache?: unknown }).promptCache = model.patch.promptCache;
			if (model.patch.inputLimits) (config as { inputLimits?: unknown }).inputLimits = model.patch.inputLimits;
			return config;
		});
	if (models.length === 0) return undefined;
	return {
		name: entry.name,
		baseUrl: entry.baseUrl,
		api: entry.api as ProviderConfig["api"],
		apiKey: toPiApiKey(entry.auth),
		headers: entry.headers && Object.keys(entry.headers).length > 0 ? entry.headers : undefined,
		authHeader: entry.bearer ?? false,
		models,
	};
}

/** 131072 → 128K, 1000000 → 1M. */
export function formatTokens(value: number): string {
	if (value >= 1_000_000) return `${trim(value / 1_000_000)}M`;
	if (value >= 1000) return `${Math.round(value / 1000)}K`;
	return String(value);
}

function trim(value: number): string {
	return Number.isInteger(value) ? String(value) : value.toFixed(1).replace(/\.0$/, "");
}

/** Accepts 131072, 128k, 128K, 1m, 1.5M. */
export function parseTokens(text: string): number | undefined {
	const match = text.trim().match(/^(\d+(?:\.\d+)?)\s*([kKmM]?)$/);
	if (!match) return undefined;
	const base = Number(match[1]);
	const unit = match[2]?.toLowerCase();
	// Decimal units, like pi's own defaults (128000): type the exact number for 131072.
	const value = unit === "m" ? base * 1_000_000 : unit === "k" ? base * 1000 : base;
	return Number.isFinite(value) && value > 0 ? Math.round(value) : undefined;
}

export function formatCost(value: number): string {
	if (value === 0) return "0";
	return value >= 10 ? value.toFixed(1) : value.toFixed(2);
}

/** One-line summary of request-wide tiered pricing (e.g. OpenAI's >272K long-context tier). */
export function formatCostTiers(tiers: readonly CostTier[] | undefined): string | undefined {
	if (!tiers || tiers.length === 0) return undefined;
	return tiers
		.map((tier) => `>${formatTokens(tier.inputTokensAbove)}: ${formatCost(tier.input)} / ${formatCost(tier.output)} (cache ${formatCost(tier.cacheRead)})`)
		.join(" · ");
}
