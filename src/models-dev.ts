// models.dev catalog (DESIGN.md §3.3): provider presets and model metadata. Kept as a trimmed local snapshot with
// an ETag; refreshed in the background at most once a day. No snapshot and no network = pi's catalog only.

import type { InputKind, ModelFields } from "./types.js";

export const MODELS_DEV_URL = "https://models.dev/api.json";
export const SNAPSHOT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 20_000;

export interface DevModel {
	id: string;
	fields: Partial<ModelFields>;
}

export interface DevProvider {
	id: string;
	name: string;
	/** Base URL, when models.dev has one. */
	baseUrl?: string;
	api: string;
	models: DevModel[];
}

export interface Snapshot {
	fetchedAt: number;
	etag?: string;
	providers: DevProvider[];
}

/** models.dev's `npm` field names the AI SDK package; map it to a pi API. */
export function npmToApi(npm: string | undefined): string {
	switch (npm) {
		case "@ai-sdk/anthropic":
			return "anthropic-messages";
		case "@ai-sdk/openai":
			return "openai-responses";
		case "@ai-sdk/google":
			return "google-generative-ai";
		default:
			return "openai-completions";
	}
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const num = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined);

/** Trust boundary: the downloaded catalog. Keep only what we use. */
export function parseModelsDev(raw: unknown): DevProvider[] {
	if (!isObject(raw)) return [];
	const providers: DevProvider[] = [];
	for (const [key, value] of Object.entries(raw)) {
		if (!isObject(value)) continue;
		const id = typeof value.id === "string" ? value.id : key;
		const models: DevModel[] = [];
		if (isObject(value.models)) {
			for (const [modelKey, model] of Object.entries(value.models)) {
				if (!isObject(model)) continue;
				models.push({ id: typeof model.id === "string" ? model.id : modelKey, fields: devFields(model) });
			}
		}
		providers.push({
			id,
			name: typeof value.name === "string" ? value.name : id,
			baseUrl: typeof value.api === "string" && /^https?:\/\//.test(value.api) ? value.api : undefined,
			api: npmToApi(typeof value.npm === "string" ? value.npm : undefined),
			models,
		});
	}
	return providers;
}

function devFields(model: Json): Partial<ModelFields> {
	const fields: Partial<ModelFields> = {};
	if (typeof model.name === "string") fields.name = model.name;
	if (isObject(model.limit)) {
		const context = num(model.limit.context);
		const output = num(model.limit.output);
		if (context) fields.contextWindow = context;
		if (output) fields.maxTokens = output;
	}
	if (typeof model.reasoning === "boolean") fields.reasoning = model.reasoning;
	const modalities = isObject(model.modalities) && Array.isArray(model.modalities.input) ? model.modalities.input : undefined;
	if (modalities) {
		const input: InputKind[] = ["text"];
		if (modalities.includes("image")) input.push("image");
		fields.input = input;
	} else if (typeof model.attachment === "boolean") {
		fields.input = model.attachment ? ["text", "image"] : ["text"];
	}
	if (isObject(model.cost)) {
		const input = num(model.cost.input);
		const output = num(model.cost.output);
		if (input !== undefined && output !== undefined) {
			fields.cost = { input, output, cacheRead: num(model.cost.cache_read) ?? 0, cacheWrite: num(model.cost.cache_write) ?? 0 };
		}
	}
	return fields;
}

export type FetchResult = { kind: "updated"; snapshot: Snapshot } | { kind: "not-modified" } | { kind: "failed"; error: string };

export async function fetchModelsDev(previous: Snapshot | undefined, fetchFn: typeof fetch = fetch): Promise<FetchResult> {
	try {
		const headers: Record<string, string> = { accept: "application/json" };
		if (previous?.etag) headers["if-none-match"] = previous.etag;
		const response = await fetchFn(MODELS_DEV_URL, { headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
		if (response.status === 304) return { kind: "not-modified" };
		if (!response.ok) return { kind: "failed", error: `HTTP ${response.status}` };
		const providers = parseModelsDev(await response.json());
		if (providers.length === 0) return { kind: "failed", error: "empty catalog" };
		return { kind: "updated", snapshot: { fetchedAt: Date.now(), etag: response.headers.get("etag") ?? undefined, providers } };
	} catch (error) {
		return { kind: "failed", error: error instanceof Error ? error.message : String(error) };
	}
}

export interface Preset {
	/** models.dev provider id; empty for the custom entry. */
	id: string;
	name: string;
	baseUrl: string;
	api: string;
	/** pi already ships this provider (use /login). */
	builtin: boolean;
}

/** Presets: providers with a base URL, sorted by name (Q6: nothing pinned). */
export function presetsFrom(snapshot: Snapshot | undefined, builtinIds: ReadonlySet<string>): Preset[] {
	if (!snapshot) return [];
	return snapshot.providers
		.filter((provider): provider is DevProvider & { baseUrl: string } => provider.baseUrl !== undefined)
		.map((provider) => ({ id: provider.id, name: provider.name, baseUrl: provider.baseUrl, api: provider.api, builtin: builtinIds.has(provider.id) }))
		.sort((a, b) => a.name.localeCompare(b.name));
}
