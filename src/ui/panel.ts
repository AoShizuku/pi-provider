// The bottom panel (docs/ui.md §2): Providers and Models tabs in the editor slot, like pi's own selectors, so the
// transcript stays visible. Forms and lists open as overlays on top; the panel keeps its selection underneath.

import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, matchesKey, type TuiMouseEvent, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

import { describeAuth } from "../auth.js";
import type { Controller } from "../controller.js";
import { effective, formatCost, formatTokens, isEdited, isUnsourced } from "../resolve.js";
import type { ModelState, ProviderEntry } from "../types.js";
import { col, Confirm, cursorBar, fit, follow, inputLabel, onSurface, printable, titledRule } from "./common.js";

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

interface ModelLine {
	provider: ProviderEntry;
	/** Undefined: placeholder line of a provider without models. */
	model?: ModelState;
}

const NOTICE_MS = 5000;

export class Panel implements Component {
	tab: Tab;
	private pSel = 0;
	private mSel = 0;
	private mTop = 0;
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
		const index = this.controller.config.providers.findIndex((entry) => entry.id === id);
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
				this.mTop = this.lineIndexOf(lines, at) - 0;
			}
		}
		this.host.requestRender();
	}

	private providers(): ProviderEntry[] {
		return this.controller.config.providers;
	}

	private modelLines(): ModelLine[] {
		const query = this.query.trim().toLowerCase();
		const lines: ModelLine[] = [];
		for (const provider of this.providers()) {
			const models = provider.models.filter((model) => this.passes(provider, model, query));
			for (const model of models) lines.push({ provider, model });
			if (models.length === 0 && provider.models.length === 0 && this.filter === "all" && !query) lines.push({ provider });
		}
		return lines;
	}

	private passes(provider: ProviderEntry, model: ModelState, query: string): boolean {
		if (query && !model.id.toLowerCase().includes(query) && !provider.id.toLowerCase().includes(query)) return false;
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
		// The chapter header of the selected line, so a jump shows it.
		return Math.max(0, display - 1);
	}

	private panelBody(): number {
		return Math.min(20, Math.max(8, Math.floor(this.host.terminal.rows * 0.5))) - 4;
	}

	render(width: number): string[] {
		const { theme } = this;
		const lines = [this.header(width)];
		if (this.controller.loadError) lines.push(theme.fg("error", truncateToWidth(`  config.json unusable, nothing registered: ${this.controller.loadError}`, width, "…")));
		lines.push("");
		lines.push(...(this.tab === "providers" ? this.renderProviders(width) : this.renderModels(width)));
		lines.push("", this.hint());
		return lines.map((line) => truncateToWidth(line, width, "…"));
	}

	private header(width: number): string {
		const { theme } = this;
		const tab = (name: Tab, label: string) => (this.tab === name ? theme.bold(theme.fg("accent", label)) : theme.fg("dim", label));
		// The tabs sit on the top edge, which carries on the editor's top border; the state goes on its right.
		const left = `${tab("providers", "Providers")}  ${tab("models", "Models")}`;
		const notice = this.controller.notice;
		let right: string[];
		if (notice && Date.now() - notice.at < NOTICE_MS) right = [theme.fg(notice.level === "error" ? "error" : "success", notice.text)];
		else {
			const providers = this.providers();
			const models = `${providers.reduce((sum, entry) => sum + entry.models.length, 0)} models`;
			const full =
				this.tab === "models"
					? `${FILTER_LABEL[this.filter]} · ${models}${this.marks.size ? ` · ${this.marks.size} marked` : ""}`
					: `${providers.length} providers · ${models}`;
			// Narrow terminals keep the model count.
			right = [full, models].map((text) => theme.fg("dim", text));
		}
		return titledRule(width, (rule) => theme.fg("borderMuted", rule), left, right);
	}

	private statusGlyph(entry: ProviderEntry): string {
		const { theme } = this;
		if (this.controller.busy.has(entry.id)) return theme.fg("accent", "●");
		if (this.controller.registerErrors.has(entry.id)) return theme.fg("error", "!");
		if (!entry.enabled) return theme.fg("dim", "○");
		const test = this.controller.cache.providers[entry.id]?.test;
		if (!test) return theme.fg("dim", "·");
		return test.ok ? theme.fg("success", "✓") : theme.fg("error", "✗");
	}

	private renderProviders(width: number): string[] {
		const { theme } = this;
		const providers = this.providers();
		if (providers.length === 0) return [theme.fg("dim", "  No providers yet. Press a to add one.")];
		this.pSel = Math.min(this.pSel, providers.length - 1);
		const leftWidth = Math.min(30, Math.max(20, Math.floor(width * 0.3)));
		const withBox = width >= 80;
		const selected = providers[this.pSel];
		const armed = selected ? this.confirm.isArmed(`p:${selected.id}`) : false;
		const left = providers.map((entry, index) => {
			const isSelected = index === this.pSel;
			const visible = entry.models.filter((model) => model.visible).length;
			const counts = `${visible}/${entry.models.length}`;
			const nameWidth = Math.max(6, leftWidth - 2 - 8);
			const name = entry.enabled ? col(entry.id, nameWidth) : theme.fg("dim", col(entry.id, nameWidth));
			const line = `${cursorBar(theme, isSelected, isSelected && armed)}${name}${theme.fg(isSelected ? "muted" : "dim", col(counts, 5, "right"))} ${this.statusGlyph(entry)}`;
			return isSelected ? onSurface(theme, line, leftWidth, armed) : fit(line, leftWidth);
		});
		if (!withBox) {
			if (selected) left.push(theme.fg("dim", `    ${selected.api} · ${selected.models.length} models · ${selected.baseUrl}`));
			return left.slice(0, this.panelBody());
		}
		const boxWidth = width - leftWidth - 2;
		const right = selected ? this.previewBox(selected, boxWidth, this.panelBody()) : [];
		const height = Math.min(this.panelBody(), Math.max(left.length, right.length));
		const top = follow(0, this.pSel, height, left.length);
		const out: string[] = [];
		for (let i = 0; i < height; i++) out.push(`${left[top + i] ?? " ".repeat(leftWidth)}  ${right[i] ?? ""}`);
		return out;
	}

	private previewBox(entry: ProviderEntry, width: number, maxHeight: number): string[] {
		const { theme } = this;
		const border = (text: string) => theme.fg("dim", text);
		const inner = Math.max(10, width - 4);
		const title = theme.bold(` ${entry.name !== entry.id ? `${entry.name} (${entry.id})` : entry.id} `);
		const api = theme.fg("dim", ` ${entry.api} `);
		const fill = Math.max(1, width - 4 - visibleWidth(title) - visibleWidth(api));
		const top = truncateToWidth(`${border("╭─")}${title}${border("─".repeat(fill))}${api}${border("─╮")}`, width, "");
		const body: string[] = [theme.fg("dim", entry.baseUrl)];
		const test = this.controller.cache.providers[entry.id]?.test;
		const testText = this.controller.busy.has(entry.id)
			? theme.fg("accent", "● working…")
			: test
				? test.ok
					? theme.fg("success", `tested ${ago(test.at)} ✓ ${test.ms ?? 0}ms`)
					: theme.fg("error", `✗ ${test.message ?? "failed"}`)
				: theme.fg("dim", "not tested");
		body.push(`${theme.fg("dim", `key ${describeAuth(entry.auth)} · `)}${testText}`);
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

	private renderModels(width: number): string[] {
		const { theme } = this;
		const lines = this.modelLines();
		if (lines.length === 0) {
			return [theme.fg("dim", this.providers().length === 0 ? "  No providers yet. Tab to Providers and press a." : "  Nothing matches. / to change the search, f to change the filter.")];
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
				const visible = entry.models.filter((model) => model.visible).length;
				// A divider inside the panel: the top edge's shape, its label muted rather than accent.
				const counts = `${visible}/${entry.models.length}${entry.enabled ? "" : " · disabled"}`;
				const right = [`${entry.api} · ${counts}`, counts].map((text) => theme.fg("dim", text));
				display.push(titledRule(width, (rule) => theme.fg("borderMuted", rule), theme.fg("muted", entry.id), right));
			}
			const isSelected = index === this.mSel;
			if (isSelected) selectedDisplay = display.length;
			const rowArmed = isSelected && armed;
			if (!line.model) {
				const text = `${cursorBar(theme, isSelected)}  ${theme.fg("dim", "no models · enter or a to add")}`;
				display.push(isSelected ? onSurface(theme, text, width) : text);
				return;
			}
			display.push(this.modelRow(entry, line.model, isSelected, rowArmed, width, idWidth, showCost, showSource));
		});
		const height = Math.min(this.panelBody(), display.length);
		this.mTop = follow(this.mTop, selectedDisplay, height, display.length);
		const body = display.slice(this.mTop, this.mTop + height);
		const below = display.length - this.mTop - height;
		if (below > 0 && body.length > 0) body[body.length - 1] = theme.fg("dim", `  ↓ ${below} more`);
		if (this.mTop > 0 && body.length > 1) body[0] = theme.fg("dim", `  ↑ ${this.mTop} more`);
		return body;
	}

	private modelRow(entry: ProviderEntry, model: ModelState, selected: boolean, armed: boolean, width: number, idWidth: number, showCost: boolean, showSource: boolean): string {
		const { theme } = this;
		const meta = this.controller.meta(entry.id, model.id);
		const { fields } = effective(model, meta);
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
			const test = cached?.test && !cached.test.ok ? theme.fg("error", ` ✗ ${cached.test.message ?? ""}`) : "";
			text += `  ${source}${edited}${test}`;
		}
		const line = `${cursorBar(theme, selected, armed)}${text}`;
		return selected ? onSurface(theme, line, width, armed) : line;
	}

	private hint(): string {
		const { theme } = this;
		const armedText = this.armedText();
		if (armedText) return theme.fg("error", armedText);
		if (this.searching) return `${theme.fg("dim", "search")} ${this.query}${theme.inverse(" ")}${theme.fg("dim", "  enter keep · esc clear")}`;
		if (this.tab === "providers") {
			return theme.fg("dim", "tab models · enter open · a add · e edit · t test · r refresh · space on/off · x delete · esc close");
		}
		const search = this.query ? `/ search "${this.query}"` : "/ search";
		return theme.fg("dim", `tab providers · enter edit · space mark · h hide · a add · t test · ${search} · f filter · [ ] chapter · x delete · esc`);
	}

	private armedText(): string | undefined {
		if (this.tab === "providers") {
			const entry = this.providers()[this.pSel];
			if (entry && this.confirm.isArmed(`p:${entry.id}`)) return `press x again to delete ${entry.id} (${entry.models.length} models) · any other key cancels`;
			return undefined;
		}
		const line = this.modelLines()[this.mSel];
		const key = this.deleteKey(line);
		if (!key || !this.confirm.isArmed(key)) return undefined;
		const ids = this.targetIds(line);
		return `press x again to delete ${ids.length === 1 ? ids[0] : `${ids.length} models`} · any other key cancels`;
	}

	/** Marked models of the selected line's provider, else the selected model. */
	private targetIds(line: ModelLine | undefined): string[] {
		if (!line?.model) return [];
		if (this.markProvider === line.provider.id && this.marks.size > 0) return [...this.marks];
		return [line.model.id];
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
		// Armed: only x goes on to delete; every other key only cancels, except moves, which also move.
		if (armed && data !== "x" && !kb.matches(data, "tui.select.up") && !kb.matches(data, "tui.select.down")) {
			this.host.requestRender();
			return;
		}
		if (kb.matches(data, "tui.select.cancel") || data === "q") {
			if (this.tab === "models" && this.marks.size > 0) this.clearMarks();
			else return this.close();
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
		if (line) this.pSel = Math.max(0, this.providers().indexOf(line.provider));
	}

	private handleSearch(data: string): void {
		const kb = this.keys;
		if (kb.matches(data, "tui.select.cancel")) {
			this.query = "";
			this.searching = false;
		} else if (kb.matches(data, "tui.select.confirm")) {
			this.searching = false;
		} else if (matchesKey(data, "backspace")) {
			if (this.query) this.query = this.query.slice(0, -1);
			else this.searching = false;
		} else if (kb.matches(data, "tui.select.up")) {
			this.mSel = Math.max(0, this.mSel - 1);
		} else if (kb.matches(data, "tui.select.down")) {
			this.mSel = this.mSel + 1;
		} else {
			const char = printable(data);
			if (char === undefined) return;
			this.query += char;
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
		else if (!entry) return;
		else if (kb.matches(data, "tui.select.confirm")) this.focusProvider(entry.id, "models");
		else if (data === "e") this.actions.editProvider(entry.id);
		else if (data === "t") void this.controller.test(entry.id);
		else if (data === "r") this.actions.refresh(entry.id);
		else if (data === " " || matchesKey(data, "space")) {
			if (entry.enabled && this.controller.inUse(entry.id)) this.controller.setNotice(`${entry.id} is in use; /model to switch first`, "error");
			else this.controller.setEnabled(entry.id, !entry.enabled);
		} else if (data === "x") {
			if (this.controller.inUse(entry.id)) this.controller.setNotice(`${entry.id} is in use; /model to switch first`, "error");
			else if (wasArmed || this.confirm.press(`p:${entry.id}`)) {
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
		else if (data === "/") this.searching = true;
		else if (data === "f") {
			this.filter = FILTERS[(FILTERS.indexOf(this.filter) + 1) % FILTERS.length] ?? "all";
			this.mSel = 0;
			this.mTop = 0;
		} else if (data === "a") {
			if (currentProvider) this.actions.addModel(currentProvider.id);
		} else if (!line) return;
		else if (kb.matches(data, "tui.select.confirm")) {
			if (!line.model) this.actions.addModel(line.provider.id);
			else this.actions.editModels(line.provider.id, this.targetIds(line));
		} else if (!line.model) return;
		else if (data === " " || matchesKey(data, "space")) this.toggleMark(line.provider.id, line.model.id);
		else if (data === "h") {
			const ids = this.targetIds(line);
			const show = ids.some((id) => !line.provider.models.find((model) => model.id === id)?.visible);
			if (!show && ids.some((id) => this.controller.inUse(line.provider.id, id))) this.controller.setNotice("a selected model is in use; /model to switch first", "error");
			else this.controller.setVisible(line.provider.id, ids, show);
		} else if (data === "t") void this.controller.test(line.provider.id, line.model.id);
		else if (data === "x") {
			const ids = this.targetIds(line);
			const key = this.deleteKey(line);
			if (ids.some((id) => this.controller.inUse(line.provider.id, id))) this.controller.setNotice("a selected model is in use; /model to switch first", "error");
			else if (key && (wasArmed || this.confirm.press(key))) {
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
	const providers = controller.config.providers;
	if (controller.loadError) return `pi-provider: ${controller.loadError}`;
	if (providers.length === 0) return "No providers. Open /provider in the TUI to add one.";
	return providers
		.map((entry) => {
			const status = controller.registerErrors.get(entry.id) ? `error: ${controller.registerErrors.get(entry.id)}` : entry.enabled ? "enabled" : "disabled";
			const models = entry.models.map((model) => `  ${model.visible ? " " : "-"} ${model.id}`).join("\n");
			return `${entry.id}  ${entry.api}  ${entry.baseUrl}  (${status})\n${models}`;
		})
		.join("\n");
}
