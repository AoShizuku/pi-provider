// Format-preserving reader/writer for <agentDir>/models.json (DESIGN.md §3.1).
// Touches ONLY providers.<id>.modelOverrides.<modelId>.<field>; preserves comments, indentation, line endings,
// BOM, key order, and every unrelated key ($schema, other providers, hand-written baseUrl/headers/models).

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { applyEdits, type FormattingOptions, modify, type ParseError, parse, printParseErrorCode } from "jsonc-parser";

import { COST_KEYS, type ModelOverride, THINKING_LEVELS, type ThinkingLevel } from "./types.js";

export interface ModelsJsonProviderInfo {
	name?: string;
	baseUrl?: string;
	api?: string;
	apiKey?: string;
	oauth?: string;
	headers?: Record<string, string>;
	compat?: Record<string, unknown>;
	authHeader?: boolean;
	models?: unknown[];
	modelOverrides?: Record<string, ModelOverride>;
	imageModelOverrides?: Record<string, unknown>;
	classifierModelOverrides?: Record<string, unknown>;
	keys: string[];
}

export interface ModelsJsonSnapshot {
	path: string;
	exists: boolean;
	/** File exists but could not be parsed or fails root structure checks; never overwrite it. */
	error?: string;
	providers: Record<string, ModelsJsonProviderInfo>;
}

export interface OverrideUpdateResult {
	ok: boolean;
	changed?: boolean;
	conflict?: boolean;
	error?: string;
}

const OVERRIDE_KEYS: readonly (keyof ModelOverride)[] = [
	"name",
	"contextWindow",
	"maxTokens",
	"reasoning",
	"thinkingLevelMap",
	"input",
	"inputLimits",
	"cost",
	"promptCache",
	"headers",
	"compat",
	"samplingParams",
	"samplingParamsByThinkingLevel",
];

const THINKING_SET = new Set<string>(THINKING_LEVELS);
const MODALITY_SET = new Set<string>(["text", "image"]);

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const isPositiveFinite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;
const isNonNegFinite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const isPositiveInt = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 1;

/** Match pi's own JSONC stripper (// line comments + trailing commas, no block comments). */
export function stripPiJsonComments(input: string): string {
	return input
		.replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*/g, (m) => (m[0] === '"' ? m : ""))
		.replace(/"(?:\\.|[^"\\])*"|,(\s*[}\]])/g, (m, tail) => tail ?? (m[0] === '"' ? m : ""));
}

function splitBom(text: string): { bom: string; body: string } {
	return text.startsWith("\uFEFF") ? { bom: "\uFEFF", body: text.slice(1) } : { bom: "", body: text };
}

function detectFormatting(text: string): FormattingOptions {
	const eol = text.includes("\r\n") ? "\r\n" : "\n";
	for (const line of text.split(/\r?\n/)) {
		const match = line.match(/^([ \t]+)\S/);
		if (!match?.[1]) continue;
		if (match[1].startsWith("\t")) return { insertSpaces: false, tabSize: 1, eol };
		const spaces = match[1].length;
		return { insertSpaces: true, tabSize: spaces === 4 ? 4 : 2, eol };
	}
	return { insertSpaces: true, tabSize: 2, eol };
}

function extractProviders(root: Record<string, unknown>): { providers: Record<string, ModelsJsonProviderInfo>; error?: string } {
	if (!isObject(root.providers)) return { providers: {}, error: '"providers" must be an object' };
	const providers: Record<string, ModelsJsonProviderInfo> = {};
	for (const [id, raw] of Object.entries(root.providers)) {
		if (!isObject(raw)) return { providers: {}, error: `providers.${id} must be an object` };
		const info: ModelsJsonProviderInfo = { keys: Object.keys(raw) };
		if (typeof raw.name === "string") info.name = raw.name;
		if (typeof raw.baseUrl === "string") info.baseUrl = raw.baseUrl;
		if (typeof raw.api === "string") info.api = raw.api;
		if (typeof raw.apiKey === "string") info.apiKey = raw.apiKey;
		if (typeof raw.oauth === "string") info.oauth = raw.oauth;
		if (isObject(raw.headers)) info.headers = raw.headers as Record<string, string>;
		if (isObject(raw.compat)) info.compat = raw.compat;
		if (typeof raw.authHeader === "boolean") info.authHeader = raw.authHeader;
		if (Array.isArray(raw.models)) info.models = raw.models;
		if (isObject(raw.modelOverrides)) {
			const overrides: Record<string, ModelOverride> = {};
			for (const [modelId, override] of Object.entries(raw.modelOverrides)) {
				if (isObject(override)) overrides[modelId] = structuredClone(override) as ModelOverride;
			}
			info.modelOverrides = overrides;
		}
		if (isObject(raw.imageModelOverrides)) info.imageModelOverrides = structuredClone(raw.imageModelOverrides);
		if (isObject(raw.classifierModelOverrides)) info.classifierModelOverrides = structuredClone(raw.classifierModelOverrides);
		providers[id] = info;
	}
	return { providers };
}

/** Read and parse models.json without modifying it. */
export function loadModelsJson(path: string): ModelsJsonSnapshot {
	if (!existsSync(path)) return { path, exists: false, providers: {} };
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch (error) {
		return { path, exists: true, error: `${path}: ${error instanceof Error ? error.message : String(error)}`, providers: {} };
	}
	const { body } = splitBom(raw);
	const errors: ParseError[] = [];
	const parsed = parse(body, errors, { allowTrailingComma: true, disallowComments: false });
	if (errors.length > 0) {
		const first = errors[0];
		const detail = first ? `${printParseErrorCode(first.error)} at offset ${first.offset}` : "parse error";
		return { path, exists: true, error: `${path}: ${detail}`, providers: {} };
	}
	try {
		JSON.parse(stripPiJsonComments(body));
	} catch (error) {
		return {
			path,
			exists: true,
			error: `${path}: syntax pi cannot parse (${error instanceof Error ? error.message : String(error)})`,
			providers: {},
		};
	}
	if (!isObject(parsed)) return { path, exists: true, error: `${path}: root must be an object`, providers: {} };
	const extracted = extractProviders(parsed);
	if (extracted.error) return { path, exists: true, error: `${path}: ${extracted.error}`, providers: {} };
	return { path, exists: true, providers: extracted.providers };
}

/** Strip undefined values and empty nested objects; returns undefined when nothing remains. */
export function cleanOverride(override: ModelOverride | undefined): ModelOverride | undefined {
	if (!override) return undefined;
	const out: ModelOverride = {};
	if (override.name !== undefined) out.name = override.name;
	if (override.contextWindow !== undefined) out.contextWindow = override.contextWindow;
	if (override.maxTokens !== undefined) out.maxTokens = override.maxTokens;
	if (override.reasoning !== undefined) out.reasoning = override.reasoning;
	if (override.input !== undefined) out.input = [...override.input];
	if (override.thinkingLevelMap && Object.keys(override.thinkingLevelMap).length > 0) {
		out.thinkingLevelMap = { ...override.thinkingLevelMap };
	}
	if (override.cost) {
		const cost: NonNullable<ModelOverride["cost"]> = {};
		for (const key of COST_KEYS) if (override.cost[key] !== undefined) cost[key] = override.cost[key];
		if (override.cost.imageOutput !== undefined) cost.imageOutput = override.cost.imageOutput;
		if (override.cost.tiers !== undefined) cost.tiers = structuredClone(override.cost.tiers);
		if (Object.keys(cost).length > 0) out.cost = cost;
	}
	if (override.promptCache) {
		const cache: NonNullable<ModelOverride["promptCache"]> = {};
		if (override.promptCache.short !== undefined) cache.short = override.promptCache.short;
		if (override.promptCache.long !== undefined) cache.long = override.promptCache.long;
		if (Object.keys(cache).length > 0) out.promptCache = cache;
	}
	if (override.inputLimits && Object.keys(override.inputLimits).length > 0) out.inputLimits = structuredClone(override.inputLimits);
	if (override.headers && Object.keys(override.headers).length > 0) out.headers = { ...override.headers };
	if (override.compat && Object.keys(override.compat).length > 0) out.compat = structuredClone(override.compat);
	if (override.samplingParams && Object.keys(override.samplingParams).length > 0) out.samplingParams = structuredClone(override.samplingParams);
	if (override.samplingParamsByThinkingLevel) {
		const byLevel: NonNullable<ModelOverride["samplingParamsByThinkingLevel"]> = {};
		for (const level of THINKING_LEVELS) {
			const entry = override.samplingParamsByThinkingLevel[level];
			if (entry && Object.keys(entry).length > 0) byLevel[level] = structuredClone(entry);
		}
		if (Object.keys(byLevel).length > 0) out.samplingParamsByThinkingLevel = byLevel;
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

/** Validate a ModelOverride against pi's ModelOverrideSchema. Returns an error string or undefined. */
export function validateModelOverride(override: unknown): string | undefined {
	if (!isObject(override)) return "override must be an object";
	if (override.name !== undefined && (typeof override.name !== "string" || override.name.length === 0)) return "name must be a non-empty string";
	if (override.reasoning !== undefined && typeof override.reasoning !== "boolean") return "reasoning must be a boolean";
	if (override.contextWindow !== undefined && !isPositiveFinite(override.contextWindow)) return "contextWindow must be > 0";
	if (override.maxTokens !== undefined && !isPositiveFinite(override.maxTokens)) return "maxTokens must be > 0";
	if (override.input !== undefined) {
		if (!Array.isArray(override.input) || !override.input.every((item) => typeof item === "string" && MODALITY_SET.has(item))) {
			return 'input must be an array of "text" / "image"';
		}
	}
	if (override.thinkingLevelMap !== undefined) {
		if (!isObject(override.thinkingLevelMap)) return "thinkingLevelMap must be an object";
		for (const [level, value] of Object.entries(override.thinkingLevelMap)) {
			if (!THINKING_SET.has(level)) return `thinkingLevelMap.${level}: unknown level`;
			if (value !== null && typeof value !== "string") return `thinkingLevelMap.${level} must be a string or null`;
		}
	}
	if (override.cost !== undefined) {
		if (!isObject(override.cost)) return "cost must be an object";
		for (const key of [...COST_KEYS, "imageOutput"] as const) {
			if (override.cost[key] !== undefined && !isNonNegFinite(override.cost[key])) return `cost.${key} must be a number >= 0`;
		}
		if (override.cost.tiers !== undefined) {
			if (!Array.isArray(override.cost.tiers)) return "cost.tiers must be an array";
			for (const [index, tier] of override.cost.tiers.entries()) {
				if (!isObject(tier)) return `cost.tiers[${index}] must be an object`;
				if (!isNonNegFinite(tier.inputTokensAbove)) return `cost.tiers[${index}].inputTokensAbove must be a number`;
				for (const key of COST_KEYS) {
					if (!isNonNegFinite(tier[key])) return `cost.tiers[${index}].${key} must be a number`;
				}
			}
		}
	}
	if (override.promptCache !== undefined) {
		if (!isObject(override.promptCache)) return "promptCache must be an object";
		for (const key of ["short", "long"] as const) {
			if (override.promptCache[key] !== undefined && !isPositiveFinite(override.promptCache[key])) return `promptCache.${key} must be > 0`;
		}
	}
	if (override.inputLimits !== undefined) {
		if (!isObject(override.inputLimits)) return "inputLimits must be an object";
		if (override.inputLimits.maxRequestBytes !== undefined && !isPositiveInt(override.inputLimits.maxRequestBytes)) {
			return "inputLimits.maxRequestBytes must be a positive integer";
		}
		if (override.inputLimits.images !== undefined) {
			if (!isObject(override.inputLimits.images)) return "inputLimits.images must be an object";
			const img = override.inputLimits.images;
			for (const key of ["maxPerMessage", "maxPerRequest"] as const) {
				if (img[key] !== undefined && !isPositiveInt(img[key])) return `inputLimits.images.${key} must be a positive integer`;
			}
			if (img.resize !== undefined) {
				if (!isObject(img.resize)) return "inputLimits.images.resize must be an object";
				for (const key of ["maxWidth", "maxHeight", "maxBytes"] as const) {
					if (img.resize[key] !== undefined && !isPositiveInt(img.resize[key])) {
						return `inputLimits.images.resize.${key} must be a positive integer`;
					}
				}
				if (img.resize.jpegQuality !== undefined && (!isPositiveInt(img.resize.jpegQuality) || img.resize.jpegQuality > 100)) {
					return "inputLimits.images.resize.jpegQuality must be an integer 1..100";
				}
			}
		}
	}
	if (override.headers !== undefined) {
		if (!isObject(override.headers) || !Object.values(override.headers).every((item) => typeof item === "string")) {
			return "headers must map strings to strings";
		}
	}
	if (override.compat !== undefined && !isObject(override.compat)) return "compat must be an object";
	if (override.samplingParams !== undefined && !isObject(override.samplingParams)) return "samplingParams must be an object";
	if (override.samplingParamsByThinkingLevel !== undefined) {
		if (!isObject(override.samplingParamsByThinkingLevel)) return "samplingParamsByThinkingLevel must be an object";
		for (const [level, value] of Object.entries(override.samplingParamsByThinkingLevel)) {
			if (!THINKING_SET.has(level)) return `samplingParamsByThinkingLevel.${level}: unknown level`;
			if (!isObject(value)) return `samplingParamsByThinkingLevel.${level} must be an object`;
		}
	}
	return undefined;
}

function hasNonEmptyObject(value: unknown): boolean {
	return isObject(value) && Object.keys(value).length > 0;
}

/** Match pi's applyModelsJson directive check: a provider object without any of these fails composition. */
function hasProviderDirective(provider: Record<string, unknown>, hasOverrides: boolean): boolean {
	return (
		(Array.isArray(provider.models) && provider.models.length > 0) ||
		Boolean(provider.baseUrl) ||
		Boolean(provider.headers) ||
		Boolean(provider.compat) ||
		hasOverrides ||
		hasNonEmptyObject(provider.imageModelOverrides) ||
		hasNonEmptyObject(provider.classifierModelOverrides) ||
		Boolean(provider.apiKey) ||
		Boolean(provider.oauth) ||
		provider.authHeader !== undefined
	);
}

/** Stable JSON serialization for equality / conflict checks. */
export function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	const entries = Object.entries(value as Record<string, unknown>)
		.filter(([, item]) => item !== undefined)
		.sort(([a], [b]) => a.localeCompare(b));
	return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
}

/**
 * Surgically update `providers.<providerId>.modelOverrides.<modelId>` in models.json while preserving
 * formatting, comments, and unrelated sections. Refuses to write if the file is invalid or if any target
 * model's override changed on disk since `expected` was captured.
 */
export function updateModelOverrides(
	path: string,
	providerId: string,
	updates: ReadonlyMap<string, ModelOverride | undefined>,
	expected?: ReadonlyMap<string, ModelOverride | undefined>,
): OverrideUpdateResult {
	const current = loadModelsJson(path);
	if (current.error) return { ok: false, error: current.error };

	if (expected) {
		const diskOverrides = current.providers[providerId]?.modelOverrides ?? {};
		for (const [modelId, expectedOverride] of expected) {
			const disk = cleanOverride(diskOverrides[modelId]);
			const want = cleanOverride(expectedOverride);
			if (canonicalJson(disk) !== canonicalJson(want)) {
				return {
					ok: false,
					conflict: true,
					error: `models.json changed on disk for ${providerId}/${modelId}; reopen to see current values`,
				};
			}
		}
	}

	const cleaned = new Map<string, ModelOverride | undefined>();
	let hasAdditions = false;
	for (const [modelId, rawOverride] of updates) {
		const next = cleanOverride(rawOverride);
		if (next) {
			const problem = validateModelOverride(next);
			if (problem) return { ok: false, error: `${modelId}: ${problem}` };
			hasAdditions = true;
		}
		cleaned.set(modelId, next);
	}

	if (!current.exists && !hasAdditions) return { ok: true, changed: false };

	const existingRaw = current.exists ? readFileSync(path, "utf8") : undefined;
	const { bom, body: initialBody } = existingRaw !== undefined
		? splitBom(existingRaw)
		: { bom: "", body: `{\n  "$schema": "https://pi.dev/schemas/models.schema.json",\n  "providers": {}\n}\n` };
	const formattingOptions = detectFormatting(initialBody);
	let body = initialBody;

	const edit = (jsonPath: (string | number)[], value: unknown) => {
		const edits = modify(body, jsonPath, value, { formattingOptions });
		if (edits.length > 0) body = applyEdits(body, edits);
	};

	const existingOverrides = current.providers[providerId]?.modelOverrides ?? {};
	for (const [modelId, next] of cleaned) {
		const basePath = ["providers", providerId, "modelOverrides", modelId];
		if (!next) {
			if (modelId in existingOverrides) edit(basePath, undefined);
			continue;
		}
		const prev = existingOverrides[modelId];
		if (prev) {
			// Patch field-by-field so inline comments on untouched keys survive.
			const keys = new Set<string>([...Object.keys(prev), ...Object.keys(next)]);
			for (const key of keys) {
				const k = key as keyof ModelOverride;
				const prevVal = prev[k];
				const nextVal = next[k];
				if (canonicalJson(prevVal) === canonicalJson(nextVal)) continue;
				edit([...basePath, key], nextVal);
			}
		} else {
			edit(basePath, next);
		}
	}

	// Clean up empty modelOverrides / empty provider sections (pi rejects empty provider entries).
	const afterParsed = parse(body, [], { allowTrailingComma: true, disallowComments: false });
	if (isObject(afterParsed) && isObject(afterParsed.providers)) {
		const providerObj = afterParsed.providers[providerId];
		if (isObject(providerObj)) {
			const overridesObj = providerObj.modelOverrides;
			const overridesEmpty = isObject(overridesObj) && Object.keys(overridesObj).length === 0;
			if (overridesEmpty) {
				edit(["providers", providerId, "modelOverrides"], undefined);
				delete providerObj.modelOverrides;
			}
			const hasOverrides = isObject(providerObj.modelOverrides) && Object.keys(providerObj.modelOverrides).length > 0;
			if (Object.keys(providerObj).length === 0) {
				edit(["providers", providerId], undefined);
			} else if (!hasProviderDirective(providerObj, hasOverrides)) {
				return {
					ok: false,
					error: `cannot clear last override: models.json providers.${providerId} only has ${Object.keys(providerObj).join(", ")} (pi requires a directive key)`,
				};
			}
		}
	}

	// Verify pi itself can parse the resulting file before touching disk.
	try {
		const check = JSON.parse(stripPiJsonComments(body));
		if (!isObject(check) || !isObject(check.providers)) return { ok: false, error: "post-edit verification failed: invalid root structure" };
	} catch (error) {
		return { ok: false, error: `post-edit verification failed: ${error instanceof Error ? error.message : String(error)}` };
	}

	const finalText = bom + body;
	if (existingRaw !== undefined && finalText === existingRaw) return { ok: true, changed: false };

	try {
		mkdirSync(dirname(path), { recursive: true });
		let mode = 0o600;
		if (current.exists) {
			try {
				mode = statSync(path).mode & 0o777;
			} catch {
				// Fallback to 0600.
			}
		}
		const tmp = `${path}.${process.pid}.tmp`;
		writeFileSync(tmp, finalText, { encoding: "utf8", mode });
		renameSync(tmp, path);
		if (!current.exists) {
			try {
				chmodSync(path, 0o600);
			} catch {
				// Windows ignores POSIX mode bits.
			}
		}
		return { ok: true, changed: true };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

export function isKnownOverrideKey(key: string): key is keyof ModelOverride {
	return (OVERRIDE_KEYS as readonly string[]).includes(key);
}

/** True when a custom provider's models.json entry defines the provider or overrides fields on this model. */
export function hasOverrideFields(override: ModelOverride | undefined): boolean {
	return cleanOverride(override) !== undefined;
}

/** Validate a level-keyed samplingParams map (reused by form JSON validation). */
export function checkSamplingByLevel(value: Record<string, unknown>): string | undefined {
	for (const [level, entry] of Object.entries(value)) {
		if (!THINKING_SET.has(level)) return `unknown level "${level}"`;
		if (!isObject(entry)) return `${level} must be an object`;
	}
	return undefined;
}

export function checkPromptCache(value: Record<string, unknown>): string | undefined {
	for (const [key, entry] of Object.entries(value)) {
		if (key !== "short" && key !== "long") return `unknown key "${key}" (use short / long)`;
		if (!isPositiveFinite(entry)) return `${key} must be > 0 (seconds)`;
	}
	return undefined;
}

export function checkInputLimits(value: Record<string, unknown>): string | undefined {
	return validateModelOverride({ inputLimits: value });
}

export function normalizeThinkingLevel(level: string): ThinkingLevel | undefined {
	return THINKING_SET.has(level) ? (level as ThinkingLevel) : undefined;
}
