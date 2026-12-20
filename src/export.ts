// /provider export [path] (DESIGN.md §3.8): render effective custom providers and built-in modelOverrides
// in pi's models.json shape with all literal secrets (apiKey and header values) redacted.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import type { Controller } from "./controller.js";
import { cleanOverride } from "./models-json.js";
import { providerConfig } from "./resolve.js";
import type { ModelOverride } from "./types.js";

const REDACTED = "<REDACTED>";

export interface ExportedModelsJson {
	$schema: string;
	providers: Record<string, Record<string, unknown>>;
}

function isNonSecretRef(value: string): boolean {
	return value.startsWith("$") || value.startsWith("!");
}

function redactHeaders(headers: Record<string, string> | undefined): Record<string, string> | undefined {
	if (!headers || Object.keys(headers).length === 0) return undefined;
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(headers)) {
		out[key] = isNonSecretRef(value) ? value : REDACTED;
	}
	return out;
}

function redactOverride(override: ModelOverride): ModelOverride {
	const copy = structuredClone(override);
	if (copy.headers) copy.headers = redactHeaders(copy.headers);
	return copy;
}

export function buildExport(controller: Controller): ExportedModelsJson {
	controller.reloadModelsJson();
	const providers: Record<string, Record<string, unknown>> = {};

	for (const entry of controller.config.providers) {
		const config = providerConfig(entry, (modelId) => controller.meta(entry.id, modelId));
		if (!config) continue;
		const apiKey = entry.auth.mode === "literal" ? REDACTED : config.apiKey;
		const models = (config.models ?? []).map((model) => {
			const copy = structuredClone(model) as unknown as Record<string, unknown>;
			if (copy.headers && typeof copy.headers === "object") {
				copy.headers = redactHeaders(copy.headers as Record<string, string>);
			}
			return copy;
		});
		const out: Record<string, unknown> = {
			name: config.name,
			baseUrl: config.baseUrl,
			api: config.api,
			apiKey,
		};
		if (config.authHeader) out.authHeader = true;
		const headers = redactHeaders(config.headers);
		if (headers) out.headers = headers;
		out.models = models;
		providers[entry.id] = out;
	}

	// Include built-in modelOverrides from models.json (redacting literal header values).
	for (const [providerId, info] of Object.entries(controller.modelsJson.providers)) {
		if (!controller.isBuiltinId(providerId) || !info.modelOverrides) continue;
		const overrides: Record<string, ModelOverride> = {};
		for (const [modelId, raw] of Object.entries(info.modelOverrides)) {
			const cleaned = cleanOverride(raw);
			if (cleaned) overrides[modelId] = redactOverride(cleaned);
		}
		if (Object.keys(overrides).length > 0) {
			providers[providerId] = { modelOverrides: overrides };
		}
	}

	return {
		$schema: "https://pi.dev/schemas/models.schema.json",
		providers,
	};
}

export function formatExport(controller: Controller): string {
	return `${JSON.stringify(buildExport(controller), null, 2)}\n`;
}

export function writeExportFile(controller: Controller, targetPath: string, cwd: string): string {
	const abs = resolve(cwd, targetPath);
	mkdirSync(dirname(abs), { recursive: true });
	writeFileSync(abs, formatExport(controller), "utf8");
	return abs;
}
