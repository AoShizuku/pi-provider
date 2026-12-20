// /provider doctor (DESIGN.md §3.8): diagnose config.json, models.json, registration errors, missing metadata,
// shadowed fields, unknown/invalid modelOverrides, and stale models.dev snapshots.

import { resolveAuth } from "./auth.js";
import type { Controller } from "./controller.js";
import { validateModelOverride } from "./models-json.js";
import { isUnsourced } from "./resolve.js";

export interface DoctorItem {
	level: "ok" | "warn" | "error";
	text: string;
}

const STALE_SNAPSHOT_MS = 7 * 24 * 60 * 60 * 1000;

export function runDoctor(controller: Controller): DoctorItem[] {
	controller.reloadModelsJson();
	const items: DoctorItem[] = [];

	// 1. config.json
	if (controller.loadError) {
		items.push({ level: "error", text: `config.json: ${controller.loadError}` });
	} else {
		const enabled = controller.config.providers.filter((entry) => entry.enabled).length;
		items.push({ level: "ok", text: `config.json ok (${enabled}/${controller.config.providers.length} custom providers enabled)` });
	}

	// 2. models.json & pi registry errors
	const mj = controller.modelsJson;
	if (mj.error) {
		items.push({ level: "error", text: `models.json: ${mj.error}` });
	} else if (mj.exists) {
		const overrideCount = Object.values(mj.providers).reduce((sum, p) => sum + Object.keys(p.modelOverrides ?? {}).length, 0);
		items.push({ level: "ok", text: `models.json ok (${overrideCount} model override${overrideCount === 1 ? "" : "s"})` });
	} else {
		items.push({ level: "ok", text: "models.json not present (created when you override a built-in model)" });
	}

	const registry = controller.getSession()?.modelRegistry;
	const registryError = registry?.getError?.();
	if (registryError) items.push({ level: "error", text: `pi registry: ${registryError}` });

	// 3. Custom provider registration & auth
	for (const [id, err] of controller.registerErrors) {
		items.push({ level: "error", text: `provider ${id} failed to register: ${err}` });
	}
	for (const entry of controller.config.providers) {
		if (!entry.enabled) continue;
		if (entry.auth.mode === "env" || entry.auth.mode === "literal") {
			const resolved = resolveAuth(entry.auth);
			if (!resolved.ok) items.push({ level: "warn", text: `provider ${entry.id}: ${resolved.error}` });
		}
	}

	// 4. Custom models: missing metadata & models.json shadowing
	const unsourced: string[] = [];
	const shadowed: string[] = [];
	for (const entry of controller.config.providers) {
		const mjProvider = mj.providers[entry.id];
		if (mjProvider && (mjProvider.baseUrl || mjProvider.models?.length || mjProvider.apiKey)) {
			items.push({ level: "warn", text: `provider ${entry.id} is also configured in models.json` });
		}
		for (const model of entry.models) {
			if (model.visible && isUnsourced(model, controller.meta(entry.id, model.id))) {
				unsourced.push(`${entry.id}/${model.id}`);
			}
			if (controller.shadowingOverride(entry.id, model.id)) {
				shadowed.push(`${entry.id}/${model.id}`);
			}
		}
	}
	if (unsourced.length > 0) {
		items.push({ level: "warn", text: `${unsourced.length} model(s) using default limits (no metadata): ${previewList(unsourced)}` });
	}
	if (shadowed.length > 0) {
		items.push({ level: "warn", text: `${shadowed.length} custom model(s) shadowed by models.json modelOverrides: ${previewList(shadowed)}` });
	}

	// 5. models.json modelOverrides diagnostics (unknown provider/model ids, invalid override schema)
	if (!mj.error) {
		const allModels = registry?.getAll() ?? [];
		const knownProviders = new Set<string>([
			...controller.config.providers.map((entry) => entry.id),
			...controller.catalogBase.staticProviderIds,
			...allModels.map((model) => model.provider),
		]);
		const modelsByProvider = new Map<string, Set<string>>();
		for (const model of allModels) {
			let set = modelsByProvider.get(model.provider);
			if (!set) {
				set = new Set<string>();
				modelsByProvider.set(model.provider, set);
			}
			set.add(model.id);
		}
		for (const [providerId, info] of Object.entries(mj.providers)) {
			if (!info.modelOverrides) continue;
			const providerExists = knownProviders.has(providerId) || Boolean(info.models?.length);
			if (!providerExists) {
				items.push({ level: "warn", text: `models.json: unknown provider "${providerId}" (typo?)` });
			}
			for (const [modelId, override] of Object.entries(info.modelOverrides)) {
				const problem = validateModelOverride(override);
				if (problem) items.push({ level: "error", text: `models.json ${providerId}/${modelId}: ${problem}` });
				if (registry && providerExists && !modelsByProvider.get(providerId)?.has(modelId)) {
					items.push({ level: "warn", text: `models.json: override for unknown model "${providerId}/${modelId}"` });
				}
			}
		}
	}

	// 6. models.dev snapshot freshness
	if (!controller.snapshot) {
		items.push({ level: "warn", text: "models.dev snapshot missing (using pi catalog only)" });
	} else {
		const ageMs = Date.now() - controller.snapshot.fetchedAt;
		if (ageMs > STALE_SNAPSHOT_MS) {
			const days = Math.floor(ageMs / (24 * 60 * 60 * 1000));
			items.push({ level: "warn", text: `models.dev snapshot is ${days}d old` });
		}
	}

	return items;
}

export function formatDoctorReport(items: readonly DoctorItem[]): { text: string; severity: "info" | "warning" | "error" } {
	const glyph = { ok: "✓", warn: "⚠", error: "✗" } as const;
	const text = items.map((item) => `${glyph[item.level]} ${item.text}`).join("\n");
	const severity = items.some((item) => item.level === "error")
		? "error"
		: items.some((item) => item.level === "warn")
			? "warning"
			: "info";
	return { text, severity };
}

function previewList(values: readonly string[], limit = 5): string {
	return values.length <= limit ? values.join(", ") : `${values.slice(0, limit).join(", ")} (+${values.length - limit} more)`;
}
