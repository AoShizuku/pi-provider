// The form overlay shared by the provider, model and batch forms (docs/ui.md §3.2): Tab / ⇧Tab (or ↑↓) move
// between fields, the focused field is being edited, ←→ switch choices, ctrl+r resets a field to its source,
// ctrl+s saves, esc cancels (twice when there are unsaved changes). The form scrolls to keep the focus visible.

import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, type Input, matchesKey, type TuiMouseEvent, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

import { box, cursorBar, fit, follow, inputWith, isPasteStart, onSurface, printable } from "./common.js";

const MIN_LABEL_WIDTH = 14;
const MAX_LABEL_WIDTH = 24;
/** 1-space gap after the label plus a 2-cell slot reserved for the left choice chevron (`‹ `). */
const LABEL_GAP = 1;
const CHEVRON_SLOT = 2;
const TAG_WIDTH = 16;

function labelOf(row: Row): string {
	const indent = "  ".repeat(row.depth ?? 0);
	const marker = row instanceof SectionRow ? (row.expanded ? "▾ " : "▸ ") : "";
	return `${indent}${marker}${row.label}`;
}

export interface Row {
	readonly label: string;
	/** Indentation of the label (children of a section). */
	readonly depth?: number;
	readonly parent?: SectionRow;
	visible?(): boolean;
	focusable(): boolean;
	/** True when focused and the row shows `‹ value ›`: the form draws `‹ ` in the slot before the value. */
	hasChevron?(focused: boolean): boolean;
	/** The value area. */
	render(theme: Theme, width: number, focused: boolean): string;
	/** Right column: where the value came from. Already styled. */
	tag?(theme: Theme): string;
	/** A validation error; shown in place of the tag, and it blocks saving. */
	error?(): string | undefined;
	/** Key for this row; false when not used (the form then moves on Enter). */
	handleKey?(data: string, keys: KeybindingsManager): boolean;
	/** ctrl+r: back to the source value. */
	reset?(): void;
	/** Focus arrives (true) or leaves (false). */
	focus?(focused: boolean): void;
}

/** A section heading with a blank line above; an empty label renders only the blank line. */
export class HeadingRow implements Row {
	constructor(readonly label: string) {}
	focusable(): boolean {
		return false;
	}
	render(): string {
		return "";
	}
}

/** A static line of text across the full inner width (notes, explanations). */
export class NoteRow implements Row {
	readonly label = "";
	constructor(
		private readonly text: (theme: Theme) => string,
		private readonly isVisible?: () => boolean,
	) {}
	visible(): boolean {
		return this.isVisible?.() ?? true;
	}
	focusable(): boolean {
		return false;
	}
	render(theme: Theme, width: number): string {
		return truncateToWidth(this.text(theme), width, "…");
	}
}

export interface TextOptions {
	label: string;
	get(): string;
	/** Apply typed text; returns an error to show (the value is then not applied). */
	set?(text: string): string | undefined;
	/** Save-time check of the current value, without side effects (fields never touched still need one). */
	validate?(text: string): string | undefined;
	/** Unfocused display; defaults to the text. */
	display?(theme: Theme): string;
	placeholder?: string;
	tag?(theme: Theme): string;
	reset?(): void;
	readonly?(): boolean;
	visible?(): boolean;
	/** Mask the value (API keys). */
	secret?: boolean;
	/** A dim note after the value, e.g. "(128K)". */
	note?(): string | undefined;
	depth?: number;
	parent?: SectionRow;
}

export class TextRow implements Row {
	readonly label: string;
	readonly depth?: number;
	readonly parent?: SectionRow;
	private input: Input | undefined;
	private problem: string | undefined;
	/** Secret fields: the first key replaces the stored value instead of editing it. */
	private untouched = true;

	constructor(private readonly options: TextOptions) {
		this.label = options.label;
		this.depth = options.depth;
		this.parent = options.parent;
	}

	visible(): boolean {
		return this.options.visible?.() ?? true;
	}

	focusable(): boolean {
		return true;
	}

	focus(focused: boolean): void {
		this.input = focused && !this.options.readonly?.() ? inputWith(this.options.get()) : undefined;
		this.untouched = true;
	}

	render(theme: Theme, width: number, focused: boolean): string {
		const note = this.options.note?.();
		const noteText = note ? theme.fg("dim", `  ${note}`) : "";
		const room = Math.max(4, width - visibleWidth(noteText));
		if (focused && this.input) {
			if (this.options.secret) {
				const typed = this.input.getValue();
				const text = this.untouched && typed ? theme.fg("dim", `${mask(typed)}  type to replace`) : `${"•".repeat(typed.length)}${theme.inverse(" ")}`;
				return truncateToWidth(text, room, "…") + noteText;
			}
			this.input.focused = true;
			const line = this.input.render(room)[0] ?? "";
			return truncateToWidth(line, room, "") + noteText;
		}
		const value = this.options.get();
		const shown = this.options.display ? this.options.display(theme) : this.options.secret ? mask(value) : value;
		const text = shown ? shown : theme.fg("dim", this.options.placeholder ?? "");
		const styled = this.options.readonly?.() ? theme.fg("dim", text) : text;
		return truncateToWidth(styled, room, "…") + noteText;
	}

	tag(theme: Theme): string {
		if (this.options.tag) return this.options.tag(theme);
		if (this.options.readonly?.()) return theme.fg("dim", "read-only");
		return "";
	}

	error(): string | undefined {
		return this.problem;
	}

	handleKey(data: string, keys: KeybindingsManager): boolean {
		const input = this.input;
		if (!input) return false;
		if (keys.matches(data, "tui.select.confirm") && !isPasteStart(data)) return false;
		if (this.options.secret && this.untouched && (printable(data) !== undefined || isPasteStart(data) || matchesKey(data, "backspace"))) {
			input.setValue("");
		}
		this.untouched = false;
		const before = input.getValue();
		input.handleInput(data);
		const after = input.getValue();
		if (after !== before) this.problem = this.options.set?.(after);
		return true;
	}

	reset(): void {
		this.options.reset?.();
		this.problem = undefined;
		if (this.input) this.focus(true);
	}

	/** Save-time validation; keeps an error from typing when the row has no validator of its own. */
	check(): void {
		if (this.options.validate && !this.options.readonly?.()) this.problem = this.options.validate(this.options.get());
	}
}

function mask(value: string): string {
	if (!value) return "";
	return value.length <= 8 ? "•".repeat(value.length) : `${value.slice(0, 3)}…${value.slice(-4)}`;
}

export interface ChoiceOption<T> {
	value: T;
	label: string;
}

export interface ChoiceOptions<T> {
	label: string;
	options(): readonly ChoiceOption<T>[];
	get(): T;
	set(value: T): void;
	tag?(theme: Theme): string;
	reset?(): void;
	visible?(): boolean;
	readonly?(): boolean;
	note?(): string | undefined;
	depth?: number;
	parent?: SectionRow;
}

export class ChoiceRow<T> implements Row {
	readonly label: string;
	readonly depth?: number;
	readonly parent?: SectionRow;

	constructor(private readonly options: ChoiceOptions<T>) {
		this.label = options.label;
		this.depth = options.depth;
		this.parent = options.parent;
	}

	visible(): boolean {
		return this.options.visible?.() ?? true;
	}

	focusable(): boolean {
		return true;
	}

	hasChevron(focused: boolean): boolean {
		return focused && !this.options.readonly?.();
	}

	render(theme: Theme, width: number, focused: boolean): string {
		const current = this.options.options().find((option) => Object.is(option.value, this.options.get()) || JSON.stringify(option.value) === JSON.stringify(this.options.get()));
		const label = current?.label ?? String(this.options.get());
		const note = this.options.note?.();
		const text = this.hasChevron(focused) ? `${label} ${theme.fg("accent", "›")}` : label;
		const styled = this.options.readonly?.() ? theme.fg("dim", text) : text;
		return truncateToWidth(styled + (note ? theme.fg("dim", `  ${note}`) : ""), width, "…");
	}

	tag(theme: Theme): string {
		return this.options.tag?.(theme) ?? "";
	}

	handleKey(data: string, keys: KeybindingsManager): boolean {
		if (this.options.readonly?.()) return false;
		const step = matchesKey(data, "left") ? -1 : matchesKey(data, "right") || matchesKey(data, "space") || data === " " ? 1 : 0;
		if (step === 0) return keys.matches(data, "tui.select.confirm") ? this.cycle(1) : false;
		return this.cycle(step);
	}

	private cycle(step: number): boolean {
		const options = this.options.options();
		if (options.length === 0) return true;
		const at = options.findIndex((option) => JSON.stringify(option.value) === JSON.stringify(this.options.get()));
		const next = options[(at + step + options.length) % options.length];
		if (next) this.options.set(next.value);
		return true;
	}

	reset(): void {
		this.options.reset?.();
	}
}

/** A collapsible group: its children show only while it is open. */
export class SectionRow implements Row {
	expanded = false;
	constructor(
		readonly label: string,
		private readonly summary: (theme: Theme) => string,
		private readonly options: { visible?(): boolean; tag?(theme: Theme): string } = {},
	) {}

	visible(): boolean {
		return this.options.visible?.() ?? true;
	}

	focusable(): boolean {
		return true;
	}

	render(theme: Theme, width: number): string {
		return truncateToWidth(this.summary(theme), width, "…");
	}

	tag(theme: Theme): string {
		return this.options.tag?.(theme) ?? "";
	}

	handleKey(data: string, keys: KeybindingsManager): boolean {
		if (matchesKey(data, "right") || (keys.matches(data, "tui.select.confirm") && !this.expanded)) this.expanded = true;
		else if (matchesKey(data, "left") || keys.matches(data, "tui.select.confirm")) this.expanded = false;
		else return false;
		return true;
	}
}

export interface FormOptions {
	title: string;
	rows: Row[];
	/** Extra keys for the key line, after the field keys. */
	hint?: string;
	/** Read-only view (e.g. built-in provider inspection): hides save/reset hints and ignores ctrl+s. */
	readonly?: boolean;
	/** Save; an error string keeps the form open and shows it. */
	save(): Promise<string | undefined> | string | undefined;
	/** ctrl+t, when the form supports it. */
	test?(): void;
	dirty(): boolean;
	/** A status line above the keys (test result, progress). */
	status?(theme: Theme): string | undefined;
	/** Label of the row that gets focus first (a preset only needs the key). */
	initialFocus?: string;
}

export interface FormHost {
	requestRender(): void;
	readonly terminal: { readonly rows: number };
}

export class FormView implements Component {
	private focus = -1;
	private top = 0;
	private readonly escape = { armed: false };
	private message: { text: string; error: boolean } | undefined;
	private saving = false;
	private closed = false;

	constructor(
		private readonly host: FormHost,
		private readonly theme: Theme,
		private readonly keys: KeybindingsManager,
		private readonly options: FormOptions,
		private readonly done: (saved: boolean) => void,
	) {
		const wanted = options.initialFocus ? this.shown().findIndex((row) => row.label.trim() === options.initialFocus && row.focusable()) : -1;
		if (wanted >= 0) this.setFocus(wanted);
		else this.moveFocus(1);
	}

	private shown(): Row[] {
		return this.options.rows.filter((row) => (row.visible?.() ?? true) && (!row.parent || (row.parent.expanded && (row.parent.visible?.() ?? true))));
	}

	private current(): Row | undefined {
		return this.shown()[this.focus];
	}

	private setFocus(index: number): void {
		const rows = this.shown();
		const before = rows[this.focus];
		const after = rows[index];
		if (before === after) {
			this.focus = index;
			return;
		}
		before?.focus?.(false);
		this.focus = index;
		after?.focus?.(true);
	}

	private moveFocus(direction: 1 | -1): void {
		const rows = this.shown();
		if (rows.length === 0) return;
		let index = this.focus;
		for (let step = 0; step < rows.length; step++) {
			index = (index + direction + rows.length) % rows.length;
			if (rows[index]?.focusable()) {
				this.setFocus(index);
				return;
			}
		}
	}

	/** Keep focus on the same row object after rows appear or disappear. */
	private refocus(row: Row | undefined): void {
		const rows = this.shown();
		const index = row ? rows.indexOf(row) : -1;
		if (index >= 0) this.focus = index;
		else {
			this.focus = Math.min(this.focus, rows.length - 1);
			if (!rows[this.focus]?.focusable()) this.moveFocus(1);
			else rows[this.focus]?.focus?.(true);
		}
	}

	render(width: number): string[] {
		const { theme } = this;
		if (width < 20) return [];
		const inner = width - 4;
		const rows = this.shown();
		const longestLabel = this.options.rows.reduce(
			(max, row) => (row instanceof HeadingRow || row instanceof NoteRow ? max : Math.max(max, visibleWidth(labelOf(row)))),
			0,
		);
		const labelWidth = Math.min(Math.max(MIN_LABEL_WIDTH, Math.min(MAX_LABEL_WIDTH, longestLabel)), Math.max(10, Math.floor(inner / 3)));
		const lines: string[] = [];
		let focusLine = 0;
		rows.forEach((row, index) => {
			const focused = index === this.focus;
			if (focused) focusLine = lines.length;
			if (row instanceof HeadingRow) {
				if (lines.length > 0) lines.push("");
				if (row.label) lines.push(`  ${theme.bold(row.label)}`);
				return;
			}
			if (row instanceof NoteRow) {
				lines.push(`  ${row.render(theme, Math.max(4, inner - 2))}`);
				return;
			}
			const labelText = labelOf(row);
			const error = row.error?.();
			const tag = error ? theme.fg("error", error) : (row.tag?.(theme) ?? "");
			const tagWidth = error ? Math.min(Math.max(TAG_WIDTH, visibleWidth(tag)), Math.floor(inner / 2)) : TAG_WIDTH;
			const prefix = row.hasChevron?.(focused) ? `${theme.fg("accent", "‹")} ` : " ".repeat(CHEVRON_SLOT);
			const valueWidth = Math.max(4, inner - 2 - labelWidth - LABEL_GAP - CHEVRON_SLOT - tagWidth - 1);
			const label = error ? theme.fg("error", fit(labelText, labelWidth)) : focused ? fit(labelText, labelWidth) : theme.fg("muted", fit(labelText, labelWidth));
			const value = fit(row.render(theme, valueWidth, focused), valueWidth);
			const line = `${cursorBar(theme, focused)}${label}${" ".repeat(LABEL_GAP)}${prefix}${value} ${fit(tag, tagWidth)}`;
			lines.push(focused ? onSurface(theme, line, inner) : line);
		});

		const height = Math.max(8, Math.floor(this.host.terminal.rows * 0.8));
		const status = this.saving ? theme.fg("accent", "● working…") : this.message ? theme.fg(this.message.error ? "error" : "success", this.message.text) : this.options.status?.(theme);
		const reserved = 4 + (status ? 1 : 0);
		const viewport = Math.max(3, height - reserved);
		this.top = follow(this.top, focusLine, viewport, lines.length);
		const body = lines.slice(this.top, this.top + viewport);
		if (this.top > 0) body[0] = theme.fg("dim", `  ↑ ${this.top} more`);
		const below = lines.length - this.top - viewport;
		if (below > 0) body[body.length - 1] = theme.fg("dim", `  ↓ ${below} more`);
		if (status) body.push("", status);
		return box(theme, width, this.options.title, ["", ...body], this.hint());
	}

	private hint(): string {
		const { theme } = this;
		if (this.escape.armed) return theme.fg("error", "unsaved changes · esc again to discard · ctrl+s to save");
		if (this.options.readonly) {
			const parts = [this.options.test ? "ctrl+t test" : undefined, this.options.hint, "esc close"];
			return theme.fg("dim", parts.filter(Boolean).join(" · "));
		}
		const parts = ["tab/⇧tab field", "←→ choose", "ctrl+r reset", this.options.test ? "ctrl+t test" : undefined, this.options.hint, "ctrl+s save", "esc cancel"];
		return theme.fg("dim", parts.filter(Boolean).join(" · "));
	}

	handleInput(data: string): void {
		if (this.closed || this.saving) return;
		const kb = this.keys;
		const wasArmed = this.escape.armed;
		this.escape.armed = false;
		if (!kb.matches(data, "tui.select.cancel")) this.message = undefined;

		if (kb.matches(data, "tui.select.cancel")) {
			if (wasArmed || !this.options.dirty()) return this.close(false);
			this.escape.armed = true;
		} else if (matchesKey(data, "ctrl+s")) {
			if (!this.options.readonly) void this.save();
		} else if (matchesKey(data, "ctrl+t") && this.options.test) {
			this.options.test();
		} else if (matchesKey(data, "ctrl+r")) {
			if (!this.options.readonly) {
				const row = this.current();
				row?.reset?.();
				this.refocus(row);
			}
		} else if (matchesKey(data, "tab") || kb.matches(data, "tui.select.down")) {
			this.moveFocus(1);
		} else if (matchesKey(data, "shift+tab") || kb.matches(data, "tui.select.up")) {
			this.moveFocus(-1);
		} else {
			const row = this.current();
			const used = row?.handleKey?.(data, kb) ?? false;
			if (!used && kb.matches(data, "tui.select.confirm")) this.moveFocus(1);
			// A section opening or a reasoning switch can add or remove rows.
			this.refocus(row);
		}
		this.host.requestRender();
	}

	handleMouse(event: TuiMouseEvent): { handled: true } | undefined {
		if (event.type !== "wheel" || !event.wheelDelta) return undefined;
		this.moveFocus(event.wheelDelta > 0 ? 1 : -1);
		this.host.requestRender();
		return { handled: true };
	}

	private async save(): Promise<void> {
		const rows = this.shown();
		for (const row of rows) if (row instanceof TextRow) row.check();
		const bad = rows.findIndex((row) => row.error?.() !== undefined);
		if (bad >= 0) {
			this.setFocus(bad);
			this.message = { text: `fix ${rows[bad]?.label.trim() || "the field"} first`, error: true };
			return;
		}
		this.saving = true;
		this.host.requestRender();
		let error: string | undefined;
		try {
			error = await this.options.save();
		} catch (thrown) {
			error = thrown instanceof Error ? thrown.message : String(thrown);
		}
		this.saving = false;
		if (error) {
			this.message = { text: error, error: true };
			this.host.requestRender();
			return;
		}
		this.close(true);
	}

	/** Show a message from outside (test results). */
	notify(text: string, error: boolean): void {
		this.message = { text, error };
		this.host.requestRender();
	}

	private close(saved: boolean): void {
		if (this.closed) return;
		this.closed = true;
		this.done(saved);
	}

	invalidate(): void {}
}
