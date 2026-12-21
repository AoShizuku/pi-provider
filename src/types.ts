// Data model (DESIGN.md §3.2): config.json holds intent and sparse per-model patches; cache.json holds derived
// state (metadata matches, discovery and test results). Effective model fields are computed, never stored.

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
/** pi semantics: a missing key uses the provider default, null marks the level unsupported. */
export type ThinkingLevelMap = Partial<Record<ThinkingLevel, string | null>>;

export type InputKind = "text" | "image";

export interface CostTier {
	inputTokensAbove: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

export interface Cost {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	imageOutput?: number;
	tiers?: CostTier[];
}
export type CostKey = "input" | "output" | "cacheRead" | "cacheWrite";
export const COST_KEYS: readonly CostKey[] = ["input", "output", "cacheRead", "cacheWrite"];

export interface PromptCache {
	short?: number;
	long?: number;
}

export type SamplingByLevel = Partial<Record<ThinkingLevel, Record<string, unknown>>>;

/** The model fields that have a metadata source and show a provenance tag. */
export interface ModelFields {
	name: string;
	contextWindow: number;
	maxTokens: number;
	reasoning: boolean;
	thinkingLevelMap?: ThinkingLevelMap;
	input: InputKind[];
	cost: Cost;
}

/** What the user overrides on one model in models.json modelOverrides. Only keys present here are written. */
export interface ModelOverride {
	name?: string;
	contextWindow?: number;
	maxTokens?: number;
	reasoning?: boolean;
	thinkingLevelMap?: ThinkingLevelMap;
	input?: InputKind[];
	inputLimits?: Record<string, unknown>;
	cost?: Partial<Cost>;
	promptCache?: PromptCache;
	headers?: Record<string, string>;
	compat?: Record<string, unknown>;
	samplingParams?: Record<string, unknown>;
	samplingParamsByThinkingLevel?: SamplingByLevel;
}

/** What the user changed on one custom model in config.json. Adds pi registerProvider-only fields (`rank`, `label`). */
export interface ModelPatch extends ModelOverride {
	/** Place among similar matches in /model and fuzzy lookups (lower sorts first; unset is 0). */
	rank?: number;
	/** Short note shown next to the model in /model and matched in search. */
	label?: string;
}

export type SourceKind = "pi" | "models.dev";
export interface SourceRef {
	kind: SourceKind;
	provider: string;
	id: string;
}
/** Absent = auto; none = defaults only; a ref = pinned to that entry. */
export type SourcePin = { kind: "none" } | SourceRef;

export interface ModelState {
	id: string;
	visible: boolean;
	origin: "discovered" | "manual";
	source?: SourcePin;
	/** Match metadata as this id instead (a relay that renames models). */
	lookup?: string;
	patch: ModelPatch;
}

export type Auth =
	| { mode: "none" }
	| { mode: "literal"; value: string }
	| { mode: "env"; name: string }
	| { mode: "command"; command: string };

export type Discovery = { mode: "endpoint"; path?: string } | { mode: "manual" };

export interface ProviderEntry {
	id: string;
	name: string;
	/** models.dev provider id this was created from; also the preferred metadata source. */
	preset?: string;
	api: string;
	baseUrl: string;
	auth: Auth;
	/** Send the key as Authorization: Bearer (pi's authHeader). */
	bearer?: boolean;
	headers?: Record<string, string>;
	compat?: Record<string, unknown>;
	discovery: Discovery;
	enabled: boolean;
	models: ModelState[];
}

export interface Config {
	version: 1;
	providers: ProviderEntry[];
}

export type MatchKind = "exact" | "normalized" | "fuzzy" | "pinned";

export interface MetaSnapshot {
	ref: SourceRef;
	match: MatchKind;
	fields: Partial<ModelFields>;
}

export interface TestResult {
	ok: boolean;
	at: number;
	ms?: number;
	message?: string;
	model?: string;
}

export interface CachedModel {
	meta?: MetaSnapshot;
	/** Several candidates tied for auto; none was picked. */
	ambiguous?: boolean;
	test?: TestResult;
}

export interface CachedProvider {
	discovered?: { at: number; ids: string[] };
	test?: TestResult;
	models: Record<string, CachedModel>;
}

export interface Cache {
	version: 1;
	providers: Record<string, CachedProvider>;
}

export const DEFAULT_FIELDS: Omit<ModelFields, "name"> = {
	contextWindow: 128000,
	maxTokens: 16384,
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

export const KNOWN_APIS = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"] as const;
