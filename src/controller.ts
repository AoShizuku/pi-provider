// State and actions behind the panel: config, cache, metadata, registration, discovery and tests.
// Every config change goes through the store (re-read, change, write), then the affected provider's metadata
// is re-resolved and the provider is registered again, so the change is live without /reload.

import type { Api, Context, Model } from "@earendil-works/pi-ai";
import type { ProviderConfig } from "@earendil-works/pi-coding-agent";

import { type DiscoverResult, discoverModels } from "./discover.js";
import { MetaIndex, type PiModelLike, resolveMeta } from "./metadata.js";
import { fetchModelsDev, SNAPSHOT_MAX_AGE_MS, type Snapshot } from "./models-dev.js";
import { prunePatch, providerConfig } from "./resolve.js";
import type { Store } from "./store.js";
import type { Cache, CachedProvider, Config, MetaSnapshot, ModelState, ProviderEntry, TestResult } from "./types.js";

export interface ProviderHost {
	registerProvider(name: string, config: ProviderConfig): void;
	unregisterProvider(name: string): void;
}

/** The parts of pi's ModelRegistry this plugin uses. */
export interface RegistryLike {
	getAll(): Model<Api>[];
	find(provider: string, modelId: string): Model<Api> | undefined;
	complete(model: Model<Api>, context: Context, options?: { maxTokens?: number; signal?: AbortSignal }): Promise<{ stopReason: string; errorMessage?: string }>;
}

export interface SessionLike {
	readonly modelRegistry: RegistryLike;
	readonly model: { provider: string; id: string } | undefined;
}

const TEST_TIMEOUT_MS = 60_000;

export type ProviderFields = Omit<ProviderEntry, "models">;

export class Controller {
	config: Config;
	cache: Cache;
	snapshot: Snapshot | undefined;
	/** config.json exists but is unusable: nothing is registered and nothing is written. */
	loadError: string | undefined;
	readonly registerErrors = new Map<string, string>();
	/** "provider" or "provider/model" while a test or discovery runs. */
	readonly busy = new Set<string>();
	/** Short message for the panel's key line (saved, failed, …). */
	notice: { text: string; level: "info" | "error"; at: number } | undefined;

	private session: SessionLike | undefined;
	private index: MetaIndex | undefined;
	private readonly registered = new Set<string>();
	private readonly listeners = new Set<() => void>();
	private snapshotFetch: Promise<void> | undefined;

	constructor(
		private readonly store: Store,
		private readonly host: ProviderHost,
	) {
		const loaded = store.loadConfig();
		this.config = loaded.value;
		this.loadError = loaded.error;
		this.cache = store.loadCache();
		this.snapshot = store.loadJson<Snapshot>(store.snapshotPath);
		if (this.snapshot && !Array.isArray(this.snapshot.providers)) this.snapshot = undefined;
	}

	/** Register every provider from config + cached metadata. No network, no registry needed (startup). */
	registerAll(): void {
		for (const id of [...this.registered]) if (!this.config.providers.some((entry) => entry.id === id)) this.unregister(id);
		for (const entry of this.config.providers) this.apply(entry.id);
	}

	/** Session started: re-resolve metadata against pi's catalog, refresh models.dev in the background. */
	attach(session: SessionLike): void {
		this.session = session;
		this.index = undefined;
		for (const id of this.refreshMeta()) this.apply(id);
		void this.ensureSnapshot();
	}

	detach(): void {
		this.session = undefined;
		this.index = undefined;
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

	/** Provider ids pi ships (or other extensions register): new providers must not reuse them. */
	reservedIds(): Set<string> {
		const ours = new Set(this.config.providers.map((entry) => entry.id));
		const ids = new Set<string>();
		for (const model of this.session?.modelRegistry.getAll() ?? []) if (!ours.has(model.provider)) ids.add(model.provider);
		return ids;
	}

	/** Every API name pi's catalog uses (the Protocol choices beyond the common four). */
	knownApis(): string[] {
		return [...new Set((this.session?.modelRegistry.getAll() ?? []).map((model) => String(model.api)))].sort();
	}

	metaIndex(): MetaIndex {
		if (!this.index) {
			const ours = new Set(this.config.providers.map((entry) => entry.id));
			const piModels = (this.session?.modelRegistry.getAll() ?? []).filter((model) => !ours.has(model.provider)) as unknown as PiModelLike[];
			this.index = new MetaIndex(piModels, this.snapshot?.providers ?? []);
		}
		return this.index;
	}

	/** Re-resolve metadata (all providers, or the given ones); returns the providers whose metadata changed. */
	refreshMeta(ids?: readonly string[]): string[] {
		// Without a session there is no pi catalog: keep what the cache has.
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

	/** (Re)register one provider from config + cache. Failures stay with that provider. */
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

	/** Write a config change, then refresh metadata and registration of the touched providers. */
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
			if (!this.provider(id)) delete this.cache.providers[id];
		}
		this.saveCache();
		this.emit();
		return true;
	}

	/** Create or update a provider's own fields; its models are kept (or set, for a new provider). */
	saveProvider(fields: ProviderFields, models?: ModelState[]): boolean {
		return this.change([fields.id], (config) => {
			const existing = config.providers.find((entry) => entry.id === fields.id);
			if (existing) Object.assign(existing, fields, models ? { models } : {});
			else config.providers.push({ ...fields, models: models ?? [] });
			// Optional fields cleared in the form must disappear, not linger from the old object.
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

	/** Replace model states by id (form save); patches are pruned against the layer below. */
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

	/** Metadata a model would get with its current pin / lookup (the form previews unsaved changes). */
	previewMeta(entry: Pick<ProviderEntry, "id" | "preset">, model: Pick<ModelState, "id" | "lookup" | "source">): MetaSnapshot | undefined {
		if (!this.session) return this.meta(entry.id, model.id);
		return resolveMeta(this.metaIndex(), model, entry.preset).meta;
	}

	/** In use by the current session: deleting, disabling or hiding it would break the next request. */
	inUse(providerId: string, modelId?: string): boolean {
		let current: { provider: string; id: string } | undefined;
		try {
			current = this.session?.model;
		} catch {
			current = undefined;
		}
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

	/** Send one tiny request through pi's own request path, so the test sees the registered configuration. */
	async test(providerId: string, modelId?: string): Promise<TestResult> {
		const entry = this.provider(providerId);
		const target = modelId ?? entry?.models.find((model) => model.visible)?.id;
		const key = modelId ? `${providerId}/${modelId}` : providerId;
		if (this.busy.has(key)) return { ok: false, at: Date.now(), message: "already testing" };
		let result: TestResult;
		const registry = this.session?.modelRegistry;
		const model = target ? registry?.find(providerId, target) : undefined;
		if (!entry || !target) result = { ok: false, at: Date.now(), message: "no visible model to test" };
		else if (!registry) result = { ok: false, at: Date.now(), message: "no session" };
		else if (!model) result = { ok: false, at: Date.now(), model: target, message: this.registerErrors.get(providerId) ?? "model is not registered" };
		else {
			this.busy.add(key);
			this.emit();
			const started = Date.now();
			try {
				const reply = await registry.complete(model, { messages: [{ role: "user", content: "Reply with OK.", timestamp: Date.now() }] }, {
					maxTokens: 16,
					signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
				});
				const ok = reply.stopReason !== "error" && reply.stopReason !== "aborted";
				result = { ok, at: Date.now(), ms: Date.now() - started, model: target, message: ok ? undefined : shortError(reply.errorMessage ?? reply.stopReason) };
			} catch (error) {
				result = { ok: false, at: Date.now(), ms: Date.now() - started, model: target, message: shortError(errorText(error)) };
			} finally {
				this.busy.delete(key);
			}
		}
		if (entry) {
			const cached = this.cached(providerId);
			if (!modelId) cached.test = result;
			if (target && entry.models.some((item) => item.id === target)) {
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
