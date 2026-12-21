// The bottom panel (docs/ui.md §2): Providers and Models tabs in the editor slot, managing custom providers
// (config.json) and built-in providers (models.json modelOverrides) side by side. Forms and lists open as overlays.

import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, matchesKey, type TuiMouseEvent, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

import { describeAuth } from "../auth.js";
import type { BuiltinModelView, BuiltinProviderView, Controller, CustomProviderView, ManagedProvider } from "../controller.js";
import { effective, effectiveBuiltin, formatCost, formatTokens, isEdited, isUnsourced } from "../resolve.js";
import type { ModelState } from "../types.js";
import { col, Confirm, cursorBar, fit, follow, inputLabel, onSurface, pasted, printable, titledRule } from "./common.js";

export type Tab = "providers" | "models";

export interface PanelActions {
	addProvider(): void;
	editProvider(id: string): void;
	refresh(id: string): void;
	addModel(id: string): void;
	editModels(id: string, modelIds: string[]): void;
}

export interface PanelHost {
	requestRender(): void;
	readonly terminal: { readonly rows: number };
}

type Filter = "all" | "unsourced" | "edited" | "hidden" | "marked";
const FILTERS: readonly Filter[] = ["all", "unsourced", "edited", "hidden", "marked"];
const FILTER_LABEL: Record<Filter, string> = { all: "all", unsourced: "⚠ no metadata", edited: "edited", hidden: "hidden", marked: "marked" };

type ModelLine =
	| { kind: "custom"; provider: CustomProviderView; model?: ModelState }
	| { kind: "builtin"; provider: BuiltinProviderView; model: BuiltinModelView };

const NOTICE_MS = 5000;

export class Panel implements Component {
	tab: Tab;
	private pSel = 0;
	private pTop = 0;
	private mSel = 0;
	private mTop = 0;
	private showAllBuiltin = false;
	private readonly marks = new Set<string>();
	private markProvider: string | undefined;
	private query = "";
	private searching = false;
	private filter: Filter = "all";
	private readonly confirm = new Confirm();
	private readonly unsubscribe: () => void;
	private readonly ticker: ReturnType<typeof setInterval>;
	private closed = false;

	constructor(
		private readonly host: PanelHost,
		private readonly theme: Theme,
		private readonly keys: KeybindingsManager,
		private readonly controller: Controller,
		private readonly actions: PanelActions,
		private readonly done: () => void,
		tab: Tab,
	) {
		this.tab = tab;
		this.unsubscribe = controller.onChange(() => host.requestRender());
		// Notices expire and tests finish while nothing else redraws.
		this.ticker = setInterval(() => host.requestRender(), 1000);
	}

	/** Select a provider; on the Models tab, scroll its chapter to the top. */
	focusProvider(id: string, tab: Tab): void {
		const index = this.providers().findIndex((entry) => entry.id === id);
		if (index >= 0) this.pSel = index;
		this.tab = tab;
		if (tab === "models") {
			this.query = "";
			this.searching = false;
			this.filter = "all";
			const lines = this.modelLines();
			const at = lines.findIndex((line) => line.provider.id === id);
			if (at >= 0) {
				this.mSel = at;
				this.mTop = this.lineIndexOf(lines, at);
			}
		}
		this.host.requestRender();
	}

	private providers(): ManagedProvider[] {
		return this.controller.allProviders(this.showAllBuiltin);
	}

	private modelLines(): ModelLine[] {
		const query = this.query.trim().toLowerCase();
		const lines: ModelLine[] = [];
		for (const provider of this.providers()) {
			if (provider.kind === "custom") {
				const models = provider.models.filter((model) => this.passesCustom(provider, model, query));
				for (const model of models) lines.push({ kind: "custom", provider, model });
				if (models.length === 0 && provider.models.length === 0 && this.filter === "all" && !query) {
					lines.push({ kind: "custom", provider });
				}
			} else {
				const models = provider.models.filter((model) => this.passesBuiltin(provider, model, query));
				for (const model of models) lines.push({ kind: "builtin", provider, model });
			}
		}
		return lines;
	}

	private passesCustom(provider: CustomProviderView, model: ModelState, query: string): boolean {
		if (
			query &&
			!model.id.toLowerCase().includes(query) &&
			!provider.id.toLowerCase().includes(query) &&
			!(model.patch.label?.toLowerCase().includes(query) ?? false)
		) {
			return false;
		}
		switch (this.filter) {
			case "all":
				return true;
			case "unsourced":
				return isUnsourced(model, this.controller.meta(provider.id, model.id));
			case "edited":
				return isEdited(model.patch);
			case "hidden":
				return !model.visible;
			case "marked":
				return this.markProvider === provider.id && this.marks.has(model.id);
		}
	}

	private passesBuiltin(provider: BuiltinProviderView, model: BuiltinModelView, query: string): boolean {
		if (query && !model.id.toLowerCase().includes(query) && !provider.id.toLowerCase().includes(query)) return false;
		switch (this.filter) {
			case "all":
				return true;
			case "unsourced":
			case "hidden":
				return false;
			case "edited":
				return model.hasOverride;
			case "marked":
				return this.markProvider === provider.id && this.marks.has(model.id);
		}
	}

	/** Display line (with chapter headers) of model line `index`. */
	private lineIndexOf(lines: readonly ModelLine[], index: number): number {
		let display = 0;
		let chapter: string | undefined;
		for (let i = 0; i <= index && i < lines.length; i++) {
			const line = lines[i];
			if (line && line.provider.id !== chapter) {
				chapter = line.provider.id;
				display++;
			}
			if (i < index) display++;
		}
		return Math.max(0, display - 1);
	}

	private panelBody(): number {
		return Math.min(20, Math.max(8, Math.floor(this.host.terminal.rows * 0.5))) - 4;
	}

	render(width: number): string[] {
		const { theme } = this;
		const lines = [this.header(width)];
		if (this.controller.loadError) {
			lines.push(theme.fg("error", truncateToWidth(`  config.json unusable, custom providers not registered: ${this.controller.loadError}`, width, "…")));
		}
		if (this.controller.modelsJson.error) {
			lines.push(theme.fg("error", truncateToWidth(`  models.json unusable, built-in edits disabled: ${this.controller.modelsJson.error}`, width, "…")));
		}
		lines.push("");
		lines.push(...(this.tab === "providers" ? this.renderProviders(width) : this.renderModels(width)));
		lines.push("", this.hint(width));
		return lines.map((line) => truncateToWidth(line, width, "…"));
	}

	private header(width: number): string {
		const { theme } = this;
		const tab = (name: Tab, label: string) => (this.tab === name ? theme.bold(theme.fg("accent", label)) : theme.fg("dim", label));
		const left = `${tab("providers", "Providers")}  ${tab("models", "Models")}`;
		const notice = this.controller.notice;
		let right: string[];
		if (notice && Date.now() - notice.at < NOTICE_MS) right = [theme.fg(notice.level === "error" ? "error" : "success", notice.text)];
		else {
			const providers = this.providers();
			const totalModels = providers.reduce((sum, entry) => sum + entry.models.length, 0);
			const shownModels =
				this.tab === "models" && this.query
					? this.modelLines().filter((line) => line.kind === "builtin" || line.model !== undefined).length
					: totalModels;
			const models = this.tab === "models" && this.query ? `${shownModels}/${totalModels} models` : `${totalModels} models`;
			const full =
				this.tab === "models"
					? `${FILTER_LABEL[this.filter]} · ${models}${this.marks.size ? ` · ${this.marks.size} marked` : ""}`
					: `${providers.length} providers · ${models}${this.showAllBuiltin ? " · all built-in" : ""}`;
			right = [full, models].map((text) => theme.fg("dim", text));
		}
		return titledRule(width, (rule) => theme.fg("borderMuted", rule), left, right);
	}

	private statusGlyph(entry: ManagedProvider): string {
		const { theme } = this;
		if (this.controller.busy.has(entry.id)) return theme.fg("accent", "●");
		if (entry.kind === "custom") {
			if (this.controller.registerErrors.has(entry.id)) return theme.fg("error", "!");
			if (!entry.enabled) return theme.fg("dim", "○");
			const test = this.controller.cache.providers[entry.id]?.test;
			if (!test) return theme.fg("dim", "·");
			return test.ok ? theme.fg("success", "✓") : theme.fg("error", "✗");
		}
		const test = this.controller.cache.providers[entry.id]?.test;
		if (test) return test.ok ? theme.fg("success", "✓") : theme.fg("error", "✗");
		return entry.auth.configured ? theme.fg("dim", "·") : theme.fg("dim", "—");
	}

	private renderProviders(width: number): string[] {
		const { theme } = this;
		const providers = this.providers();
		if (providers.length === 0) {
			const hidden = this.controller.hiddenBuiltinCount();
			return [
				theme.fg(
					"dim",
					hidden > 0
						? `  No custom or logged-in providers. Press a to add, or b to show ${hidden} built-in.`
						: "  No providers yet. Press a to add one.",
				),
			];
		}
		this.pSel = Math.min(this.pSel, providers.length - 1);
		const leftWidth = Math.min(30, Math.max(20, Math.floor(width * 0.3)));
		const withBox = width >= 80;
		const selected = providers[this.pSel];
		const armed = selected ? this.confirm.isArmed(`p:${selected.id}`) : false;

		const left: string[] = [];
		let selectedDisplay = 0;
		let shownBuiltinDivider = false;
		const hasCustom = providers.some((entry) => entry.kind === "custom");
		providers.forEach((entry, index) => {
			if (entry.kind === "builtin" && !shownBuiltinDivider) {
				shownBuiltinDivider = true;
				if (hasCustom || this.showAllBuiltin) {
					const label = this.showAllBuiltin ? "─ built-in (all) ─" : "─ built-in ─";
					left.push(fit(theme.fg("dim", `  ${label}`), leftWidth));
				}
			}
			const isSelected = index === this.pSel;
			if (isSelected) selectedDisplay = left.length;
			const nameWidth = Math.max(6, leftWidth - 2 - 8);
			if (entry.kind === "custom") {
				const visible = entry.models.filter((model) => model.visible).length;
				const counts = `${visible}/${entry.models.length}`;
				const name = entry.enabled ? col(entry.id, nameWidth) : theme.fg("dim", col(entry.id, nameWidth));
				const line = `${cursorBar(theme, isSelected, isSelected && armed)}${name}${theme.fg(isSelected ? "muted" : "dim", col(counts, 5, "right"))} ${this.statusGlyph(entry)}`;
				left.push(isSelected ? onSurface(theme, line, leftWidth, armed) : fit(line, leftWidth));
			} else {
				const counts = entry.overrideCount > 0 ? `${entry.overrideCount} adj` : String(entry.models.length);
				const name = entry.auth.configured || entry.overrideCount > 0 ? col(entry.id, nameWidth) : theme.fg("dim", col(entry.id, nameWidth));
				const countColor = entry.overrideCount > 0 ? "accent" : isSelected ? "muted" : "dim";
				const line = `${cursorBar(theme, isSelected, isSelected && armed)}${name}${theme.fg(countColor, col(counts, 5, "right"))} ${this.statusGlyph(entry)}`;
				left.push(isSelected ? onSurface(theme, line, leftWidth, armed) : fit(line, leftWidth));
			}
		});

		if (!withBox) {
			const max = Math.max(1, this.panelBody() - (selected ? 1 : 0));
			this.pTop = follow(this.pTop, selectedDisplay, max, left.length);
			const visible = left.slice(this.pTop, this.pTop + max);
			if (selected) {
				const summary =
					selected.kind === "custom"
						? `${selected.api} · ${selected.models.length} models · ${selected.baseUrl}`
						: `built-in · ${selected.models.length} models · ${selected.authLabel}`;
				visible.push(theme.fg("dim", `    ${summary}`));
			}
			return visible;
		}

		const boxWidth = width - leftWidth - 2;
		const right = selected
			? selected.kind === "custom"
				? this.previewCustomBox(selected, boxWidth, this.panelBody())
				: this.previewBuiltinBox(selected, boxWidth, this.panelBody())
			: [];
		const height = Math.min(this.panelBody(), Math.max(left.length, right.length));
		this.pTop = follow(this.pTop, selectedDisplay, height, left.length);
		const out: string[] = [];
		for (let i = 0; i < height; i++) out.push(`${left[this.pTop + i] ?? " ".repeat(leftWidth)}  ${right[i] ?? ""}`);
		return out;
	}

	private testStatusText(providerId: string): string {
		const { theme } = this;
		if (this.controller.busy.has(providerId)) return theme.fg("accent", "● working…");
		const test = this.controller.cache.providers[providerId]?.test;
		if (!test) return theme.fg("dim", "not tested");
		return test.ok
			? theme.fg("success", `tested ${ago(test.at)} ✓ ${test.ms ?? 0}ms`)
			: theme.fg("error", `✗ ${test.message ?? "failed"}`);
	}

	private previewCustomBox(entry: CustomProviderView, width: number, maxHeight: number): string[] {
		const { theme } = this;
		const border = (text: string) => theme.fg("dim", text);
		const inner = Math.max(10, width - 4);
		const title = theme.bold(` ${entry.name !== entry.id ? `${entry.name} (${entry.id})` : entry.id} `);
		const api = theme.fg("dim", ` ${entry.api} `);
		const fill = Math.max(1, width - 4 - visibleWidth(title) - visibleWidth(api));
		const top = truncateToWidth(`${border("╭─")}${title}${border("─".repeat(fill))}${api}${border("─╮")}`, width, "");
		const body: string[] = [theme.fg("dim", entry.baseUrl)];
		body.push(`${theme.fg("dim", `key ${describeAuth(entry.auth)} · `)}${this.testStatusText(entry.id)}`);
		const error = this.controller.registerErrors.get(entry.id);
		if (error) body.push(theme.fg("error", `not registered: ${error}`));
		else if (!entry.enabled) body.push(theme.fg("dim", "disabled: not registered"));
		body.push("");
		const room = Math.max(1, maxHeight - 2 - body.length);
		const idWidth = Math.max(12, inner - 2 - 6 - 6 - 3 - 9);
		const models = entry.models;
		if (models.length === 0) body.push(theme.fg("dim", "no models · r to fetch, or add in Models"));
		const shown = models.length > room ? models.slice(0, room - 1) : models;
		for (const model of shown) {
			const meta = this.controller.meta(entry.id, model.id);
			const { fields } = effective(model, meta);
			const warn = isUnsourced(model, meta) ? theme.fg("warning", "⚠ ") : "  ";
			const text = `${col(model.id, idWidth)}${col(formatTokens(fields.contextWindow), 6, "right")}${col(formatTokens(fields.maxTokens), 6, "right")}${fields.reasoning ? theme.fg("accent", "  ✻") : "   "} ${inputLabel(fields.input)}`;
			body.push(warn + (model.visible ? text : theme.fg("dim", text)));
		}
		if (shown.length < models.length) body.push(theme.fg("dim", `… ${models.length - shown.length} more · enter to open`));
		const row = (text: string) => `${border("│")} ${fit(text, inner)} ${border("│")}`;
		return [top, ...body.map(row), border(`╰${"─".repeat(Math.max(0, width - 2))}╯`)];
	}

	private previewBuiltinBox(view: BuiltinProviderView, width: number, maxHeight: number): string[] {
		const { theme } = this;
		const border = (text: string) => theme.fg("dim", text);
		const inner = Math.max(10, width - 4);
		const title = theme.bold(` ${view.name !== view.id ? `${view.name} (${view.id})` : view.id} `);
		const rightLabel = theme.fg("dim", ` built-in${view.apis.length === 1 ? ` · ${view.apis[0]}` : ""} `);
		const fill = Math.max(1, width - 4 - visibleWidth(title) - visibleWidth(rightLabel));
		const top = truncateToWidth(`${border("╭─")}${title}${border("─".repeat(fill))}${rightLabel}${border("─╮")}`, width, "");
		const body: string[] = [theme.fg("dim", view.baseUrl ?? "—")];
		body.push(`${theme.fg("dim", `auth ${view.authLabel} · `)}${this.testStatusText(view.id)}`);
		if (view.overrideCount > 0) {
			body.push(theme.fg("accent", `${view.overrideCount} override${view.overrideCount === 1 ? "" : "s"} in models.json`));
		}
		body.push("");
		const room = Math.max(1, maxHeight - 2 - body.length);
		const idWidth = Math.max(12, inner - 2 - 6 - 6 - 3 - 9);
		const models = view.models;
		const shown = models.length > room ? models.slice(0, room - 1) : models;
		for (const model of shown) {
			const { fields } = effectiveBuiltin(model.live, model.base, model.override);
			const mark = model.hasOverride ? theme.fg("accent", "• ") : "  ";
			const text = `${col(model.id, idWidth)}${col(formatTokens(fields.contextWindow), 6, "right")}${col(formatTokens(fields.maxTokens), 6, "right")}${fields.reasoning ? theme.fg("accent", "  ✻") : "   "} ${inputLabel(fields.input)}`;
			body.push(mark + text);
		}
		if (shown.length < models.length) body.push(theme.fg("dim", `… ${models.length - shown.length} more · enter to open`));
		const row = (text: string) => `${border("│")} ${fit(text, inner)} ${border("│")}`;
		return [top, ...body.map(row), border(`╰${"─".repeat(Math.max(0, width - 2))}╯`)];
	}

	private renderModels(width: number): string[] {
		const { theme } = this;
		const lines = this.modelLines();
		if (lines.length === 0) {
			return [
				theme.fg(
					"dim",
					this.providers().length === 0
						? "  No providers yet. Tab to Providers and press a (or b for built-in)."
						: "  Nothing matches. / to change the search, f to change the filter.",
				),
			];
		}
		this.mSel = Math.min(this.mSel, lines.length - 1);
		const showCost = width >= 100;
		const showSource = width >= 80;
		const fixed = 4 + 6 + 6 + 4 + 9 + (showCost ? 14 : 0) + (showSource ? 16 : 0);
		const idWidth = Math.min(44, Math.max(16, width - fixed));
		const selected = lines[this.mSel];
		const armedKey = this.deleteKey(selected);
		const armed = armedKey !== undefined && this.confirm.isArmed(armedKey);
		const display: string[] = [];
		let selectedDisplay = 0;
		let chapter: string | undefined;
		lines.forEach((line, index) => {
			const entry = line.provider;
			if (entry.id !== chapter) {
				chapter = entry.id;
				if (entry.kind === "custom") {
					const visible = entry.models.filter((model) => model.visible).length;
					const counts = `${visible}/${entry.models.length}${entry.enabled ? "" : " · disabled"}`;
					const right = [`${entry.api} · ${counts}`, counts].map((text) => theme.fg("dim", text));
					display.push(titledRule(width, (rule) => theme.fg("borderMuted", rule), theme.fg("muted", entry.id), right));
				} else {
					const edited = entry.overrideCount > 0 ? ` · ${entry.overrideCount} edited` : "";
					const full = `built-in · ${entry.models.length} models${edited}`;
					const short = `built-in · ${entry.models.length}`;
					const right = [full, short].map((text) => theme.fg("dim", text));
					display.push(titledRule(width, (rule) => theme.fg("borderMuted", rule), theme.fg("muted", entry.id), right));
				}
			}
			const isSelected = index === this.mSel;
			if (isSelected) selectedDisplay = display.length;
			const rowArmed = isSelected && armed;
			if (line.kind === "custom") {
				if (!line.model) {
					const text = `${cursorBar(theme, isSelected)}  ${theme.fg("dim", "no models · enter or a to add")}`;
					display.push(isSelected ? onSurface(theme, text, width) : text);
					return;
				}
				display.push(this.customModelRow(line.provider, line.model, isSelected, rowArmed, width, idWidth, showCost, showSource));
			} else {
				display.push(this.builtinModelRow(line.provider, line.model, isSelected, rowArmed, width, idWidth, showCost, showSource));
			}
		});
		const height = Math.min(this.panelBody(), display.length);
		this.mTop = follow(this.mTop, selectedDisplay, height, display.length);
		const body = display.slice(this.mTop, this.mTop + height);
		const below = display.length - this.mTop - height;
		if (below > 0 && body.length > 0) body[body.length - 1] = theme.fg("dim", `  ↓ ${below} more`);
		if (this.mTop > 0 && body.length > 1) body[0] = theme.fg("dim", `  ↑ ${this.mTop} more`);
		return body;
	}

	private customModelRow(
		entry: CustomProviderView,
		model: ModelState,
		selected: boolean,
		armed: boolean,
		width: number,
		idWidth: number,
		showCost: boolean,
		showSource: boolean,
	): string {
		const { theme } = this;
		const meta = this.controller.meta(entry.id, model.id);
		const shadow = this.controller.shadowingOverride(entry.id, model.id);
		const { fields } = effective(model, meta, shadow);
		const marked = this.markProvider === entry.id && this.marks.has(model.id);
		const busy = this.controller.busy.has(`${entry.id}/${model.id}`);
		const glyph = marked ? theme.fg("accent", "◆ ") : busy ? theme.fg("accent", "● ") : isUnsourced(model, meta) ? theme.fg("warning", "⚠ ") : "  ";
		const dim = selected ? "muted" : "dim";
		const idText = model.visible ? col(model.id, idWidth) : theme.fg(dim, col(`${model.id} hidden`, idWidth));
		let text = `${glyph}${idText}${col(formatTokens(fields.contextWindow), 6, "right")}${col(formatTokens(fields.maxTokens), 6, "right")}${fields.reasoning ? theme.fg("accent", "  ✻ ") : "    "}${col(inputLabel(fields.input), 9)}`;
		if (showCost) {
			const cost = fields.cost.input === 0 && fields.cost.output === 0 ? "—" : `${formatCost(fields.cost.input)} / ${formatCost(fields.cost.output)}`;
			text += theme.fg(dim, col(cost, 14, "right"));
		}
		if (showSource) {
			const cached = this.controller.cache.providers[entry.id]?.models[model.id];
			const source = cached?.ambiguous && !meta ? theme.fg("warning", "candidates") : meta ? theme.fg(dim, meta.ref.kind) : theme.fg("warning", "default");
			const edited = isEdited(model.patch) ? theme.fg("accent", " • edited") : "";
			const shadowed = shadow ? theme.fg("warning", " • models.json") : "";
			const test = cached?.test && !cached.test.ok ? theme.fg("error", ` ✗ ${cached.test.message ?? ""}`) : "";
			text += `  ${source}${edited}${shadowed}${test}`;
		}
		const line = `${cursorBar(theme, selected, armed)}${text}`;
		return selected ? onSurface(theme, line, width, armed) : line;
	}

	private builtinModelRow(
		provider: BuiltinProviderView,
		model: BuiltinModelView,
		selected: boolean,
		armed: boolean,
		width: number,
		idWidth: number,
		showCost: boolean,
		showSource: boolean,
	): string {
		const { theme } = this;
		const { fields } = effectiveBuiltin(model.live, model.base, model.override);
		const marked = this.markProvider === provider.id && this.marks.has(model.id);
		const busy = this.controller.busy.has(`${provider.id}/${model.id}`);
		const glyph = marked ? theme.fg("accent", "◆ ") : busy ? theme.fg("accent", "● ") : "  ";
		const dim = selected ? "muted" : "dim";
		const idText = col(model.id, idWidth);
		let text = `${glyph}${idText}${col(formatTokens(fields.contextWindow), 6, "right")}${col(formatTokens(fields.maxTokens), 6, "right")}${fields.reasoning ? theme.fg("accent", "  ✻ ") : "    "}${col(inputLabel(fields.input), 9)}`;
		if (showCost) {
			const cost = fields.cost.input === 0 && fields.cost.output === 0 ? "—" : `${formatCost(fields.cost.input)} / ${formatCost(fields.cost.output)}`;
			text += theme.fg(dim, col(cost, 14, "right"));
		}
		if (showSource) {
			const cached = this.controller.cache.providers[provider.id]?.models[model.id];
			const source = theme.fg(dim, "pi");
			const edited = model.hasOverride ? theme.fg("accent", " • edited") : "";
			const test = cached?.test && !cached.test.ok ? theme.fg("error", ` ✗ ${cached.test.message ?? ""}`) : "";
			text += `  ${source}${edited}${test}`;
		}
		const line = `${cursorBar(theme, selected, armed)}${text}`;
		return selected ? onSurface(theme, line, width, armed) : line;
	}

	private hint(width: number): string {
		const { theme } = this;
		const armedText = this.armedText();
		if (armedText) return theme.fg("error", armedText);
		if (this.searching) return `${theme.fg("dim", "search")} ${this.query}${theme.inverse(" ")}${theme.fg("dim", "  enter keep · esc clear")}`;
		const toggleBuiltIn = this.showAllBuiltin ? "b active built-in" : "b all built-in";
		let parts: string[];
		if (this.tab === "providers") {
			const selected = this.providers()[this.pSel];
			parts =
				selected?.kind === "builtin"
					? ["tab models", "enter open", "a add", "e view", "t test", "r refresh", "x reset", toggleBuiltIn, "esc close"]
					: ["tab models", "enter open", "a add", "e edit", "t test", "r refresh", "space on/off", "x delete", toggleBuiltIn, "esc close"];
		} else {
			const line = this.modelLines()[this.mSel];
			const search = this.query ? `/ search "${truncateToWidth(this.query, 24, "…")}"` : "/ search";
			const esc = this.marks.size > 0 || this.query ? "esc clear" : "esc close";
			parts =
				line?.kind === "builtin"
					? ["tab providers", "enter edit", "space mark", "t test", search, "f filter", "[ ] chapter", "x reset", esc]
					: ["tab providers", "enter edit", "space mark", "h hide", "a add", "t test", search, "f filter", "[ ] chapter", "x delete", esc];
		}
		// Narrow: drop keys from the front, so the way out (esc) stays readable.
		while (parts.length > 1 && visibleWidth(parts.join(" · ")) > width) parts.shift();
		return theme.fg("dim", parts.join(" · "));
	}

	private armedText(): string | undefined {
		if (this.tab === "providers") {
			const entry = this.providers()[this.pSel];
			if (!entry || !this.confirm.isArmed(`p:${entry.id}`)) return undefined;
			if (entry.kind === "builtin") {
				return `press x again to reset ${entry.overrideCount} override${entry.overrideCount === 1 ? "" : "s"} on ${entry.id} · any other key cancels`;
			}
			return `press x again to delete ${entry.id} (${entry.models.length} models) · any other key cancels`;
		}
		const line = this.modelLines()[this.mSel];
		const key = this.deleteKey(line);
		if (!key || !this.confirm.isArmed(key)) return undefined;
		const ids = this.targetIds(line);
		const verb = line?.kind === "builtin" ? "reset overrides on" : "delete";
		return `press x again to ${verb} ${ids.length === 1 ? ids[0] : `${ids.length} models`} · any other key cancels`;
	}

	/** Marked models of the selected line's provider, else the selected model. */
	private targetIds(line: ModelLine | undefined): string[] {
		if (!line) return [];
		if (line.kind === "custom" && !line.model) return [];
		if (this.markProvider === line.provider.id && this.marks.size > 0) return [...this.marks];
		return [line.model!.id];
	}

	private deleteKey(line: ModelLine | undefined): string | undefined {
		const ids = this.targetIds(line);
		return line && ids.length > 0 ? `m:${line.provider.id}/${ids.join(",")}` : undefined;
	}

	handleInput(data: string): void {
		const kb = this.keys;
		const armed = this.confirm.cancel();
		if (this.searching) {
			this.handleSearch(data);
			this.host.requestRender();
			return;
		}
		const char = printable(data);
		if (armed && char !== "x" && !kb.matches(data, "tui.select.up") && !kb.matches(data, "tui.select.down")) {
			this.host.requestRender();
			return;
		}
		if (kb.matches(data, "tui.select.cancel")) {
			if (this.tab === "models" && this.marks.size > 0) this.clearMarks();
			else if (this.tab === "models" && this.query) {
				this.query = "";
				this.mSel = 0;
				this.mTop = 0;
			} else return this.close();
		} else if (char === "q") {
			return this.close();
		} else if (matchesKey(data, "tab")) {
			this.switchTab();
		} else if (this.tab === "providers") {
			this.handleProviders(data, armed);
		} else {
			this.handleModels(data, armed);
		}
		this.host.requestRender();
	}

	private switchTab(): void {
		if (this.tab === "providers") {
			this.tab = "models";
			return;
		}
		const line = this.modelLines()[this.mSel];
		this.tab = "providers";
		if (line) {
			const idx = this.providers().findIndex((entry) => entry.id === line.provider.id);
			if (idx >= 0) this.pSel = idx;
		}
	}

	private handleSearch(data: string): void {
		const kb = this.keys;
		const lines = this.modelLines();
		if (kb.matches(data, "tui.select.cancel")) {
			this.query = "";
			this.searching = false;
			this.mSel = 0;
			this.mTop = 0;
		} else if (kb.matches(data, "tui.select.confirm")) {
			this.searching = false;
		} else if (matchesKey(data, "backspace")) {
			if (this.query) {
				this.query = [...this.query].slice(0, -1).join("");
				this.mSel = 0;
				this.mTop = 0;
			} else this.searching = false;
		} else if (kb.matches(data, "tui.select.up")) {
			this.mSel = Math.max(0, this.mSel - 1);
		} else if (kb.matches(data, "tui.select.down")) {
			this.mSel = Math.min(Math.max(0, lines.length - 1), this.mSel + 1);
		} else if (matchesKey(data, "pageUp")) {
			this.mSel = Math.max(0, this.mSel - this.panelBody());
		} else if (matchesKey(data, "pageDown")) {
			this.mSel = Math.min(Math.max(0, lines.length - 1), this.mSel + this.panelBody());
		} else {
			const paste = pasted(data);
			const text = paste !== undefined ? paste.replace(/\s+/g, " ") : printable(data);
			if (!text) return;
			this.query += text;
			this.mSel = 0;
			this.mTop = 0;
		}
	}

	private handleProviders(data: string, wasArmed: boolean): void {
		const kb = this.keys;
		const providers = this.providers();
		const entry = providers[this.pSel];
		if (kb.matches(data, "tui.select.up")) this.pSel = Math.max(0, this.pSel - 1);
		else if (kb.matches(data, "tui.select.down")) this.pSel = Math.min(Math.max(0, providers.length - 1), this.pSel + 1);
		else if (data === "a") this.actions.addProvider();
		else if (data === "b") {
			this.showAllBuiltin = !this.showAllBuiltin;
			const next = this.providers();
			if (entry) {
				const at = next.findIndex((item) => item.id === entry.id);
				this.pSel = at >= 0 ? at : Math.min(this.pSel, Math.max(0, next.length - 1));
			} else {
				this.pSel = 0;
			}
		} else if (!entry) return;
		else if (kb.matches(data, "tui.select.confirm")) this.focusProvider(entry.id, "models");
		else if (data === "e") this.actions.editProvider(entry.id);
		else if (data === "t") void this.controller.test(entry.id);
		else if (data === "r") {
			if (entry.kind === "custom") this.actions.refresh(entry.id);
			else void this.controller.refreshBuiltin(entry.id);
		} else if (data === " " || matchesKey(data, "space")) {
			if (entry.kind === "builtin") {
				this.controller.setNotice("built-in providers cannot be disabled", "error");
			} else if (entry.enabled && this.controller.inUse(entry.id)) {
				this.controller.setNotice(`${entry.id} is in use; /model to switch first`, "error");
			} else {
				this.controller.setEnabled(entry.id, !entry.enabled);
			}
		} else if (data === "x") {
			if (entry.kind === "builtin") {
				if (entry.overrideCount === 0) {
					this.controller.setNotice(`no overrides to reset on ${entry.id}`);
				} else if (wasArmed || this.confirm.press(`p:${entry.id}`)) {
					void this.controller.resetBuiltinOverrides(entry.id).then((error) => {
						if (error) this.controller.setNotice(error, "error");
						else this.controller.setNotice(`reset overrides on ${entry.id}`);
					});
				}
			} else if (this.controller.inUse(entry.id)) {
				this.controller.setNotice(`${entry.id} is in use; /model to switch first`, "error");
			} else if (wasArmed || this.confirm.press(`p:${entry.id}`)) {
				if (this.controller.deleteProvider(entry.id)) this.controller.setNotice(`deleted ${entry.id}`);
			}
		}
	}

	private handleModels(data: string, wasArmed: boolean): void {
		const kb = this.keys;
		const lines = this.modelLines();
		const line = lines[this.mSel];
		const currentProvider = line?.provider ?? this.providers()[this.pSel];
		if (kb.matches(data, "tui.select.up")) this.mSel = Math.max(0, this.mSel - 1);
		else if (kb.matches(data, "tui.select.down")) this.mSel = Math.min(Math.max(0, lines.length - 1), this.mSel + 1);
		else if (matchesKey(data, "pageUp")) this.mSel = Math.max(0, this.mSel - this.panelBody());
		else if (matchesKey(data, "pageDown")) this.mSel = Math.min(Math.max(0, lines.length - 1), this.mSel + this.panelBody());
		else if (matchesKey(data, "home")) this.mSel = 0;
		else if (matchesKey(data, "end")) this.mSel = Math.max(0, lines.length - 1);
		else if (data === "[" || data === "]") this.jumpChapter(lines, data === "]" ? 1 : -1);
		else if (data === "/" || data === "、" || printable(data) === "/" || printable(data) === "、") this.searching = true;
		else if (data === "b") {
			this.showAllBuiltin = !this.showAllBuiltin;
			this.mSel = 0;
			this.mTop = 0;
		} else if (data === "f") {
			this.filter = FILTERS[(FILTERS.indexOf(this.filter) + 1) % FILTERS.length] ?? "all";
			this.mSel = 0;
			this.mTop = 0;
		} else if (data === "a") {
			if (!currentProvider) return;
			if (currentProvider.kind === "builtin") this.controller.setNotice("built-in models come from pi catalog", "error");
			else this.actions.addModel(currentProvider.id);
		} else if (!line) return;
		else if (kb.matches(data, "tui.select.confirm")) {
			if (line.kind === "custom" && !line.model) this.actions.addModel(line.provider.id);
			else this.actions.editModels(line.provider.id, this.targetIds(line));
		} else if (line.kind === "custom" && !line.model) return;
		else if (data === " " || matchesKey(data, "space")) this.toggleMark(line.provider.id, line.model!.id);
		else if (data === "h") {
			if (line.kind === "builtin") {
				this.controller.setNotice("built-in models cannot be hidden; use /scoped-models", "error");
			} else {
				const ids = this.targetIds(line);
				const show = ids.some((id) => !line.provider.models.find((model) => model.id === id)?.visible);
				if (!show && ids.some((id) => this.controller.inUse(line.provider.id, id))) {
					this.controller.setNotice("a selected model is in use; /model to switch first", "error");
				} else {
					this.controller.setVisible(line.provider.id, ids, show);
				}
			}
		} else if (data === "t") void this.controller.test(line.provider.id, line.model!.id);
		else if (data === "x") {
			const ids = this.targetIds(line);
			const key = this.deleteKey(line);
			if (line.kind === "builtin") {
				const overridden = ids.filter((id) => line.provider.models.find((model) => model.id === id)?.hasOverride);
				if (overridden.length === 0) {
					this.controller.setNotice("no overrides to reset");
				} else if (key && (wasArmed || this.confirm.press(key))) {
					void this.controller.resetBuiltinOverrides(line.provider.id, overridden).then((error) => {
						if (error) this.controller.setNotice(error, "error");
						else {
							this.controller.setNotice(`reset ${overridden.length === 1 ? overridden[0] : `${overridden.length} models`}`);
							this.clearMarks();
						}
					});
				}
			} else if (ids.some((id) => this.controller.inUse(line.provider.id, id))) {
				this.controller.setNotice("a selected model is in use; /model to switch first", "error");
			} else if (key && (wasArmed || this.confirm.press(key))) {
				if (this.controller.deleteModels(line.provider.id, ids)) {
					this.controller.setNotice(`deleted ${ids.length === 1 ? ids[0] : `${ids.length} models`}`);
					this.clearMarks();
				}
			}
		}
	}

	private jumpChapter(lines: readonly ModelLine[], direction: 1 | -1): void {
		const current = lines[this.mSel]?.provider.id;
		if (direction === 1) {
			const next = lines.findIndex((line, index) => index > this.mSel && line.provider.id !== current);
			if (next >= 0) this.mSel = next;
		} else {
			const start = lines.findIndex((line) => line.provider.id === current);
			if (start < this.mSel) this.mSel = start;
			else {
				const previous = lines[start - 1]?.provider.id;
				const at = lines.findIndex((line) => line.provider.id === previous);
				if (at >= 0) this.mSel = at;
			}
		}
		this.mTop = this.lineIndexOf(lines, this.mSel);
	}

	private toggleMark(providerId: string, modelId: string): void {
		if (this.markProvider !== providerId) {
			this.marks.clear();
			this.markProvider = providerId;
		}
		if (this.marks.has(modelId)) this.marks.delete(modelId);
		else this.marks.add(modelId);
		if (this.marks.size === 0) this.markProvider = undefined;
	}

	clearMarks(): void {
		this.marks.clear();
		this.markProvider = undefined;
	}

	handleMouse(event: TuiMouseEvent): { handled: true } | undefined {
		if (event.type !== "wheel" || !event.wheelDelta) return undefined;
		if (this.tab === "providers") this.pSel = Math.max(0, Math.min(this.providers().length - 1, this.pSel + event.wheelDelta));
		else this.mSel = Math.max(0, Math.min(this.modelLines().length - 1, this.mSel + event.wheelDelta));
		this.host.requestRender();
		return { handled: true };
	}

	invalidate(): void {}

	dispose(): void {
		this.closed = true;
		clearInterval(this.ticker);
		this.unsubscribe();
	}

	private close(): void {
		if (this.closed) return;
		this.dispose();
		this.done();
	}
}

function ago(at: number): string {
	const seconds = Math.max(0, Math.round((Date.now() - at) / 1000));
	if (seconds < 60) return `${seconds}s ago`;
	if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
	if (seconds < 86400) return `${Math.round(seconds / 3600)}h ago`;
	return `${Math.round(seconds / 86400)}d ago`;
}

/** Plain-text summary for modes without a TUI. */
export function describeProviders(controller: Controller): string {
	const sections: string[] = [];
	if (controller.loadError) sections.push(`pi-provider config.json: ${controller.loadError}`);
	if (controller.modelsJson.error) sections.push(`models.json: ${controller.modelsJson.error}`);
	for (const entry of controller.config.providers) {
		const status = controller.registerErrors.get(entry.id) ? `error: ${controller.registerErrors.get(entry.id)}` : entry.enabled ? "enabled" : "disabled";
		const models = entry.models.map((model) => `  ${model.visible ? " " : "-"} ${model.id}`).join("\n");
		sections.push(`${entry.id}  ${entry.api}  ${entry.baseUrl}  (${status})\n${models}`);
	}
	for (const view of controller.builtinProviders(false)) {
		const adj = view.overrideCount > 0 ? `, ${view.overrideCount} overridden` : "";
		sections.push(`${view.id}  (built-in, ${view.authLabel}, ${view.models.length} models${adj})`);
	}
	return sections.length > 0 ? sections.join("\n") : "No providers. Open /provider in the TUI to add one.";
}
