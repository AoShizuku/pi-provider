// Opening the panel and running the flows that go through overlays (docs/ui.md §1): one overlay at a time,
// each flow closes its overlay before opening the next one, and the panel stays open underneath.

import type { ExtensionContext, KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";

import { type Controller, errorText, type ProviderFields } from "../controller.js";
import { type Preset, presetsFrom } from "../models-dev.js";
import { effective, formatTokens } from "../resolve.js";
import type { ModelOverride, ModelState, ProviderEntry } from "../types.js";
import { inputLabel, OVERLAY_OPTIONS } from "./common.js";
import { FormView } from "./form.js";
import { type DiffItem, DiffView, type PickItem, PickerView } from "./lists.js";
import { batchForm, builtinBatchForm, builtinModelForm, modelForm } from "./model-form.js";
import { Panel, type PanelActions, type Tab } from "./panel.js";
import { builtinProviderForm, freeId, providerForm, slugify } from "./provider-form.js";

type Factory<T> = (tui: TUI, theme: Theme, keys: KeybindingsManager, done: (value: T) => void) => Component;

export interface OpenOptions {
	tab: Tab;
	/** Run right after the panel shows. */
	start?: { action: "add" } | { action: "refresh"; id: string };
}

export async function openPanel(ctx: Pick<ExtensionContext, "ui">, controller: Controller, options: OpenOptions): Promise<void> {
	// Re-read models.json on open so hand edits show immediately.
	controller.reloadModelsJson();
	let panel: Panel | undefined;
	let busy = false;

	/** Show an overlay and redraw it whenever the controller changes (tests finishing, discovery). */
	const overlay = <T>(factory: Factory<T>): Promise<T> =>
		ctx.ui.custom<T>(
			(tui, theme, keys, done) => {
				const stop = controller.onChange(() => tui.requestRender());
				return factory(tui, theme, keys, (value) => {
					stop();
					done(value);
				});
			},
			{ overlay: true, overlayOptions: { ...OVERLAY_OPTIONS } },
		);

	const run = (flow: () => Promise<void>) => {
		if (busy) return;
		busy = true;
		flow()
			.catch((error: unknown) => controller.setNotice(errorText(error), "error"))
			.finally(() => {
				busy = false;
				controller.emit();
			});
	};

	const form = (build: () => ReturnType<typeof providerForm>): Promise<boolean> => overlay<boolean>((tui, theme, keys, done) => new FormView(tui, theme, keys, build(), done));

	const detail = (theme: Theme, entry: Pick<ProviderEntry, "id" | "preset">, id: string): string => {
		const meta = controller.previewMeta(entry, { id });
		const { fields } = effective({ id, patch: {} }, meta);
		const source = meta ? theme.fg("dim", `${meta.ref.kind} (${meta.match})`) : theme.fg("warning", "⚠ no match");
		return `${formatTokens(fields.contextWindow).padStart(5)} ${formatTokens(fields.maxTokens).padStart(5)} ${fields.reasoning ? theme.fg("accent", "✻") : " "} ${inputLabel(fields.input).padEnd(8)} ${source}`;
	};

	const addProvider = async (): Promise<void> => {
		if (!controller.snapshot) void controller.ensureSnapshot();
		const reserved = controller.reservedIds();
		const presets = presetsFrom(controller.snapshot, reserved);
		const date = controller.snapshot ? new Date(controller.snapshot.fetchedAt).toISOString().slice(0, 10) : undefined;
		const preset = await overlay<Preset | "custom" | undefined>((tui, theme, keys, done) => {
			const items: PickItem<Preset | "custom">[] = [
				{ value: "custom", label: "Custom endpoint…", detail: theme.fg("dim", "any OpenAI / Anthropic / Google compatible API") },
				...presets.map((item, index) => ({
					value: item,
					label: item.name,
					keywords: `${item.id} ${item.baseUrl}`,
					group: index === 0 ? `models.dev ${date ?? ""}`.trim() : undefined,
					detail: `${theme.fg("dim", hostOf(item.baseUrl).padEnd(30))} ${item.builtin ? theme.fg("warning", "built-in · /login") : theme.fg("dim", item.api)}`,
				})),
			];
			if (presets.length === 0) items.push({ value: "custom", label: theme.fg("dim", "(models.dev presets not loaded yet)") });
			return new PickerView(tui, theme, keys, {
				title: "Add provider",
				items,
				search: true,
				note: (item, th) =>
					item.value !== "custom" && item.value.builtin
						? th.fg("warning", `pi has ${item.value.id} built in: /login ${item.value.id} is enough. Enter adds a separate custom provider anyway.`)
						: undefined,
			}, done);
		});
		if (preset === undefined) return;
		const taken = new Set([...controller.config.providers.map((entry) => entry.id), ...reserved]);
		let fields: ProviderFields =
			preset === "custom"
				? { id: "", name: "", api: "openai-completions", baseUrl: "", auth: { mode: "literal", value: "" }, discovery: { mode: "endpoint" }, enabled: true }
				: {
						id: freeId(slugify(preset.id), taken),
						name: preset.name,
						preset: preset.id,
						api: preset.api,
						baseUrl: preset.baseUrl,
						auth: { mode: "literal", value: "" },
						discovery: { mode: "endpoint" },
						enabled: true,
					};
		for (;;) {
			let pending: { fields: ProviderFields; ids: string[]; url?: string } | undefined;
			const saved = await form(() => {
				const options = providerForm(controller, fields, "create", async ({ fields: next, manualIds }) => {
					if (next.discovery.mode === "manual") {
						pending = { fields: next, ids: manualIds };
						return undefined;
					}
					const result = await controller.discover(next);
					if (!result.ok) {
						fields = next;
						return `${result.error} · or set Discovery to manual ids`;
					}
					pending = { fields: next, ids: result.ids, url: result.url };
					return undefined;
				});
				if (preset !== "custom") options.initialFocus = "Key";
				return options;
			});
			if (!saved || !pending) return;
			fields = pending.fields;
			const { ids, url } = pending;
			const manual = fields.discovery.mode === "manual";
			const chosen = await overlay<{ add: string[]; remove: string[] } | undefined>((tui, theme, keys, done) => {
				const items: DiffItem[] = ids.map((id) => ({ id, group: "new", checked: manual, detail: detail(theme, fields, id) }));
				const title = manual ? `Models · ${fields.id} · ${ids.length} typed` : `Models · ${fields.id} · ${url ?? ""} · ${ids.length} found`;
				return new DiffView(tui, theme, keys, title, items, true, done);
			});
			if (!chosen) continue;
			const models: ModelState[] = chosen.add.map((id) => ({ id, visible: true, origin: manual ? "manual" : "discovered", patch: {} }));
			if (!controller.saveProvider(fields, models)) return;
			controller.setNotice(`added ${fields.id} · ${models.length} model${models.length === 1 ? "" : "s"}`);
			panel?.focusProvider(fields.id, "models");
			void controller.test(fields.id);
			return;
		}
	};

	const editProvider = async (id: string): Promise<void> => {
		const entry = controller.provider(id);
		if (entry) {
			const { models: _models, ...fields } = entry;
			const saved = await form(() => providerForm(controller, fields, "edit", ({ fields: next }) => (controller.saveProvider(next) ? undefined : "not saved")));
			if (saved) controller.setNotice(`saved ${id}`);
			return;
		}
		controller.reloadModelsJson();
		const builtin = controller.builtinProvider(id);
		if (!builtin) return;
		await form(() => builtinProviderForm(controller, builtin));
	};

	const refresh = async (id: string): Promise<void> => {
		const entry = controller.provider(id);
		if (!entry) {
			if (controller.builtinProvider(id)) await controller.refreshBuiltin(id);
			return;
		}
		if (entry.discovery.mode === "manual") {
			controller.setNotice(`${id} uses manual ids; add models with a in Models`, "error");
			return;
		}
		const result = await controller.discover(entry);
		if (!result.ok) {
			controller.setNotice(`${id}: ${result.error}`, "error");
			return;
		}
		const found = new Set(result.ids);
		const have = new Set(entry.models.map((model) => model.id));
		const chosen = await overlay<{ add: string[]; remove: string[] } | undefined>((tui, theme, keys, done) => {
			const items: DiffItem[] = [
				...result.ids.filter((modelId) => !have.has(modelId)).map((modelId): DiffItem => ({ id: modelId, group: "new", checked: false, detail: detail(theme, entry, modelId) })),
				...entry.models
					.filter((model) => found.has(model.id) || model.origin === "manual")
					.map((model): DiffItem => ({ id: model.id, group: "kept", checked: true, detail: keptDetail(theme, controller, entry, model) })),
				...entry.models
					.filter((model) => !found.has(model.id) && model.origin === "discovered")
					.map((model): DiffItem => ({ id: model.id, group: "gone", checked: true, detail: theme.fg("dim", "uncheck to drop") })),
			];
			return new DiffView(tui, theme, keys, `Models · ${id} · ${result.url} · ${result.ids.length} found`, items, false, done);
		});
		if (!chosen) return;
		if (chosen.add.length === 0 && chosen.remove.length === 0) {
			controller.setNotice(`${id}: no changes`);
			return;
		}
		if (controller.applyDiff(id, chosen.add, chosen.remove, "discovered")) {
			controller.setNotice(`${id}: +${chosen.add.length} −${chosen.remove.length}`);
		}
	};

	const addModel = async (id: string): Promise<void> => {
		const entry = controller.provider(id);
		if (!entry) return;
		const how = await overlay<"discover" | "manual" | undefined>((tui, theme, keys, done) => {
			const items: PickItem<"discover" | "manual">[] = [];
			if (entry.discovery.mode === "endpoint") items.push({ value: "discover", label: "Discover from /models", detail: theme.fg("dim", "fetch the list and pick") });
			items.push({ value: "manual", label: "Enter id manually", detail: theme.fg("dim", "metadata is matched as you type") });
			return new PickerView(tui, theme, keys, { title: `Add model · ${id}`, items, search: false }, done);
		});
		if (how === "discover") return refresh(id);
		if (how !== "manual") return;
		const blank: ModelState = { id: "", visible: true, origin: "manual", patch: {} };
		const saved = await form(() => modelForm(controller, entry, blank, true, (state) => (controller.saveModels(id, [state]) ? undefined : "not saved")));
		if (saved) controller.setNotice(`added model to ${id}`);
	};

	const editModels = async (id: string, modelIds: string[]): Promise<void> => {
		const entry = controller.provider(id);
		if (entry) {
			const states = entry.models.filter((model) => modelIds.includes(model.id));
			if (states.length === 0) return;
			const [only] = states;
			const saved = await form(() =>
				states.length === 1 && only
					? modelForm(controller, entry, only, false, (state) => (controller.saveModels(id, [state]) ? undefined : "not saved"))
					: batchForm(controller, entry, states, (drafts) => (controller.saveModels(id, drafts) ? undefined : "not saved")),
			);
			if (saved) {
				controller.setNotice(states.length === 1 ? `saved ${only?.id}` : `saved ${states.length} models`);
				if (states.length > 1) panel?.clearMarks();
			}
			return;
		}
		// Built-in provider: re-read models.json and capture an optimistic lock snapshot before editing.
		controller.reloadModelsJson();
		if (controller.modelsJson.error) {
			controller.setNotice(`models.json error: ${controller.modelsJson.error}`, "error");
			return;
		}
		const builtin = controller.builtinProvider(id);
		if (!builtin) return;
		const targets = builtin.models.filter((model) => modelIds.includes(model.id));
		if (targets.length === 0) return;
		const expected = new Map<string, ModelOverride | undefined>(targets.map((model) => [model.id, structuredClone(model.override)]));
		const [only] = targets;
		const saved = await form(() =>
			targets.length === 1 && only
				? builtinModelForm(controller, builtin, only, (draft) => controller.saveBuiltinOverrides(id, new Map([[only.id, draft]]), expected))
				: builtinBatchForm(builtin, targets, (drafts) => controller.saveBuiltinOverrides(id, drafts, expected)),
		);
		if (saved) {
			controller.setNotice(targets.length === 1 ? `saved ${only?.id} (models.json)` : `saved ${targets.length} models (models.json)`);
			if (targets.length > 1) panel?.clearMarks();
		}
	};

	const actions: PanelActions = {
		addProvider: () => run(addProvider),
		editProvider: (id) => run(() => editProvider(id)),
		refresh: (id) => run(() => refresh(id)),
		addModel: (id) => run(() => addModel(id)),
		editModels: (id, ids) => run(() => editModels(id, ids)),
	};

	await ctx.ui.custom<void>((tui, theme, keys, done) => {
		panel = new Panel(tui, theme, keys, controller, actions, () => done(), options.tab);
		const start = options.start;
		if (start) {
			setTimeout(() => (start.action === "add" ? actions.addProvider() : actions.refresh(start.id)), 0);
		}
		return panel;
	});
}

function keptDetail(theme: Theme, controller: Controller, entry: ProviderEntry, model: ModelState): string {
	const meta = controller.meta(entry.id, model.id);
	const { fields } = effective(model, meta);
	const edited = Object.keys(model.patch).length > 0 ? theme.fg("accent", " • edited") : "";
	const hidden = model.visible ? "" : theme.fg("dim", " hidden");
	return `${formatTokens(fields.contextWindow).padStart(5)} ${formatTokens(fields.maxTokens).padStart(5)} ${fields.reasoning ? theme.fg("accent", "✻") : " "} ${inputLabel(fields.input).padEnd(8)} ${theme.fg("dim", meta?.ref.kind ?? "default")}${edited}${hidden}`;
}

function hostOf(url: string): string {
	try {
		return new URL(url).host;
	} catch {
		return url;
	}
}
