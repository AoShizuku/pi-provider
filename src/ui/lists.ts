// Overlay lists: a searchable picker (presets, small choices) and the refresh diff checklist (docs/ui.md §4.1, §5).
// These overlays have no letter shortcuts, so typing goes straight into the search box.

import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, matchesKey, type TuiMouseEvent, visibleWidth } from "@earendil-works/pi-tui";

import { box, Confirm, cursorBar, fit, follow, onSurface, printable } from "./common.js";

export interface ListHost {
	requestRender(): void;
	readonly terminal: { readonly rows: number };
}

export interface PickItem<T> {
	value: T;
	label: string;
	/** Columns after the label, already styled. */
	detail?: string;
	/** Text matched by the search, besides the label. */
	keywords?: string;
	/** Group header shown before this item (when not searching). */
	group?: string;
}

export interface PickerOptions<T> {
	title: string;
	items: readonly PickItem<T>[];
	search: boolean;
	/** A line under the list for the selected item (e.g. "built into pi — /login"). */
	note?(item: PickItem<T>, theme: Theme): string | undefined;
}

export class PickerView<T> implements Component {
	private query = "";
	private selected = 0;
	private top = 0;

	constructor(
		private readonly host: ListHost,
		private readonly theme: Theme,
		private readonly keys: KeybindingsManager,
		private readonly options: PickerOptions<T>,
		private readonly done: (value: T | undefined) => void,
	) {}

	private filtered(): PickItem<T>[] {
		const query = this.query.trim().toLowerCase();
		if (!query) return [...this.options.items];
		return this.options.items.filter((item) => `${item.label} ${item.keywords ?? ""}`.toLowerCase().includes(query));
	}

	render(width: number): string[] {
		const { theme } = this;
		const items = this.filtered();
		this.selected = Math.min(this.selected, Math.max(0, items.length - 1));
		const inner = width - 4;
		const height = Math.max(8, Math.floor(this.host.terminal.rows * 0.8));
		const lines: string[] = [];
		let selectedLine = 0;
		items.forEach((item, index) => {
			if (!this.query && item.group) lines.push(theme.fg("dim", `  ─ ${item.group} ─`));
			const isSelected = index === this.selected;
			if (isSelected) selectedLine = lines.length;
			const labelWidth = Math.min(32, Math.max(16, Math.floor(inner * 0.35)));
			const line = `${cursorBar(theme, isSelected)}${fit(item.label, labelWidth)}  ${item.detail ?? ""}`;
			lines.push(isSelected ? onSurface(theme, line, inner) : line);
		});
		if (items.length === 0) lines.push(theme.fg("dim", "  no match"));
		const head = this.options.search ? [`  ${theme.fg("dim", "search")} ${this.query}${theme.inverse(" ")}`, ""] : [];
		const current = items[this.selected];
		const note = current ? this.options.note?.(current, theme) : undefined;
		const viewport = Math.max(3, height - 4 - head.length - (note ? 2 : 0));
		this.top = follow(this.top, selectedLine, viewport, lines.length);
		const body = lines.slice(this.top, this.top + viewport);
		const below = lines.length - this.top - viewport;
		if (below > 0) body[body.length - 1] = theme.fg("dim", `  ↓ ${below} more`);
		if (note) body.push("", note);
		const hint = theme.fg("dim", `${this.options.search ? "type to search · " : ""}↑↓ select · enter choose · esc cancel`);
		return box(theme, width, this.options.title, [...head, ...body], hint);
	}

	handleInput(data: string): void {
		const kb = this.keys;
		const items = this.filtered();
		if (kb.matches(data, "tui.select.cancel")) {
			if (this.query) this.query = "";
			else return this.done(undefined);
		} else if (kb.matches(data, "tui.select.confirm")) {
			const item = items[this.selected];
			if (item) return this.done(item.value);
		} else if (kb.matches(data, "tui.select.up")) {
			this.selected = Math.max(0, this.selected - 1);
		} else if (kb.matches(data, "tui.select.down")) {
			this.selected = Math.min(items.length - 1, this.selected + 1);
		} else if (matchesKey(data, "pageUp")) {
			this.selected = Math.max(0, this.selected - 10);
		} else if (matchesKey(data, "pageDown")) {
			this.selected = Math.min(items.length - 1, this.selected + 10);
		} else if (this.options.search && matchesKey(data, "backspace")) {
			this.query = this.query.slice(0, -1);
			this.selected = 0;
		} else if (this.options.search && printable(data) !== undefined) {
			this.query += printable(data);
			this.selected = 0;
		} else return;
		this.host.requestRender();
	}

	handleMouse(event: TuiMouseEvent): { handled: true } | undefined {
		if (event.type !== "wheel" || !event.wheelDelta) return undefined;
		this.selected = Math.max(0, Math.min(this.filtered().length - 1, this.selected + event.wheelDelta));
		this.host.requestRender();
		return { handled: true };
	}

	invalidate(): void {}
}

export type DiffGroup = "new" | "kept" | "gone";

export interface DiffItem {
	id: string;
	group: DiffGroup;
	checked: boolean;
	/** Parameter columns, already styled. */
	detail: string;
}

export interface DiffResult {
	add: string[];
	remove: string[];
}

const GROUP_TITLE: Record<DiffGroup, string> = { new: "New", kept: "Already added", gone: "Gone upstream" };

/** The refresh checklist: new models unchecked, kept and gone ones checked; unchecking a kept one removes it. */
export class DiffView implements Component {
	private query = "";
	private selected = 0;
	private top = 0;
	private readonly confirm = new Confirm();
	private problem: string | undefined;

	constructor(
		private readonly host: ListHost,
		private readonly theme: Theme,
		private readonly keys: KeybindingsManager,
		private readonly title: string,
		private readonly items: DiffItem[],
		/** A new provider: Enter needs at least one checked model. */
		private readonly requireOne: boolean,
		private readonly done: (result: DiffResult | undefined) => void,
	) {}

	private filtered(): DiffItem[] {
		const query = this.query.trim().toLowerCase();
		return query ? this.items.filter((item) => item.id.toLowerCase().includes(query)) : this.items;
	}

	private result(): DiffResult {
		return {
			add: this.items.filter((item) => item.group === "new" && item.checked).map((item) => item.id),
			remove: this.items.filter((item) => item.group !== "new" && !item.checked).map((item) => item.id),
		};
	}

	render(width: number): string[] {
		const { theme } = this;
		const items = this.filtered();
		this.selected = Math.min(this.selected, Math.max(0, items.length - 1));
		const inner = width - 4;
		const height = Math.max(8, Math.floor(this.host.terminal.rows * 0.8));
		const lines: string[] = [];
		let selectedLine = 0;
		let group: DiffGroup | undefined;
		const idWidth = Math.min(40, Math.max(20, ...items.map((item) => visibleWidth(item.id) + 1)));
		items.forEach((item, index) => {
			if (item.group !== group) {
				group = item.group;
				const count = items.filter((other) => other.group === group).length;
				lines.push(theme.bold(`  ${GROUP_TITLE[group]} · ${count}`));
			}
			const isSelected = index === this.selected;
			if (isSelected) selectedLine = lines.length;
			const box = item.checked ? theme.fg(item.group === "new" ? "success" : "text", "[x]") : theme.fg(item.group === "new" ? "dim" : "error", "[ ]");
			const tail = item.group !== "new" && !item.checked ? theme.fg("error", "will be removed") : item.detail;
			const line = `${cursorBar(theme, isSelected)}${box} ${fit(item.id, idWidth)} ${tail}`;
			lines.push(isSelected ? onSurface(theme, line, inner) : line);
		});
		if (items.length === 0) lines.push(theme.fg("dim", "  no match"));

		const { add, remove } = this.result();
		const newTotal = this.items.filter((item) => item.group === "new").length;
		const counts = `new ${add.length}/${newTotal} · keep ${this.items.filter((item) => item.group !== "new" && item.checked).length}${remove.length ? theme.fg("error", ` · drop ${remove.length}`) : ""}`;
		const head = [`  ${theme.fg("dim", "search")} ${this.query}${theme.inverse(" ")}   ${theme.fg("dim", counts)}`, ""];
		const viewport = Math.max(3, height - 6);
		this.top = follow(this.top, selectedLine, viewport, lines.length);
		const body = lines.slice(this.top, this.top + viewport);
		const below = lines.length - this.top - viewport;
		if (below > 0) body[body.length - 1] = theme.fg("dim", `  ↓ ${below} more`);
		const hint = this.confirm.isArmed("apply")
			? theme.fg("error", `will remove ${remove.length} model${remove.length === 1 ? "" : "s"} · enter again to apply · any other key cancels`)
			: this.problem
				? theme.fg("error", this.problem)
				: theme.fg("dim", "type to search · space toggle · ctrl+a all new · ctrl+n none · enter apply · esc cancel");
		return box(theme, width, this.title, [...head, ...body], hint);
	}

	handleInput(data: string): void {
		const kb = this.keys;
		const items = this.filtered();
		const armed = this.confirm.isArmed("apply");
		this.confirm.cancel();
		this.problem = undefined;
		if (kb.matches(data, "tui.select.confirm")) {
			const result = this.result();
			if (this.requireOne && result.add.length === 0) {
				this.problem = "select at least one model";
			} else if (result.remove.length > 0 && !armed) {
				this.confirm.press("apply");
			} else return this.done(result);
		} else if (kb.matches(data, "tui.select.cancel")) {
			if (armed) {
				// Only cancels the confirmation.
			} else if (this.query) this.query = "";
			else return this.done(undefined);
		} else if (kb.matches(data, "tui.select.up")) {
			this.selected = Math.max(0, this.selected - 1);
		} else if (kb.matches(data, "tui.select.down")) {
			this.selected = Math.min(items.length - 1, this.selected + 1);
		} else if (matchesKey(data, "pageUp")) {
			this.selected = Math.max(0, this.selected - 10);
		} else if (matchesKey(data, "pageDown")) {
			this.selected = Math.min(items.length - 1, this.selected + 10);
		} else if (matchesKey(data, "space") || data === " ") {
			const item = items[this.selected];
			if (item) item.checked = !item.checked;
		} else if (matchesKey(data, "ctrl+a")) {
			for (const item of items) if (item.group === "new") item.checked = true;
		} else if (matchesKey(data, "ctrl+n")) {
			for (const item of items) if (item.group === "new") item.checked = false;
		} else if (matchesKey(data, "backspace")) {
			this.query = this.query.slice(0, -1);
			this.selected = 0;
		} else if (printable(data) !== undefined) {
			this.query += printable(data);
			this.selected = 0;
		} else return;
		this.host.requestRender();
	}

	handleMouse(event: TuiMouseEvent): { handled: true } | undefined {
		if (event.type !== "wheel" || !event.wheelDelta) return undefined;
		this.selected = Math.max(0, Math.min(this.filtered().length - 1, this.selected + event.wheelDelta));
		this.host.requestRender();
		return { handled: true };
	}

	invalidate(): void {}
}
