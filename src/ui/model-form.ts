// Model forms (docs/ui.md §6): single model with per-field provenance tags, or batch edit where only changed
// fields are written. Shared across custom providers (config.json) and built-in providers (models.json).

import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth } from "@earendil-works/pi-tui";

import type { BuiltinModelView, BuiltinProviderView, Controller } from "../controller.js";
import { pickAuto, refKey } from "../metadata.js";
import { checkInputLimits, checkPromptCache, checkSamplingByLevel } from "../models-json.js";
import {
	effective,
	effectiveBuiltin,
	type FieldKey,
	formatCost,
	formatCostTiers,
	formatTokens,
	parseTokens,
	supportsSamplingParams,
} from "../resolve.js";
import {
	COST_KEYS,
	type CostKey,
	type InputKind,
	type ModelOverride,
	type ModelPatch,
	type ModelState,
	type PromptCache,
	type ProviderEntry,
	type SamplingByLevel,
	type SourcePin,
	THINKING_LEVELS,
	type ThinkingLevel,
	type ThinkingLevelMap,
} from "../types.js";
import { originTag, printable } from "./common.js";
import { ChoiceRow, type FormOptions, HeadingRow, NoteRow, type Row, SectionRow, TextRow } from "./form.js";
import { jsonRow } from "./provider-form.js";

const COST_LABEL: Record<CostKey, string> = { input: "Input", output: "Output", cacheRead: "Cache read", cacheWrite: "Cache write" };
const INPUT_OPTIONS: { value: InputKind[]; label: string }[] = [
	{ value: ["text"], label: "text" },
	{ value: ["text", "image"], label: "text + image" },
];

function parseCost(text: string): number | undefined {
	const value = Number(text.trim());
	return text.trim() !== "" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

const ADVANCED_KEYS = ["headers", "compat", "samplingParams", "samplingParamsByThinkingLevel", "promptCache", "inputLimits"] as const;

function advancedSection(patch: ModelPatch, api: string): { section: SectionRow; rows: Row[] } {
	const section = new SectionRow("Advanced", (theme) => {
		const set = ADVANCED_KEYS.filter((key) => patch[key] && Object.keys(patch[key] ?? {}).length > 0);
		return theme.fg("dim", set.length > 0 ? set.join(" · ") : "headers · compat · sampling · cache · limits");
	});
	const rows: Row[] = [
		jsonRow(
			"Headers",
			() => patch.headers,
			(value) => {
				if (value) patch.headers = value as Record<string, string>;
				else delete patch.headers;
			},
			(value) => (Object.values(value).every((item) => typeof item === "string") ? undefined : "values must be strings"),
			{ depth: 1, parent: section },
		),
		jsonRow(
			"Compat",
			() => patch.compat,
			(value) => {
				if (value) patch.compat = value;
				else delete patch.compat;
			},
			undefined,
			{ depth: 1, parent: section },
		),
		jsonRow(
			"Sampling",
			() => patch.samplingParams,
			(value) => {
				if (value) patch.samplingParams = value;
				else delete patch.samplingParams;
			},
			undefined,
			{ depth: 1, parent: section, visible: () => supportsSamplingParams(api) },
		),
		jsonRow(
			"Sampling/level",
			() => patch.samplingParamsByThinkingLevel as Record<string, unknown> | undefined,
			(value) => {
				if (value) patch.samplingParamsByThinkingLevel = value as SamplingByLevel;
				else delete patch.samplingParamsByThinkingLevel;
			},
			checkSamplingByLevel,
			{ depth: 1, parent: section, visible: () => supportsSamplingParams(api) },
		),
		jsonRow(
			"Prompt cache",
			() => patch.promptCache as Record<string, unknown> | undefined,
			(value) => {
				if (value) patch.promptCache = value as PromptCache;
				else delete patch.promptCache;
			},
			checkPromptCache,
			{ depth: 1, parent: section },
		),
		jsonRow(
			"Input limits",
			() => patch.inputLimits,
			(value) => {
				if (value) patch.inputLimits = value;
				else delete patch.inputLimits;
			},
			checkInputLimits,
			{ depth: 1, parent: section },
		),
	];
	return { section, rows };
}

/** Single custom-model form. `isNew`: manually added model, id editable and matched as you type. */
export function modelForm(controller: Controller, entry: ProviderEntry, state: ModelState, isNew: boolean, save: (state: ModelState) => string | undefined): FormOptions {
	const draft: ModelState = structuredClone(state);
	const start = JSON.stringify(draft);
	const taken = new Set(entry.models.map((model) => model.id));
	const meta = () => controller.previewMeta(entry, draft);
	const shadow = () => (isNew ? undefined : controller.shadowingOverride(entry.id, draft.id));
	const eff = () => effective(draft, meta(), shadow());
	const tag = (key: FieldKey) => (theme: Theme) => originTag(theme, eff().origin[key]);
	const patch = draft.patch;

	const numberRow = (label: string, key: "contextWindow" | "maxTokens"): TextRow =>
		new TextRow({
			label,
			get: () => String(eff().fields[key]),
			set: (text) => {
				const value = parseTokens(text);
				if (value === undefined) return "a number, e.g. 128k";
				patch[key] = value;
				return undefined;
			},
			note: () => `(${formatTokens(eff().fields[key])})`,
			tag: tag(key),
			reset: () => {
				delete patch[key];
			},
		});

	const costRow = (key: CostKey): TextRow =>
		new TextRow({
			label: COST_LABEL[key],
			get: () => String(eff().fields.cost[key]),
			display: () => formatCost(eff().fields.cost[key]),
			set: (text) => {
				const value = parseCost(text);
				if (value === undefined) return "$ per 1M tokens";
				patch.cost = { ...patch.cost, [key]: value };
				return undefined;
			},
			tag: tag(`cost.${key}`),
			reset: () => {
				if (!patch.cost) return;
				delete patch.cost[key];
				if (Object.keys(patch.cost).length === 0) delete patch.cost;
			},
		});

	let memo: { key: string; options: { value: string; label: string }[] } | undefined;
	const metadataOptions = (): { value: string; label: string }[] => {
		const key = `${draft.lookup || draft.id}\u0000${JSON.stringify(draft.source)}`;
		if (memo?.key !== key) memo = { key, options: buildMetadataOptions() };
		return memo.options;
	};
	const buildMetadataOptions = (): { value: string; label: string }[] => {
		const index = controller.metaIndex();
		const lookup = draft.lookup || draft.id;
		const candidates = index.candidates(lookup, entry.preset);
		const auto = pickAuto(candidates);
		const describe = (fields: { contextWindow?: number; maxTokens?: number }) =>
			fields.contextWindow ? `${formatTokens(fields.contextWindow)}/${formatTokens(fields.maxTokens ?? 0)}` : "";
		const autoLabel = auto.chosen
			? `auto · ${auto.chosen.ref.kind} ${auto.chosen.ref.provider}/${auto.chosen.ref.id} (${auto.chosen.match})`
			: auto.ambiguous
				? "auto · several candidates, pick one"
				: "auto · no match";
		const options = [{ value: "auto", label: autoLabel }];
		const seen = new Set<string>();
		for (const candidate of candidates.slice(0, 30)) {
			const key = refKey(candidate.ref);
			if (seen.has(key)) continue;
			seen.add(key);
			options.push({ value: key, label: `${candidate.ref.kind} ${candidate.ref.provider}/${candidate.ref.id} · ${candidate.match} ${describe(candidate.fields)}` });
		}
		if (draft.source && draft.source.kind !== "none" && !seen.has(refKey(draft.source))) {
			options.push({ value: refKey(draft.source), label: `${draft.source.kind} ${draft.source.provider}/${draft.source.id} · pinned` });
		}
		options.push({ value: "none", label: "none · defaults only" });
		return options;
	};
	const refByKey = (key: string): SourcePin | undefined => {
		if (key === "auto") return undefined;
		if (key === "none") return { kind: "none" };
		const found = controller.metaIndex().entries.find((item) => refKey(item.ref) === key);
		return found ? { ...found.ref } : draft.source;
	};

	const reasoningOn = () => eff().fields.reasoning;
	const levels = new SectionRow("Thinking levels", (theme) => levelSummary(theme, eff().fields.thinkingLevelMap), {
		visible: reasoningOn,
		tag: tag("thinkingLevelMap"),
	});
	const levelRows = THINKING_LEVELS.map(
		(level) =>
			new LevelRow(
				level,
				levels,
				() => eff().fields.thinkingLevelMap,
				(value) => {
					const map: ThinkingLevelMap = { ...eff().fields.thinkingLevelMap };
					if (value === undefined) delete map[level];
					else map[level] = value;
					patch.thinkingLevelMap = map;
				},
				() => {
					delete patch.thinkingLevelMap;
				},
			),
	);
	const adv = advancedSection(patch, entry.api);

	const rows: Row[] = [
		new NoteRow(
			(theme) => theme.fg("warning", "⚠ Some fields are overridden by models.json; edits to those fields will not take effect."),
			() => shadow() !== undefined,
		),
		new TextRow({
			label: "ID",
			get: () => draft.id,
			readonly: () => !isNew,
			placeholder: "model id as the API expects it",
			validate: (text) => (!text.trim() ? "required" : taken.has(text.trim()) ? "already added" : undefined),
			set: (text) => {
				draft.id = text.trim();
				if (!draft.id) return "required";
				if (taken.has(draft.id)) return "already added";
				return undefined;
			},
		}),
		new TextRow({
			label: "Name",
			get: () => eff().fields.name,
			set: (text) => {
				if (!text.trim()) return "required";
				patch.name = text;
				return undefined;
			},
			tag: tag("name"),
			reset: () => {
				delete patch.name;
			},
		}),
		new TextRow({
			label: "Label",
			placeholder: "short note in /model",
			get: () => patch.label ?? "",
			set: (text) => {
				const trimmed = text.trim();
				if (trimmed) patch.label = trimmed;
				else delete patch.label;
				return undefined;
			},
			tag: (theme) => (patch.label ? originTag(theme, "edited") : ""),
			reset: () => {
				delete patch.label;
			},
		}),
		new TextRow({
			label: "Rank",
			placeholder: "0 (lower sorts first)",
			get: () => (patch.rank === undefined ? "" : String(patch.rank)),
			set: (text) => {
				const trimmed = text.trim();
				if (!trimmed) {
					delete patch.rank;
					return undefined;
				}
				const value = Number(trimmed);
				if (!Number.isFinite(value)) return "a number, e.g. -1 or 1";
				if (value === 0) delete patch.rank;
				else patch.rank = value;
				return undefined;
			},
			tag: (theme) => (patch.rank !== undefined ? originTag(theme, "edited") : ""),
			reset: () => {
				delete patch.rank;
			},
		}),
		new ChoiceRow<boolean>({
			label: "Visible",
			options: () => [
				{ value: true, label: "yes" },
				{ value: false, label: "hidden (not registered)" },
			],
			get: () => draft.visible,
			set: (value) => {
				draft.visible = value;
			},
		}),
		new ChoiceRow<string>({
			label: "Metadata",
			options: metadataOptions,
			get: () => (draft.source === undefined ? "auto" : draft.source.kind === "none" ? "none" : refKey(draft.source)),
			set: (value) => {
				draft.source = refByKey(value);
				if (draft.source === undefined) delete draft.source;
			},
			reset: () => {
				delete draft.source;
			},
		}),
		new TextRow({
			label: "Lookup as",
			placeholder: "same as ID",
			get: () => draft.lookup ?? "",
			set: (text) => {
				draft.lookup = text.trim() || undefined;
				return undefined;
			},
			reset: () => {
				delete draft.lookup;
			},
		}),
		new HeadingRow("Limits"),
		numberRow("Context", "contextWindow"),
		numberRow("Max output", "maxTokens"),
		new HeadingRow("Capabilities"),
		new ChoiceRow<InputKind[]>({
			label: "Input",
			options: () => INPUT_OPTIONS,
			get: () => eff().fields.input,
			set: (value) => {
				patch.input = value;
			},
			tag: tag("input"),
			reset: () => {
				delete patch.input;
			},
		}),
		new ChoiceRow<boolean>({
			label: "Reasoning",
			options: () => [
				{ value: true, label: "yes" },
				{ value: false, label: "no" },
			],
			get: () => eff().fields.reasoning,
			set: (value) => {
				patch.reasoning = value;
			},
			tag: tag("reasoning"),
			reset: () => {
				delete patch.reasoning;
			},
		}),
		levels,
		...levelRows,
		new HeadingRow("Cost  $ / 1M tokens"),
		...COST_KEYS.map(costRow),
		new HeadingRow(""),
		adv.section,
		...adv.rows,
	];

	return {
		title: isNew ? `Add model · ${entry.id}` : `Model · ${entry.id} / ${draft.id}`,
		rows,
		dirty: () => JSON.stringify(draft) !== start,
		status: (theme) => {
			const result = controller.cache.providers[entry.id]?.models[draft.id]?.test;
			if (controller.busy.has(`${entry.id}/${draft.id}`)) return theme.fg("accent", `● testing ${draft.id}…`);
			if (!result) return undefined;
			return result.ok ? theme.fg("success", `✓ test ok · ${result.ms ?? 0}ms`) : theme.fg("error", `✗ ${result.message ?? "failed"}`);
		},
		test: isNew ? undefined : () => void controller.test(entry.id, draft.id),
		save: () => save(draft),
	};
}

/** Single built-in model form: edits models.json modelOverrides against the un-overridden pi catalog base. */
export function builtinModelForm(
	controller: Controller,
	provider: BuiltinProviderView,
	model: BuiltinModelView,
	save: (override: ModelOverride) => Promise<string | undefined> | string | undefined,
): FormOptions {
	const draft: ModelOverride = structuredClone(model.override);
	const start = JSON.stringify(draft);
	const base = model.base;
	const eff = () => effectiveBuiltin(model.live, base, draft);
	const tag = (key: FieldKey) => (theme: Theme) => originTag(theme, eff().origin[key]);

	const numberRow = (label: string, key: "contextWindow" | "maxTokens"): TextRow =>
		new TextRow({
			label,
			get: () => String(eff().fields[key]),
			set: (text) => {
				const value = parseTokens(text);
				if (value === undefined) return "a number, e.g. 128k";
				draft[key] = value;
				return undefined;
			},
			note: () => {
				const current = eff().fields[key];
				if (draft[key] !== undefined && base && base[key] !== current) {
					return `(${formatTokens(current)} · pi ${formatTokens(base[key])})`;
				}
				return `(${formatTokens(current)})`;
			},
			tag: tag(key),
			reset: () => {
				delete draft[key];
			},
		});

	const costRow = (key: CostKey): TextRow =>
		new TextRow({
			label: COST_LABEL[key],
			get: () => String(eff().fields.cost[key]),
			display: () => formatCost(eff().fields.cost[key]),
			set: (text) => {
				const value = parseCost(text);
				if (value === undefined) return "$ per 1M tokens";
				draft.cost = { ...draft.cost, [key]: value };
				return undefined;
			},
			tag: tag(`cost.${key}`),
			reset: () => {
				if (!draft.cost) return;
				delete draft.cost[key];
				if (Object.keys(draft.cost).length === 0) delete draft.cost;
			},
		});

	const reasoningOn = () => eff().fields.reasoning;
	const levels = new SectionRow("Thinking levels", (theme) => levelSummary(theme, eff().fields.thinkingLevelMap), {
		visible: reasoningOn,
		tag: tag("thinkingLevelMap"),
	});
	const levelRows = THINKING_LEVELS.map(
		(level) =>
			new LevelRow(
				level,
				levels,
				() => eff().fields.thinkingLevelMap,
				(value) => {
					const next: ThinkingLevelMap = { ...draft.thinkingLevelMap };
					if (value === undefined) delete next[level];
					else next[level] = value;
					if (Object.keys(next).length === 0) delete draft.thinkingLevelMap;
					else draft.thinkingLevelMap = next;
				},
				() => {
					if (!draft.thinkingLevelMap) return;
					if (level in draft.thinkingLevelMap) {
						delete draft.thinkingLevelMap[level];
						if (Object.keys(draft.thinkingLevelMap).length === 0) delete draft.thinkingLevelMap;
					} else {
						delete draft.thinkingLevelMap;
					}
				},
				!(base?.thinkingLevelMap && level in base.thinkingLevelMap),
			),
	);
	const adv = advancedSection(draft, model.live.api);
	const tiersNote = formatCostTiers(eff().fields.cost.tiers);

	const rows: Row[] = [
		new TextRow({ label: "ID", get: () => model.id, readonly: () => true }),
		new TextRow({
			label: "Name",
			get: () => eff().fields.name,
			set: (text) => {
				if (!text.trim()) return "required";
				draft.name = text;
				return undefined;
			},
			tag: tag("name"),
			reset: () => {
				delete draft.name;
			},
		}),
		new HeadingRow("Limits"),
		numberRow("Context", "contextWindow"),
		numberRow("Max output", "maxTokens"),
		new NoteRow((theme) => theme.fg("dim", "Context window adjusts pi compaction & cost estimates; provider limits still apply.")),
		new HeadingRow("Capabilities"),
		new ChoiceRow<InputKind[]>({
			label: "Input",
			options: () => INPUT_OPTIONS,
			get: () => eff().fields.input,
			set: (value) => {
				draft.input = value;
			},
			tag: tag("input"),
			reset: () => {
				delete draft.input;
			},
		}),
		new ChoiceRow<boolean>({
			label: "Reasoning",
			options: () => [
				{ value: true, label: "yes" },
				{ value: false, label: "no" },
			],
			get: () => eff().fields.reasoning,
			set: (value) => {
				draft.reasoning = value;
			},
			tag: tag("reasoning"),
			reset: () => {
				delete draft.reasoning;
			},
		}),
		levels,
		...levelRows,
		new HeadingRow("Cost  $ / 1M tokens"),
		...COST_KEYS.map(costRow),
		...(tiersNote ? [new NoteRow((theme) => theme.fg("dim", `Tiers (read-only): ${tiersNote}`))] : []),
		new HeadingRow(""),
		adv.section,
		...adv.rows,
	];

	return {
		title: `Model · ${provider.id} / ${model.id} (built-in)`,
		rows,
		hint: "saves to models.json",
		dirty: () => JSON.stringify(draft) !== start,
		status: (theme) => {
			const result = controller.cache.providers[provider.id]?.models[model.id]?.test;
			if (controller.busy.has(`${provider.id}/${model.id}`)) return theme.fg("accent", `● testing ${model.id}…`);
			if (!result) return undefined;
			return result.ok ? theme.fg("success", `✓ test ok · ${result.ms ?? 0}ms`) : theme.fg("error", `✗ ${result.message ?? "failed"}`);
		},
		test: () => void controller.test(provider.id, model.id),
		save: () => save(draft),
	};
}

function levelSummary(theme: Theme, map: ThinkingLevelMap | undefined): string {
	if (!map || Object.keys(map).length === 0) return theme.fg("dim", "provider defaults");
	return THINKING_LEVELS.map((level) => {
		if (!(level in map)) return level;
		const value = map[level];
		if (value === null) return theme.fg("dim", `${level} ✗`);
		return value === level ? level : `${level}→${value}`;
	}).join(theme.fg("dim", " · "));
}

type LevelState = "default" | "unsupported" | "value";

/** One thinking level: default (no key) / unsupported (null) / a value sent upstream (docs/ui.md §6.3). */
class LevelRow implements Row {
	readonly depth = 1;
	readonly label: string;

	constructor(
		private readonly level: ThinkingLevel,
		readonly parent: SectionRow,
		private readonly get: () => ThinkingLevelMap | undefined,
		private readonly setValue: (value: string | null | undefined) => void,
		private readonly clear: () => void,
		private readonly allowDefault = true,
	) {
		this.label = level;
	}

	focusable(): boolean {
		return true;
	}

	private state(): { state: LevelState; value: string } {
		const map = this.get() ?? {};
		if (!(this.level in map)) return { state: "default", value: "" };
		const value = map[this.level];
		return value === null || value === undefined ? { state: "unsupported", value: "" } : { state: "value", value };
	}

	private write(state: LevelState, value: string): void {
		if (state === "default") this.setValue(undefined);
		else this.setValue(state === "unsupported" ? null : value);
	}

	hasChevron(focused: boolean): boolean {
		return focused;
	}

	render(theme: Theme, width: number, focused: boolean): string {
		const { state, value } = this.state();
		const label = state === "default" ? "provider default" : state === "unsupported" ? "unsupported" : "value";
		const choice = focused ? `${label} ${theme.fg("accent", "›")}` : label;
		const shown = state === "value" ? `  "${value}"${focused ? theme.inverse(" ") : ""}` : "";
		return truncateToWidth(choice + shown, width, "…");
	}

	handleKey(data: string, _keys: KeybindingsManager): boolean {
		const order: LevelState[] = this.allowDefault ? ["default", "unsupported", "value"] : ["unsupported", "value"];
		const { state, value } = this.state();
		const step = matchesKey(data, "left") ? -1 : matchesKey(data, "right") ? 1 : 0;
		if (step !== 0) {
			const at = order.indexOf(state);
			const next = order[(at < 0 ? 0 : at + step + order.length) % order.length] ?? order[0] ?? "default";
			this.write(next, next === "value" ? value || this.level : "");
			return true;
		}
		if (state !== "value") return false;
		if (matchesKey(data, "backspace")) {
			this.write("value", value.slice(0, -1));
			return true;
		}
		const char = printable(data);
		if (char !== undefined) {
			this.write("value", value + char);
			return true;
		}
		return false;
	}

	reset(): void {
		this.clear();
	}
}

/** Batch edit for custom models (docs/ui.md §6.4): fields start as shared value or ‹mixed›; only touched fields are written. */
export function batchForm(controller: Controller, entry: ProviderEntry, states: readonly ModelState[], save: (states: ModelState[]) => string | undefined): FormOptions {
	const drafts = states.map((state) => structuredClone(state));
	const touched = new Set<string>();
	const effs = () => drafts.map((draft) => effective(draft, controller.previewMeta(entry, draft)).fields);
	const common = <T>(read: (fields: ReturnType<typeof effs>[number]) => T): T | undefined => {
		const values = effs().map(read);
		const first = values[0];
		return values.every((value) => JSON.stringify(value) === JSON.stringify(first)) ? first : undefined;
	};
	const tag = (key: string) => (theme: Theme) => {
		if (touched.has(key)) return theme.fg("accent", "• changed");
		const mixed = key === "visible" ? drafts.some((draft) => draft.visible !== drafts[0]?.visible) : common(fieldReader(key)) === undefined;
		return mixed ? theme.fg("dim", "mixed") : "";
	};

	const MIXED = "mixed";
	const rows: Row[] = [
		new HeadingRow(truncateToWidth(drafts.map((draft) => draft.id).join(" · "), 200, "…")),
		new ChoiceRow<boolean | typeof MIXED>({
			label: "Visible",
			options: () => [
				...(drafts.every((draft) => draft.visible === drafts[0]?.visible) ? [] : [{ value: MIXED as typeof MIXED, label: "‹mixed›" }]),
				{ value: true, label: "yes" },
				{ value: false, label: "hidden" },
			],
			get: () => (drafts.every((draft) => draft.visible === drafts[0]?.visible) ? (drafts[0]?.visible ?? true) : MIXED),
			set: (value) => {
				if (value === MIXED) return;
				for (const draft of drafts) draft.visible = value;
				touched.add("visible");
			},
			tag: tag("visible"),
		}),
		...sharedBatchRows(
			() => drafts.map((draft) => draft.patch),
			common,
			touched,
			tag,
		),
	];

	return {
		title: `Edit ${drafts.length} models · ${entry.id}`,
		rows,
		hint: "only changed fields are written",
		dirty: () => touched.size > 0,
		save: () => save(drafts),
	};
}

/** Batch edit for built-in models: writes only changed/reset fields to models.json in one atomic update. */
export function builtinBatchForm(
	provider: BuiltinProviderView,
	models: readonly BuiltinModelView[],
	save: (overrides: Map<string, ModelOverride>) => Promise<string | undefined> | string | undefined,
): FormOptions {
	const drafts = models.map((model) => ({ model, override: structuredClone(model.override) }));
	const touched = new Set<string>();
	const effs = () => drafts.map(({ model, override }) => effectiveBuiltin(model.live, model.base, override).fields);
	const common = <T>(read: (fields: ReturnType<typeof effs>[number]) => T): T | undefined => {
		const values = effs().map(read);
		const first = values[0];
		return values.every((value) => JSON.stringify(value) === JSON.stringify(first)) ? first : undefined;
	};
	const tag = (key: string) => (theme: Theme) => {
		if (touched.has(key)) return theme.fg("accent", "• changed");
		return common(fieldReader(key)) === undefined ? theme.fg("dim", "mixed") : "";
	};

	const rows: Row[] = [
		new HeadingRow(truncateToWidth(drafts.map((item) => item.model.id).join(" · "), 200, "…")),
		...sharedBatchRows(
			() => drafts.map((item) => item.override),
			common,
			touched,
			tag,
		),
	];

	return {
		title: `Edit ${drafts.length} models · ${provider.id} (built-in)`,
		rows,
		hint: "only changed fields written to models.json",
		dirty: () => touched.size > 0,
		save: () => save(new Map(drafts.map((item) => [item.model.id, item.override]))),
	};
}

function sharedBatchRows(
	patches: () => ModelPatch[],
	common: <T>(read: (fields: ReturnType<typeof effective>["fields"]) => T) => T | undefined,
	touched: Set<string>,
	tag: (key: string) => (theme: Theme) => string,
): Row[] {
	const MIXED = "mixed";
	const numberRow = (label: string, key: "contextWindow" | "maxTokens"): TextRow =>
		new TextRow({
			label,
			get: () => {
				const value = common((fields) => fields[key]);
				return value === undefined ? "" : String(value);
			},
			placeholder: "‹mixed›",
			set: (text) => {
				const value = parseTokens(text);
				if (value === undefined) return "a number, e.g. 128k";
				for (const patch of patches()) patch[key] = value;
				touched.add(key);
				return undefined;
			},
			note: () => {
				const value = common((fields) => fields[key]);
				return value === undefined ? undefined : `(${formatTokens(value)})`;
			},
			tag: tag(key),
			reset: () => {
				let cleared = false;
				for (const patch of patches()) {
					if (key in patch) {
						delete patch[key];
						cleared = true;
					}
				}
				if (cleared) touched.add(key);
				else touched.delete(key);
			},
		});

	const costRow = (key: CostKey): TextRow =>
		new TextRow({
			label: COST_LABEL[key],
			get: () => {
				const value = common((fields) => fields.cost[key]);
				return value === undefined ? "" : String(value);
			},
			placeholder: "‹mixed›",
			set: (text) => {
				const value = parseCost(text);
				if (value === undefined) return "$ per 1M tokens";
				for (const patch of patches()) patch.cost = { ...patch.cost, [key]: value };
				touched.add(`cost.${key}`);
				return undefined;
			},
			tag: tag(`cost.${key}`),
			reset: () => {
				let cleared = false;
				for (const patch of patches()) {
					if (!patch.cost || !(key in patch.cost)) continue;
					delete patch.cost[key];
					if (Object.keys(patch.cost).length === 0) delete patch.cost;
					cleared = true;
				}
				if (cleared) touched.add(`cost.${key}`);
				else touched.delete(`cost.${key}`);
			},
		});

	return [
		new HeadingRow("Limits"),
		numberRow("Context", "contextWindow"),
		numberRow("Max output", "maxTokens"),
		new HeadingRow("Capabilities"),
		new ChoiceRow<InputKind[] | typeof MIXED>({
			label: "Input",
			options: () => [...(common((fields) => fields.input) === undefined ? [{ value: MIXED as typeof MIXED, label: "‹mixed›" }] : []), ...INPUT_OPTIONS],
			get: () => common((fields) => fields.input) ?? MIXED,
			set: (value) => {
				if (value === MIXED) return;
				for (const patch of patches()) patch.input = value;
				touched.add("input");
			},
			tag: tag("input"),
			reset: () => {
				let cleared = false;
				for (const patch of patches()) {
					if ("input" in patch) {
						delete patch.input;
						cleared = true;
					}
				}
				if (cleared) touched.add("input");
				else touched.delete("input");
			},
		}),
		new ChoiceRow<boolean | typeof MIXED>({
			label: "Reasoning",
			options: () => [
				...(common((fields) => fields.reasoning) === undefined ? [{ value: MIXED as typeof MIXED, label: "‹mixed›" }] : []),
				{ value: true, label: "yes" },
				{ value: false, label: "no" },
			],
			get: () => common((fields) => fields.reasoning) ?? MIXED,
			set: (value) => {
				if (value === MIXED) return;
				for (const patch of patches()) patch.reasoning = value;
				touched.add("reasoning");
			},
			tag: tag("reasoning"),
			reset: () => {
				let cleared = false;
				for (const patch of patches()) {
					if ("reasoning" in patch) {
						delete patch.reasoning;
						cleared = true;
					}
				}
				if (cleared) touched.add("reasoning");
				else touched.delete("reasoning");
			},
		}),
		new HeadingRow("Cost  $ / 1M tokens"),
		...COST_KEYS.map(costRow),
	];
}

function fieldReader(key: string): (fields: ReturnType<typeof effective>["fields"]) => unknown {
	if (key.startsWith("cost.")) return (fields) => fields.cost[key.slice(5) as CostKey];
	return (fields) => fields[key as "contextWindow"];
}
