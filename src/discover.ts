// Model discovery (DESIGN.md §3.4): GET the provider's model list with the resolved key and headers.

import { resolveAuth, resolveValue } from "./auth.js";
import type { ProviderEntry } from "./types.js";

const TIMEOUT_MS = 15_000;
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_MODELS = 10_000;
const MAX_PAGES = 20;

export type DiscoverResult = { ok: true; ids: string[]; url: string } | { ok: false; error: string };

type Target = Pick<ProviderEntry, "api" | "baseUrl" | "auth" | "headers" | "discovery">;

/** URLs to try in order: the configured path, or /models then /v1/models. */
export function modelListUrls(baseUrl: string, path?: string): string[] {
	const base = baseUrl.replace(/\/+$/, "");
	if (path) return [`${base}${path.startsWith("/") ? path : `/${path}`}`];
	const urls = [`${base}/models`];
	if (!/\/v\d+[a-z]*$/i.test(base)) urls.push(`${base}/v1/models`);
	return urls;
}

export async function discoverModels(target: Target, fetchFn: typeof fetch = fetch): Promise<DiscoverResult> {
	const key = resolveAuth(target.auth);
	if (!key.ok) return { ok: false, error: key.error };
	const headers: Record<string, string> = { accept: "application/json" };
	if (key.value) {
		if (target.api === "anthropic-messages") {
			headers["x-api-key"] = key.value;
			headers["anthropic-version"] = "2023-06-01";
		} else if (target.api !== "google-generative-ai") {
			headers.authorization = `Bearer ${key.value}`;
		}
	}
	for (const [name, raw] of Object.entries(target.headers ?? {})) {
		const value = resolveValue(raw);
		if (!value.ok) return { ok: false, error: `header ${name}: ${value.error}` };
		if (value.value !== undefined) headers[name.toLowerCase()] = value.value;
	}
	const path = target.discovery.mode === "endpoint" ? target.discovery.path : undefined;
	let lastError = "no URL to try";
	for (const url of modelListUrls(target.baseUrl, path)) {
		const result = await fetchAll(url, headers, target.api === "google-generative-ai" ? key.value : undefined, fetchFn);
		if (result.ok) return result;
		lastError = result.error;
		// Only a missing route is worth another URL; auth or server errors would fail there too.
		if (!("retry" in result) || !result.retry) break;
	}
	return { ok: false, error: lastError };
}

async function fetchAll(
	url: string,
	headers: Record<string, string>,
	googleKey: string | undefined,
	fetchFn: typeof fetch,
): Promise<DiscoverResult | { ok: false; error: string; retry: boolean }> {
	const ids: string[] = [];
	let next: string | undefined = withQuery(url, googleKey ? { key: googleKey } : {});
	for (let page = 0; next && page < MAX_PAGES; page++) {
		let response: Response;
		let text: string;
		try {
			response = await fetchFn(next, { headers, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
			if (response.status >= 300 && response.status < 400) {
				return { ok: false, error: `redirected to ${response.headers.get("location") ?? "?"} (not followed)`, retry: false };
			}
			text = await readCapped(response);
		} catch (error) {
			return { ok: false, error: networkError(error), retry: false };
		}
		if (!response.ok) return { ok: false, error: httpError(response.status, text), retry: response.status === 404 || response.status === 405 };
		let body: unknown;
		try {
			body = JSON.parse(text);
		} catch {
			return { ok: false, error: /^\s*</.test(text) ? "got an HTML page, not JSON (is the base URL right?)" : "response is not JSON", retry: true };
		}
		ids.push(...extractIds(body));
		if (ids.length > MAX_MODELS) break;
		next = nextPage(url, body, googleKey);
	}
	if (ids.length === 0) return { ok: false, error: "the endpoint returned no models", retry: false };
	return { ok: true, ids: [...new Set(ids)].slice(0, MAX_MODELS), url };
}

async function readCapped(response: Response): Promise<string> {
	const length = Number(response.headers.get("content-length") ?? 0);
	if (length > MAX_BYTES) throw new Error("model list is too large");
	const text = await response.text();
	return text.length > MAX_BYTES ? text.slice(0, MAX_BYTES) : text;
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

/** Trust boundary: accepts {data:[...]}, {models:[...]}, or a bare array; ids from id / model / name. */
export function extractIds(body: unknown): string[] {
	const list = Array.isArray(body) ? body : isObject(body) ? (Array.isArray(body.data) ? body.data : Array.isArray(body.models) ? body.models : []) : [];
	const ids: string[] = [];
	for (const item of list) {
		if (typeof item === "string") ids.push(item);
		else if (isObject(item)) {
			if (item.available === false) continue;
			const id = [item.id, item.model, item.name].find((value): value is string => typeof value === "string" && value.length > 0);
			// Google lists "models/gemini-2.5-pro"; pi wants the bare id.
			if (id) ids.push(id.replace(/^models\//, ""));
		}
	}
	return ids;
}

function nextPage(url: string, body: unknown, googleKey: string | undefined): string | undefined {
	if (!isObject(body)) return undefined;
	// Anthropic: has_more + last_id.
	if (body.has_more === true && typeof body.last_id === "string") return withQuery(url, { after_id: body.last_id, ...(googleKey ? { key: googleKey } : {}) });
	// Google: nextPageToken.
	if (typeof body.nextPageToken === "string" && body.nextPageToken) return withQuery(url, { pageToken: body.nextPageToken, ...(googleKey ? { key: googleKey } : {}) });
	return undefined;
}

function withQuery(url: string, query: Record<string, string>): string {
	const parsed = new URL(url);
	for (const [key, value] of Object.entries(query)) parsed.searchParams.set(key, value);
	return parsed.toString();
}

export function httpError(status: number, text: string): string {
	const detail = text.replace(/\s+/g, " ").trim().slice(0, 120);
	switch (status) {
		case 401:
		case 403:
			return `HTTP ${status}: key rejected`;
		case 404:
			return "HTTP 404: no model list here (missing /v1?)";
		case 429:
			return "HTTP 429: rate limited";
		default:
			return `HTTP ${status}${detail ? `: ${detail}` : ""}`;
	}
}

export function networkError(error: unknown): string {
	const message = error instanceof Error ? `${error.message} ${String((error as { cause?: unknown }).cause ?? "")}` : String(error);
	if (/ENOTFOUND|EAI_AGAIN/.test(message)) return "host not found (DNS)";
	if (/ECONNREFUSED/.test(message)) return "connection refused";
	if (/certificate|SSL|TLS/i.test(message)) return "TLS error";
	if (/abort|timeout/i.test(message)) return "timed out";
	return message.trim().slice(0, 120);
}
