// Effective values (DESIGN.md §3.2): default < metadata < user patch, field by field, and where each came from.
// The panel shows the origin next to every field; registration uses the values.

import type { ProviderConfig, ProviderModelConfig } from "@earendil-works/pi-coding-agent";

import { toPiApiKey } from "./auth.js";
import { COST_KEYS, type Cost, DEFAULT_FIELDS, type MetaSnapshot, type ModelFields, type ModelPatch, type ModelState, type ProviderEntry } from "./types.js";

type ChatModelConfig = Extract<ProviderModelConfig, { reasoning: boolean }>;

export type Origin = "default" | "pi" | "models.dev" | "edited";
export type FieldKey = "name" | "contextWindow" | "maxTokens" | "reasoning" | "thinkingLevelMap" | "input" | `cost.${keyof Cost}`;

export interface Effective {
	fields: ModelFields;
	origin: Record<FieldKey, Origin>;
}

export function effective(model: Pick<ModelState, "id" | "patch">, meta: MetaSnapshot | undefined): Effective {
	const metaOrigin: Origin = meta ? meta.ref.kind : "default";
	const metaFields = meta?.fields ?? {};
	const patch = model.patch;
	const origin = {} as Record<FieldKey, Origin>;

	const pick = <K extends "name" | "contextWindow" | "maxTokens" | "reasoning" | "input">(key: K, fallback: ModelFields[K]): ModelFields[K] => {
		const patched = patch[key] as ModelFields[K] | undefined;
		if (patched !== undefined) {
			origin[key] = "edited";
			return patched;
		}
		const fromMeta = metaFields[key] as ModelFields[K] | undefined;
		if (fromMeta !== undefined) {
			origin[key] = metaOrigin;
			return fromMeta;
		}
		origin[key] = "default";
		return fallback;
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
	}
	return { fields, origin };
}

/** No metadata at all: every limit is a guess (the ⚠ marker). */
export function isUnsourced(model: ModelState, meta: MetaSnapshot | undefined): boolean {
	return meta === undefined && model.patch.contextWindow === undefined && model.patch.maxTokens === undefined;
}

export function isEdited(patch: ModelPatch): boolean {
	return Object.keys(patch).length > 0;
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
	for (const key of ["headers", "compat", "samplingParams"] as const) {
		const value = patch[key];
		if (value && Object.keys(value).length === 0) delete patch[key];
	}
	return patch;
}

function sameJson(a: unknown, b: unknown): boolean {
	return JSON.stringify(a) === JSON.stringify(b);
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
			if (compat) (config as { compat?: unknown }).compat = compat;
			if (model.patch.headers) config.headers = model.patch.headers;
			if (model.patch.samplingParams) (config as { samplingParams?: Record<string, unknown> }).samplingParams = model.patch.samplingParams;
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
