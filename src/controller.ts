// State and actions behind the panel: custom providers (config.json via registerProvider) and built-in
// providers (models.json modelOverrides via ModelRegistry.refresh + active-model sync), exposed side by side.

import type { Api, Context, Model, ModelsRefreshOptions, ModelsRefreshResult, Provider } from "@earendil-works/pi-ai";
import type { ProviderConfig } from "@earendil-works/pi-coding-agent";

import { CatalogBase, type CatalogModelBase } from "./catalog.js";
import { type DiscoverResult, discoverModels } from "./discover.js";
import { MetaIndex, type PiModelLike, resolveMeta } from "./metadata.js";
import { fetchModelsDev, SNAPSHOT_MAX_AGE_MS, type Snapshot } from "./models-dev.js";
import {
	cleanOverride,
	loadModelsJson,
	type ModelsJsonProviderInfo,
	type ModelsJsonSnapshot,
	updateModelOverrides,
} from "./models-json.js";
import { providerConfig, pruneBuiltinOverride, prunePatch } from "./resolve.js";
import type { Store } from "./store.js";
import type { Cache, CachedProvider, Config, MetaSnapshot, ModelOverride, ModelState, ProviderEntry, TestResult } from "./types.js";

export interface AuthStatusLike {
	configured: boolean;
	source?: "stored" | "runtime" | "environment" | "fallback" | "models_json_key" | "models_json_command";
	label?: string;
}

export interface ProviderHost {
	registerProvider(name: string, config: ProviderConfig): void;
	unregisterProvider(name: string): void;
	setModel?(model: Model<Api>): Promise<boolean>;
}

/** The parts of pi's ModelRegistry this plugin uses (newer methods optional for older pi / test mocks). */
export interface RegistryLike {
	getAll(): Model<Api>[];
	getAvailable?(): Model<Api>[];
	find(provider: string, modelId: string): Model<Api> | undefined;
	complete(model: Model<Api>, context: Context, options?: { maxTokens?: number; signal?: AbortSignal }): Promise<{ stopReason: string; errorMessage?: string }>;
	refresh?(options?: ModelsRefreshOptions): Promise<ModelsRefreshResult>;
	getProvider?(provider: string): Provider | undefined;
	getProviderAuthStatus?(provider: string): AuthStatusLike;
	getRegisteredProviderIds?(): readonly string[];
	getError?(): string | undefined;
}

export interface SessionLike {
	readonly modelRegistry: RegistryLike;
	readonly model: { provider: string; id: string } | undefined;
}

export interface BuiltinModelView {
	id: string;
	live: CatalogModelBase;
	base?: CatalogModelBase;
	override: ModelOverride;
	hasOverride: boolean;
}

export interface BuiltinProviderView {
	kind: "builtin";
	id: string;
	name: string;
	apis: string[];
	baseUrl: string | undefined;
	auth: AuthStatusLike;
	authLabel: string;
	models: BuiltinModelView[];
	overrideCount: number;
	modelsJson?: ModelsJsonProviderInfo;
}

export interface CustomProviderView extends ProviderEntry {
	kind: "custom";
}

export type ManagedProvider = CustomProviderView | BuiltinProviderView;

const TEST_TIMEOUT_MS = 60_000;

export type ProviderFields = Omit<ProviderEntry, "models">;

export class Controller {
	config: Config;
	cache: Cache;
	snapshot: Snapshot | undefined;
	modelsJson: ModelsJsonSnapshot;
	readonly catalogBase: CatalogBase;
	/** config.json exists but is unusable: nothing is registered and nothing is written. */
	loadError: string | undefined;
	readonly registerErrors = new Map<string, string>();
	/** "provider" or "provider/model" while a test, discovery, or catalog refresh runs. */
	readonly busy = new Set<string>();
	/** Short message for the panel's key line (saved, failed, …). */
	notice: { text: string; level: "info" | "error"; at: number } | undefined;

	private session: SessionLike | undefined;
	private index: MetaIndex | undefined;
	private readonly registered = new Set<string>();
	private readonly listeners = new Set<() => void>();
	private snapshotFetch: Promise<void> | undefined;

	constructor(
		readonly store: Store,
		private readonly host: ProviderHost,
	) {
		const loaded = store.loadConfig();
		this.config = loaded.value;
		this.loadError = loaded.error;
		this.cache = store.loadCache();
		this.snapshot = store.loadJson<Snapshot>(store.snapshotPath);
		if (this.snapshot && !Array.isArray(this.snapshot.providers)) this.snapshot = undefined;
		this.modelsJson = loadModelsJson(store.modelsJsonPath);
		this.catalogBase = new CatalogBase(store.modelsStorePath);
	}

	/** Register every custom provider from config + cached metadata. No network, no registry needed (startup). */
	registerAll(): void {
		for (const id of [...this.registered]) if (!this.config.providers.some((entry) => entry.id === id)) this.unregister(id);
		for (const entry of this.config.providers) this.apply(entry.id);
	}

	/** Session started: reload models.json, re-resolve metadata against pi's catalog, refresh models.dev in background. */
	attach(session: SessionLike): void {
		this.session = session;
		this.index = undefined;
		this.modelsJson = loadModelsJson(this.store.modelsJsonPath);
		this.catalogBase.reload();
		for (const id of this.refreshMeta()) this.apply(id);
		void this.ensureSnapshot();
	}

	detach(): void {
		this.session = undefined;
		this.index = undefined;
	}

	reloadModelsJson(): ModelsJsonSnapshot {
		this.modelsJson = loadModelsJson(this.store.modelsJsonPath);
		return this.modelsJson;
	}

	getSession(): SessionLike | undefined {
		return this.session;
	}

	onChange(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	emit(): void {
		for (const listener of this.listeners) listener();
	}

	setNotice(text: string, level: "info" | "error" = "info"): void {
		this.notice = { text, level, at: Date.now() };
		this.emit();
	}

	provider(id: string): ProviderEntry | undefined {
		return this.config.providers.find((entry) => entry.id === id);
	}

	cached(id: string): CachedProvider {
		let entry = this.cache.providers[id];
		if (!entry) {
			entry = { models: {} };
			this.cache.providers[id] = entry;
		}
		return entry;
	}

	meta(providerId: string, modelId: string): MetaSnapshot | undefined {
		return this.cache.providers[providerId]?.models[modelId]?.meta;
	}

	/** models.json modelOverrides shadowing a custom provider's model (DESIGN.md §3.1). */
	shadowingOverride(providerId: string, modelId: string): ModelOverride | undefined {
		return cleanOverride(this.modelsJson.providers[providerId]?.modelOverrides?.[modelId]);
	}

	/** Provider ids pi ships (or other extensions register): new custom providers must not reuse them. */
	reservedIds(): Set<string> {
		const ours = new Set(this.config.providers.map((entry) => entry.id));
		const ids = new Set<string>();
		for (const id of this.catalogBase.staticProviderIds) if (!ours.has(id)) ids.add(id);
		for (const model of this.session?.modelRegistry.getAll() ?? []) if (!ours.has(model.provider)) ids.add(model.provider);
		return ids;
	}

	/** True when `id` belongs to pi's built-in catalog (including Radius gateways), never custom models.json or extensions. */
	isBuiltinId(id: string): boolean {
		if (this.provider(id)) return false;
		if (this.catalogBase.staticProviderIds.has(id)) return true;
		if (this.modelsJson.providers[id]?.oauth === "radius") return true;
		return false;
	}

	/** Every built-in provider present in the registry, sorted by id. Default lists authenticated or overridden ones. */
	builtinProviders(includeUnconfigured = false): BuiltinProviderView[] {
		const registry = this.session?.modelRegistry;
		if (!registry) return [];
		const byProvider = new Map<string, Model<Api>[]>();
		for (const model of registry.getAll()) {
			if (!this.isBuiltinId(model.provider)) continue;
			const list = byProvider.get(model.provider);
			if (list) list.push(model);
			else byProvider.set(model.provider, [model]);
		}
		const availableProviders = new Set((registry.getAvailable?.() ?? []).map((model) => model.provider));
		const views: BuiltinProviderView[] = [];
		for (const [id, models] of byProvider) {
			const providerObj = registry.getProvider?.(id);
			const auth: AuthStatusLike = registry.getProviderAuthStatus
				? registry.getProviderAuthStatus(id)
				: { configured: availableProviders.has(id) };
			const mj = this.modelsJson.providers[id];
			const overrides = mj?.modelOverrides ?? {};
			const modelViews: BuiltinModelView[] = models.map((model) => {
				const live = modelToBase(model);
				const override = cleanOverride(overrides[model.id]) ?? {};
				const base = this.catalogBase.get(id, model.id) ?? (Object.keys(override).length === 0 ? live : undefined);
				return { id: model.id, live, base, override, hasOverride: Object.keys(override).length > 0 };
			});
			const overrideCount = modelViews.filter((item) => item.hasOverride).length;
			if (!includeUnconfigured && !auth.configured && overrideCount === 0) continue;
			const apis = [...new Set(models.map((model) => String(model.api)))];
			views.push({
				kind: "builtin",
				id,
				name: providerObj?.name ?? id,
				apis,
				baseUrl: providerObj?.baseUrl ?? models[0]?.baseUrl,
				auth,
				authLabel: describeBuiltinAuth(auth, providerObj),
				models: modelViews,
				overrideCount,
				modelsJson: mj,
			});
		}
		return views.sort((a, b) => a.id.localeCompare(b.id));
	}

	builtinProvider(id: string): BuiltinProviderView | undefined {
		return this.builtinProviders(true).find((view) => view.id === id);
	}

	/** Unified list: custom providers first (in config order), then built-in providers (sorted by id). */
	allProviders(includeUnconfiguredBuiltin = false): ManagedProvider[] {
		const custom: CustomProviderView[] = this.config.providers.map((entry) => ({ ...entry, kind: "custom" }));
		return [...custom, ...this.builtinProviders(includeUnconfiguredBuiltin)];
	}

	/** Number of unconfigured built-in providers currently hidden when `includeUnconfiguredBuiltin` is false. */
	hiddenBuiltinCount(): number {
		const all = this.builtinProviders(true);
		return all.filter((view) => !view.auth.configured && view.overrideCount === 0).length;
	}

	/** Total built-in model overrides across models.json. */
	builtinOverrideCount(): number {
		let count = 0;
		for (const [id, info] of Object.entries(this.modelsJson.providers)) {
			if (!this.isBuiltinId(id) || !info.modelOverrides) continue;
			for (const override of Object.values(info.modelOverrides)) {
				if (cleanOverride(override)) count++;
			}
		}
		return count;
	}

	/** Every API name pi's catalog uses (the Protocol choices beyond the common four). */
	knownApis(): string[] {
		return [...new Set((this.session?.modelRegistry.getAll() ?? []).map((model) => String(model.api)))].sort();
	}

	metaIndex(): MetaIndex {
		if (!this.index) {
			const ours = new Set(this.config.providers.map((entry) => entry.id));
			// Prefer the clean catalog base over live registry models so user modelOverrides don't leak into custom metadata.
			const piModels: PiModelLike[] = (this.session?.modelRegistry.getAll() ?? [])
				.filter((model) => !ours.has(model.provider))
				.map((model) => (this.catalogBase.get(model.provider, model.id) ?? model) as unknown as PiModelLike);
			this.index = new MetaIndex(piModels, this.snapshot?.providers ?? []);
		}
		return this.index;
	}

	/** Re-resolve metadata (all custom providers, or the given ones); returns the providers whose metadata changed. */
	refreshMeta(ids?: readonly string[]): string[] {
		if (!this.session) return [];
		const index = this.metaIndex();
		const changed: string[] = [];
		for (const entry of this.config.providers) {
			if (ids && !ids.includes(entry.id)) continue;
			const cached = this.cached(entry.id);
			let dirty = false;
			const live = new Set(entry.models.map((model) => model.id));
			for (const key of Object.keys(cached.models)) {
				if (!live.has(key)) {
					delete cached.models[key];
					dirty = true;
				}
			}
			for (const model of entry.models) {
				const { meta, ambiguous } = resolveMeta(index, model, entry.preset);
				const slot = cached.models[model.id] ?? {};
				if (JSON.stringify(slot.meta) !== JSON.stringify(meta) || Boolean(slot.ambiguous) !== ambiguous) {
					slot.meta = meta;
					slot.ambiguous = ambiguous || undefined;
					cached.models[model.id] = slot;
					dirty = true;
				}
			}
			if (dirty) changed.push(entry.id);
		}
		if (changed.length > 0) this.saveCache();
		return changed;
	}

	private saveCache(): void {
		try {
			this.store.saveCache(this.cache);
		} catch {
			// Derived data; the next run rebuilds it.
		}
	}

	/** (Re)register one custom provider from config + cache. Failures stay with that provider. */
	apply(id: string): void {
		const entry = this.provider(id);
		this.registerErrors.delete(id);
		if (this.registered.has(id)) this.unregister(id);
		if (!entry) return;
		let config: ProviderConfig | undefined;
		try {
			config = providerConfig(entry, (modelId) => this.meta(id, modelId));
		} catch (error) {
			this.registerErrors.set(id, errorText(error));
			return;
		}
		if (!config) return;
		try {
			this.host.registerProvider(id, config);
			this.registered.add(id);
		} catch (error) {
			this.registerErrors.set(id, errorText(error));
		}
	}

	private unregister(id: string): void {
		try {
			this.host.unregisterProvider(id);
		} catch {
			// Already gone.
		}
		this.registered.delete(id);
	}

	isRegistered(id: string): boolean {
		return this.registered.has(id);
	}

	/** Write a custom config change, then refresh metadata and registration of the touched providers. */
	private change(touched: readonly string[], mutate: (config: Config) => void): boolean {
		try {
			this.config = this.store.updateConfig(mutate);
			this.loadError = undefined;
		} catch (error) {
			this.setNotice(`not saved: ${errorText(error)}`, "error");
			return false;
		}
		this.index = undefined;
		this.refreshMeta(touched);
		for (const id of touched) this.apply(id);
		for (const id of Object.keys(this.cache.providers)) {
			if (!this.provider(id) && !this.isBuiltinId(id)) delete this.cache.providers[id];
		}
		this.saveCache();
		this.emit();
		return true;
	}

	/** Create or update a custom provider's own fields; its models are kept (or set, for a new provider). */
	saveProvider(fields: ProviderFields, models?: ModelState[]): boolean {
		return this.change([fields.id], (config) => {
			const existing = config.providers.find((entry) => entry.id === fields.id);
			if (existing) Object.assign(existing, fields, models ? { models } : {});
			else config.providers.push({ ...fields, models: models ?? [] });
			const target = config.providers.find((entry) => entry.id === fields.id);
			if (target) {
				for (const key of ["preset", "bearer", "headers", "compat"] as const) {
					if (fields[key] === undefined) delete target[key];
				}
			}
		});
	}

	deleteProvider(id: string): boolean {
		return this.change([id], (config) => {
			config.providers = config.providers.filter((entry) => entry.id !== id);
		});
	}

	setEnabled(id: string, enabled: boolean): boolean {
		return this.change([id], (config) => {
			const entry = config.providers.find((item) => item.id === id);
			if (entry) entry.enabled = enabled;
		});
	}

	/** Apply a refresh diff: add new models, drop removed ones; order follows the existing list, new ones last. */
	applyDiff(id: string, add: readonly string[], remove: readonly string[], origin: ModelState["origin"]): boolean {
		return this.change([id], (config) => {
			const entry = config.providers.find((item) => item.id === id);
			if (!entry) return;
			const removing = new Set(remove);
			entry.models = entry.models.filter((model) => !removing.has(model.id));
			const have = new Set(entry.models.map((model) => model.id));
			for (const modelId of add) {
				if (!have.has(modelId)) entry.models.push({ id: modelId, visible: true, origin, patch: {} });
			}
		});
	}

	/** Replace custom model states by id (form save); patches are pruned against the layer below. */
	saveModels(id: string, states: readonly ModelState[]): boolean {
		return this.change([id], (config) => {
			const entry = config.providers.find((item) => item.id === id);
			if (!entry) return;
			for (const state of states) {
				const index = entry.models.findIndex((model) => model.id === state.id);
				const cleaned: ModelState = { ...state, patch: prunePatch(state, this.previewMeta(entry, state)) };
				if (cleaned.lookup === "") delete cleaned.lookup;
				if (index >= 0) entry.models[index] = cleaned;
				else entry.models.push(cleaned);
			}
		});
	}

	setVisible(id: string, modelIds: readonly string[], visible: boolean): boolean {
		return this.change([id], (config) => {
			for (const model of config.providers.find((item) => item.id === id)?.models ?? []) {
				if (modelIds.includes(model.id)) model.visible = visible;
			}
		});
	}

	deleteModels(id: string, modelIds: readonly string[]): boolean {
		return this.change([id], (config) => {
			const entry = config.providers.find((item) => item.id === id);
			if (entry) entry.models = entry.models.filter((model) => !modelIds.includes(model.id));
		});
	}

	/**
	 * Write built-in modelOverrides to models.json, reload the provider in pi's registry, and sync the active
	 * session model if it was modified so changes take effect immediately without /model or /reload.
	 */
	async saveBuiltinOverrides(
		providerId: string,
		updates: ReadonlyMap<string, ModelOverride | undefined>,
		expected?: ReadonlyMap<string, ModelOverride | undefined>,
	): Promise<string | undefined> {
		const pruned = new Map<string, ModelOverride | undefined>();
		for (const [modelId, raw] of updates) {
			const base = this.catalogBase.get(providerId, modelId);
			pruned.set(modelId, pruneBuiltinOverride(raw, base));
		}
		const result = updateModelOverrides(this.store.modelsJsonPath, providerId, pruned, expected);
		this.modelsJson = loadModelsJson(this.store.modelsJsonPath);
		if (!result.ok) {
			this.emit();
			return result.error ?? "could not update models.json";
		}
		await this.syncBuiltinProvider(providerId, new Set(updates.keys()));
		this.index = undefined;
		this.emit();
		return undefined;
	}

	/** Reset overrides on specific built-in models, or all overrides of a built-in provider. */
	async resetBuiltinOverrides(providerId: string, modelIds?: readonly string[]): Promise<string | undefined> {
		const existing = this.modelsJson.providers[providerId]?.modelOverrides ?? {};
		const targets = modelIds ?? Object.keys(existing);
		const updates = new Map<string, ModelOverride | undefined>();
		const expected = new Map<string, ModelOverride | undefined>();
		for (const id of targets) {
			if (!(id in existing)) continue;
			updates.set(id, undefined);
			expected.set(id, existing[id]);
		}
		if (updates.size === 0) return undefined;
		return this.saveBuiltinOverrides(providerId, updates, expected);
	}

	/** Refresh a built-in provider's catalog from pi.dev (equivalent to pi update --models for one provider). */
	async refreshBuiltin(providerId: string): Promise<{ ok: boolean; error?: string }> {
		const registry = this.session?.modelRegistry;
		if (!registry?.refresh) return { ok: false, error: "catalog refresh not available" };
		if (this.busy.has(providerId)) return { ok: false, error: "already working" };
		this.busy.add(providerId);
		this.emit();
		try {
			const result = await registry.refresh({ allowNetwork: true, force: true, providers: [providerId] });
			this.catalogBase.reload();
			this.modelsJson = loadModelsJson(this.store.modelsJsonPath);
			this.index = undefined;
			await this.syncActiveModel(providerId);
			const err = result.errors.get(providerId);
			if (err) {
				const text = shortError(errorText(err));
				this.setNotice(`${providerId}: ${text}`, "error");
				return { ok: false, error: text };
			}
			this.setNotice(`refreshed ${providerId} catalog`);
			return { ok: true };
		} catch (error) {
			const text = shortError(errorText(error));
			this.setNotice(`${providerId}: ${text}`, "error");
			return { ok: false, error: text };
		} finally {
			this.busy.delete(providerId);
			this.emit();
		}
	}

	private async syncBuiltinProvider(providerId: string, touchedModels: ReadonlySet<string>): Promise<void> {
		const registry = this.session?.modelRegistry;
		if (registry?.refresh) {
			try {
				await registry.refresh({ allowNetwork: false, providers: [providerId] });
			} catch {
				// Keep the on-disk write; next /model picks it up.
			}
		}
		await this.syncActiveModel(providerId, touchedModels);
	}

	/** ModelRegistry.refresh() does not update AgentSession's active model reference; re-set it when affected. */
	private async syncActiveModel(providerId: string, touchedModels?: ReadonlySet<string>): Promise<void> {
		const current = this.currentModel();
		if (!current || current.provider !== providerId) return;
		if (touchedModels && !touchedModels.has(current.id)) return;
		const fresh = this.session?.modelRegistry.find(current.provider, current.id);
		if (!fresh || !this.host.setModel) return;
		try {
			await this.host.setModel(fresh);
		} catch {
			// Active model could not be re-applied (e.g. auth missing); registry still has the update.
		}
	}

	/** Metadata a model would get with its current pin / lookup (the form previews unsaved changes). */
	previewMeta(entry: Pick<ProviderEntry, "id" | "preset">, model: Pick<ModelState, "id" | "lookup" | "source">): MetaSnapshot | undefined {
		if (!this.session) return this.meta(entry.id, model.id);
		return resolveMeta(this.metaIndex(), model, entry.preset).meta;
	}

	private currentModel(): { provider: string; id: string } | undefined {
		try {
			return this.session?.model;
		} catch {
			return undefined;
		}
	}

	/** In use by the current session: deleting, disabling or hiding it would break the next request. */
	inUse(providerId: string, modelId?: string): boolean {
		const current = this.currentModel();
		return current?.provider === providerId && (modelId === undefined || current.id === modelId);
	}

	async discover(target: Pick<ProviderEntry, "id" | "api" | "baseUrl" | "auth" | "headers" | "discovery">): Promise<DiscoverResult> {
		this.busy.add(target.id);
		this.emit();
		try {
			const result = await discoverModels(target);
			if (result.ok && this.provider(target.id)) {
				this.cached(target.id).discovered = { at: Date.now(), ids: result.ids };
				this.saveCache();
			}
			return result;
		} finally {
			this.busy.delete(target.id);
			this.emit();
		}
	}

	/** Send one tiny request through pi's own request path (works for both custom and built-in providers). */
	async test(providerId: string, modelId?: string): Promise<TestResult> {
		const custom = this.provider(providerId);
		const builtin = custom ? undefined : this.builtinProvider(providerId);
		const target = modelId ?? (custom ? custom.models.find((model) => model.visible)?.id : builtin?.models[0]?.id);
		const key = modelId ? `${providerId}/${modelId}` : providerId;
		if (this.busy.has(key)) return { ok: false, at: Date.now(), message: "already testing" };
		let result: TestResult;
		const registry = this.session?.modelRegistry;
		const model = target ? registry?.find(providerId, target) : undefined;
		if (builtin && !builtin.auth.configured) {
			result = { ok: false, at: Date.now(), model: target, message: `not authenticated (/login ${providerId})` };
		} else if ((!custom && !builtin) || !target) {
			result = { ok: false, at: Date.now(), message: "no visible model to test" };
		} else if (!registry) {
			result = { ok: false, at: Date.now(), message: "no session" };
		} else if (!model) {
			result = { ok: false, at: Date.now(), model: target, message: this.registerErrors.get(providerId) ?? "model is not registered" };
		} else {
			this.busy.add(key);
			this.emit();
			const started = Date.now();
			try {
				const reply = await registry.complete(
					model,
					{ messages: [{ role: "user", content: "Reply with OK.", timestamp: Date.now() }] },
					{ maxTokens: 16, signal: AbortSignal.timeout(TEST_TIMEOUT_MS) },
				);
				const ok = reply.stopReason !== "error" && reply.stopReason !== "aborted";
				result = { ok, at: Date.now(), ms: Date.now() - started, model: target, message: ok ? undefined : shortError(reply.errorMessage ?? reply.stopReason) };
			} catch (error) {
				result = { ok: false, at: Date.now(), ms: Date.now() - started, model: target, message: shortError(errorText(error)) };
			} finally {
				this.busy.delete(key);
			}
		}
		if (custom || builtin) {
			const cached = this.cached(providerId);
			if (!modelId) cached.test = result;
			const hasTarget = custom ? custom.models.some((item) => item.id === target) : builtin?.models.some((item) => item.id === target);
			if (target && hasTarget) {
				cached.models[target] = { ...cached.models[target], test: result };
			}
			this.saveCache();
		}
		this.emit();
		return result;
	}

	/** Refresh the models.dev snapshot when it is missing or older than a day. Never throws. */
	ensureSnapshot(force = false): Promise<void> {
		if (this.snapshotFetch) return this.snapshotFetch;
		if (!force && this.snapshot && Date.now() - this.snapshot.fetchedAt < SNAPSHOT_MAX_AGE_MS) return Promise.resolve();
		this.snapshotFetch = (async () => {
			const result = await fetchModelsDev(this.snapshot);
			if (result.kind === "updated") {
				this.snapshot = result.snapshot;
				try {
					this.store.write(this.store.snapshotPath, result.snapshot);
				} catch {
					// Keep it in memory for this session.
				}
				this.index = undefined;
				for (const id of this.refreshMeta()) this.apply(id);
				this.emit();
			} else if (result.kind === "not-modified" && this.snapshot) {
				this.snapshot = { ...this.snapshot, fetchedAt: Date.now() };
				try {
					this.store.write(this.store.snapshotPath, this.snapshot);
				} catch {
					// Only the timestamp.
				}
			}
		})().finally(() => {
			this.snapshotFetch = undefined;
		});
		return this.snapshotFetch;
	}
}

function modelToBase(model: Model<Api>): CatalogModelBase {
	const raw = model as unknown as Record<string, unknown>;
	const costRaw = model.cost as unknown as Record<string, unknown>;
	const cost: CatalogModelBase["cost"] = {
		input: model.cost.input,
		output: model.cost.output,
		cacheRead: model.cost.cacheRead,
		cacheWrite: model.cost.cacheWrite,
	};
	if (typeof costRaw.imageOutput === "number") cost.imageOutput = costRaw.imageOutput;
	if (Array.isArray(costRaw.tiers) && costRaw.tiers.length > 0) cost.tiers = structuredClone(costRaw.tiers) as CatalogModelBase["cost"]["tiers"];
	return {
		provider: model.provider,
		id: model.id,
		name: model.name,
		api: String(model.api),
		baseUrl: model.baseUrl,
		contextWindow: model.contextWindow,
		maxTokens: model.maxTokens,
		reasoning: model.reasoning,
		thinkingLevelMap: model.thinkingLevelMap ? { ...model.thinkingLevelMap } : undefined,
		input: [...model.input],
		inputLimits: raw.inputLimits && typeof raw.inputLimits === "object" ? structuredClone(raw.inputLimits as Record<string, unknown>) : undefined,
		cost,
		promptCache: raw.promptCache && typeof raw.promptCache === "object" ? structuredClone(raw.promptCache as CatalogModelBase["promptCache"]) : undefined,
		samplingParams: raw.samplingParams && typeof raw.samplingParams === "object" ? structuredClone(raw.samplingParams as Record<string, unknown>) : undefined,
		samplingParamsByThinkingLevel:
			raw.samplingParamsByThinkingLevel && typeof raw.samplingParamsByThinkingLevel === "object"
				? structuredClone(raw.samplingParamsByThinkingLevel as CatalogModelBase["samplingParamsByThinkingLevel"])
				: undefined,
		compat: model.compat && typeof model.compat === "object" ? structuredClone(model.compat as Record<string, unknown>) : undefined,
	};
}

function describeBuiltinAuth(auth: AuthStatusLike, provider: Provider | undefined): string {
	const oauthName = provider?.auth?.oauth?.name;
	if (!auth.configured) {
		return auth.source === "stored" ? "stored credential failed (/login)" : "not configured (/login)";
	}
	switch (auth.source) {
		case "stored":
			return oauthName && !provider?.auth?.apiKey ? `/login · ${oauthName} ✓` : `/login ✓`;
		case "environment":
			return `env${auth.label ? ` · ${auth.label}` : ""} ✓`;
		case "runtime":
			return "--api-key ✓";
		case "models_json_key":
			return "models.json key ✓";
		case "models_json_command":
			return "models.json !cmd ✓";
		default:
			return "configured ✓";
	}
}

export function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** One line a person can act on. */
export function shortError(message: string): string {
	const text = message.replace(/\s+/g, " ").trim();
	if (/\b401\b|unauthori[sz]ed|invalid api key|incorrect api key/i.test(text)) return "401 key rejected";
	if (/\b403\b|forbidden/i.test(text)) return "403 forbidden";
	if (/\b404\b/.test(text)) return "404 not found (model id or missing /v1?)";
	if (/\b429\b|rate limit/i.test(text)) return "429 rate limited";
	if (/ENOTFOUND|EAI_AGAIN/.test(text)) return "host not found";
	if (/ECONNREFUSED/.test(text)) return "connection refused";
	if (/abort|timed? ?out/i.test(text)) return "timed out";
	if (/<!doctype|<html/i.test(text)) return "got an HTML page (base URL?)";
	return text.slice(0, 100);
}
