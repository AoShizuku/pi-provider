// Shared drawing helpers. Same design language as /background and /agents (docs/ui.md §0): selection rows carry
// an accent bar plus the theme's selection surface; destructive keys need a second press; overlays are boxes.

import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { decodeKittyPrintable, Input, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

import type { Origin } from "../resolve.js";

export const OVERLAY_OPTIONS = { width: "90%", maxHeight: "80%", anchor: "center" } as const;

/**
 * Put a row on the selection surface. Truncation leaves a full reset inside the row, and that reset would drop
 * the background for everything after it, so the background is re-applied after each one.
 */
export function onSurface(theme: Theme, content: string, width: number, armed = false): string {
	const surface = armed ? "toolErrorBg" : "selectedBg";
	const band = theme.getBgAnsi(surface);
	return theme.bg(surface, fit(content, width).replace(/\x1b\[0m/g, `\x1b[0m${band}`));
}

/** Cut to the width and pad, so a row's surface reaches the right edge. */
export function fit(content: string, width: number): string {
	const cut = truncateToWidth(content, Math.max(0, width), "…");
	return cut + " ".repeat(Math.max(0, width - visibleWidth(cut)));
}

/**
 * A titled rule, `─ left ───── right ─`, the full width (design_style.md §4.1): a bottom panel's top edge, and
 * the same shape for a divider inside a panel. Labels come in already colored; only the rule is painted here.
 * When the row is narrow the fill shrinks to one `─` first, then each right label is tried in turn (full form,
 * then shorter ones) and finally dropped, and last the left label is cut with `…`. The leading `─ ` and the
 * closing `─` always stay.
 */
export function titledRule(
	width: number,
	paint: (rule: string) => string,
	left: string,
	right: string | readonly string[] = [],
): string {
	const rule = (count: number) => paint("─".repeat(count));
	if (width < 4) return rule(Math.max(0, width));
	const leftWidth = visibleWidth(left);
	for (const label of typeof right === "string" ? [right] : right) {
		// `─ ` left ` ` fill ` ` right ` ─`
		const fill = width - leftWidth - visibleWidth(label) - 6;
		if (label && fill >= 1) return `${rule(1)} ${left} ${rule(fill)} ${label} ${rule(1)}`;
	}
	const shown = leftWidth <= width - 4 ? left : truncateToWidth(left, width - 4, "…");
	return `${rule(1)} ${shown} ${rule(width - 3 - visibleWidth(shown))}`;
}

/** Pad or cut plain text to a column. */
export function col(text: string, width: number, align: "left" | "right" = "left"): string {
	const cut = truncateToWidth(text, width, "…");
	const pad = " ".repeat(Math.max(0, width - visibleWidth(cut)));
	return align === "left" ? cut + pad : pad + cut;
}

export function cursorBar(theme: Theme, selected: boolean, armed = false): string {
	return selected ? theme.fg(armed ? "error" : "accent", "▎ ") : "  ";
}

/** A rounded box around `body`, with a title on the top border and the key line at the bottom. */
export function box(theme: Theme, width: number, title: string, body: readonly string[], hint: string, right = ""): string[] {
	const border = (text: string) => theme.fg("dim", text);
	const inner = Math.max(1, width - 4);
	const titleText = truncateToWidth(theme.bold(` ${title} `), Math.max(4, width - 6), "…");
	const rightText = right ? ` ${right} ` : "";
	const fill = Math.max(1, width - 3 - visibleWidth(titleText) - visibleWidth(rightText) - 1);
	const top = `${border("╭─")}${titleText}${border("─".repeat(fill))}${theme.fg("dim", rightText)}${border("─╮")}`;
	const row = (text: string) => `${border("│")} ${fit(text, inner)} ${border("│")}`;
	return [truncateToWidth(top, width, ""), ...body.map(row), row(hint), border(`╰${"─".repeat(Math.max(0, width - 2))}╯`)];
}

/** A single printable character typed (plain or Kitty CSI-u), or undefined for control keys. */
export function printable(data: string): string | undefined {
	const kitty = decodeKittyPrintable(data);
	if (kitty !== undefined) return kitty;
	if (data.length === 0 || data.startsWith("\x1b")) return undefined;
	// A plain character, possibly one multi-unit grapheme.
	return [...data].every((char) => char >= " " && char !== "\x7f") ? data : undefined;
}

export function isPasteStart(data: string): boolean {
	return data.includes("\x1b[200~");
}

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

/** The text of a bracketed paste, or undefined when `data` is not one. */
export function pasted(data: string): string | undefined {
	const start = data.indexOf(PASTE_START);
	if (start < 0) return undefined;
	const end = data.indexOf(PASTE_END, start);
	return data.slice(start + PASTE_START.length, end < 0 ? undefined : end);
}

/** A pi-tui Input with the cursor placed at the end of `value`. */
export function inputWith(value: string): Input {
	const input = new Input();
	input.setValue(value);
	(input as unknown as { cursor: number }).cursor = value.length;
	return input;
}

/** Two-press confirmation (x x, esc esc), bound to a key, never to a row index. */
export class Confirm {
	private armed: string | undefined;

	isArmed(key: string | undefined): boolean {
		return key !== undefined && this.armed === key;
	}

	/** True: confirmed now. False: armed, waiting for the second press. */
	press(key: string): boolean {
		if (this.armed === key) {
			this.armed = undefined;
			return true;
		}
		this.armed = key;
		return false;
	}

	cancel(): boolean {
		if (this.armed === undefined) return false;
		this.armed = undefined;
		return true;
	}
}

export const ORIGIN_TAG: Record<Origin, { text: string; color: ThemeColor }> = {
	default: { text: "default", color: "warning" },
	pi: { text: "pi", color: "dim" },
	"models.dev": { text: "models.dev", color: "dim" },
	edited: { text: "• edited", color: "accent" },
	"models.json": { text: "• models.json", color: "warning" },
};

export function originTag(theme: Theme, origin: Origin): string {
	const tag = ORIGIN_TAG[origin];
	return theme.fg(tag.color, tag.text);
}

export function inputLabel(input: readonly string[]): string {
	return input.includes("image") ? "text+img" : "text";
}

/** Keep `selected` inside a window of `viewport` rows starting at `top`. */
export function follow(top: number, selected: number, viewport: number, total: number): number {
	let next = Math.min(top, Math.max(0, total - viewport));
	if (selected < next) next = selected;
	if (selected >= next + viewport) next = selected - viewport + 1;
	return Math.max(0, next);
}
