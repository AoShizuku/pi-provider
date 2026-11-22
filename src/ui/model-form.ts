// Model forms (docs/ui.md §6): one model with a source tag per field, or a batch of models where only the
// fields you change are written.

import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth } from "@earendil-works/pi-tui";

import type { Controller } from "../controller.js";
import { pickAuto, refKey } from "../metadata.js";
import { effective, type FieldKey, formatCost, formatTokens, parseTokens } from "../resolve.js";
import { COST_KEYS, type Cost, type InputKind, type ModelState, type ProviderEntry, type SourcePin, THINKING_LEVELS, type ThinkingLevel, type ThinkingLevelMap } from "../types.js";
import { originTag, printable } from "./common.js";
import { ChoiceRow, type FormOptions, HeadingRow, type Row, SectionRow, TextRow } from "./form.js";
import { jsonRow } from "./provider-form.js";

const COST_LABEL: Record<keyof Cost, string> = { input: "Input", output: "Output", cacheRead: "Cache read", cacheWrite: "Cache write" };
const INPUT_OPTIONS: { value: InputKind[]; label: string }[] = [
	{ value: ["text"], label: "text" },
	{ value: ["text", "image"], label: "text + image" },
];

function parseCost(text: string): number | undefined {
	const value = Number(text.trim());
	return text.trim() !== "" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** The single-model form. `isNew`: a manually added model, the id is editable and matched as you type. */
export function modelForm(controller: Controller, entry: ProviderEntry, state: ModelState, isNew: boolean, save: (state: ModelState) => string | undefined): FormOptions {
	const draft: ModelState = structuredClone(state);
	const start = JSON.stringify(draft);
	const taken = new Set(entry.models.map((model) => model.id));
	const meta = () => controller.previewMeta(entry, draft);
	const eff = () => effective(draft, meta());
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

	const costRow = (key: keyof Cost): TextRow =>
		new TextRow({
			label: `  ${COST_LABEL[key]}`,
			// Edit the exact value; show it rounded.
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

	// Rendering asks for the options every frame; the fuzzy scan only reruns when the lookup or pin changes.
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
			new LevelRow(level, levels, () => eff().fields.thinkingLevelMap, (map) => {
				patch.thinkingLevelMap = map;
			}, () => {
				delete patch.thinkingLevelMap;
			}),
	);
	const advanced = new SectionRow("Advanced", (theme) => {
		const set = (["headers", "compat", "samplingParams"] as const).filter((key) => patch[key] && Object.keys(patch[key] ?? {}).length > 0);
		return theme.fg("dim", set.length > 0 ? set.join(" · ") : "headers · compat · sampling");
	});

	const rows: Row[] = [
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
		advanced,
		jsonRow("Headers", () => patch.headers, (value) => {
			if (value) patch.headers = value as Record<string, string>;
			else delete patch.headers;
		}, (value) => (Object.values(value).every((item) => typeof item === "string") ? undefined : "values must be strings"), { depth: 1, parent: advanced }),
		jsonRow("Compat", () => patch.compat, (value) => {
			if (value) patch.compat = value;
			else delete patch.compat;
		}, undefined, { depth: 1, parent: advanced }),
		jsonRow("Sampling", () => patch.samplingParams, (value) => {
			if (value) patch.samplingParams = value;
			else delete patch.samplingParams;
		}, undefined, { depth: 1, parent: advanced, visible: () => entry.api.startsWith("openai") }),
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
		private readonly set: (map: ThinkingLevelMap) => void,
		private readonly clear: () => void,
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
		const map: ThinkingLevelMap = { ...this.get() };
		if (state === "default") delete map[this.level];
		else map[this.level] = state === "unsupported" ? null : value;
		this.set(map);
	}

	render(theme: Theme, width: number, focused: boolean): string {
		const { state, value } = this.state();
		const label = state === "default" ? "provider default" : state === "unsupported" ? "unsupported" : "value";
		const choice = focused ? `${theme.fg("accent", "‹")} ${label} ${theme.fg("accent", "›")}` : `  ${label}`;
		const shown = state === "value" ? `  "${value}"${focused ? theme.inverse(" ") : ""}` : "";
		return truncateToWidth(choice + shown, width, "…");
	}

	handleKey(data: string, _keys: KeybindingsManager): boolean {
		const order: LevelState[] = ["default", "unsupported", "value"];
		const { state, value } = this.state();
		const step = matchesKey(data, "left") ? -1 : matchesKey(data, "right") ? 1 : 0;
		if (step !== 0) {
			const next = order[(order.indexOf(state) + step + order.length) % order.length] ?? "default";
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

/** Batch edit (docs/ui.md §6.4): fields start as the shared value or ‹mixed›; only touched fields are written. */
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
				for (const draft of drafts) draft.patch[key] = value;
				touched.add(key);
				return undefined;
			},
			note: () => {
				const value = common((fields) => fields[key]);
				return value === undefined ? undefined : `(${formatTokens(value)})`;
			},
			tag: tag(key),
			reset: () => {
				for (const draft of drafts) delete draft.patch[key];
				touched.delete(key);
			},
		});

	const costRow = (key: keyof Cost): TextRow =>
		new TextRow({
			label: `  ${COST_LABEL[key]}`,
			get: () => {
				const value = common((fields) => fields.cost[key]);
				return value === undefined ? "" : String(value);
			},
			placeholder: "‹mixed›",
			set: (text) => {
				const value = parseCost(text);
				if (value === undefined) return "$ per 1M tokens";
				for (const draft of drafts) draft.patch.cost = { ...draft.patch.cost, [key]: value };
				touched.add(`cost.${key}`);
				return undefined;
			},
			tag: tag(`cost.${key}`),
			reset: () => {
				for (const draft of drafts) {
					if (!draft.patch.cost) continue;
					delete draft.patch.cost[key];
					if (Object.keys(draft.patch.cost).length === 0) delete draft.patch.cost;
				}
				touched.delete(`cost.${key}`);
			},
		});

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
				for (const draft of drafts) draft.patch.input = value;
				touched.add("input");
			},
			tag: tag("input"),
			reset: () => {
				for (const draft of drafts) delete draft.patch.input;
				touched.delete("input");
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
				for (const draft of drafts) draft.patch.reasoning = value;
				touched.add("reasoning");
			},
			tag: tag("reasoning"),
			reset: () => {
				for (const draft of drafts) delete draft.patch.reasoning;
				touched.delete("reasoning");
			},
		}),
		new HeadingRow("Cost  $ / 1M tokens"),
		...COST_KEYS.map(costRow),
	];

	return {
		title: `Edit ${drafts.length} models · ${entry.id}`,
		rows,
		hint: "only changed fields are written",
		dirty: () => touched.size > 0,
		save: () => save(drafts),
	};
}

function fieldReader(key: string): (fields: ReturnType<typeof effective>["fields"]) => unknown {
	if (key.startsWith("cost.")) return (fields) => fields.cost[key.slice(5) as keyof Cost];
	return (fields) => fields[key as "contextWindow"];
}
