// Provider form (docs/ui.md §3): name, id, protocol, base URL, auth, headers, discovery, compatibility.

import type { Theme } from "@earendil-works/pi-coding-agent";

import { cleanKey, resolveAuth } from "../auth.js";
import type { BuiltinProviderView, Controller, ProviderFields } from "../controller.js";
import { type Auth, KNOWN_APIS } from "../types.js";
import { ChoiceRow, type FormOptions, HeadingRow, NoteRow, type Row, SectionRow, TextRow } from "./form.js";

export const ID_PATTERN = /^[a-z][a-z0-9._-]{0,63}$/;

export function slugify(name: string): string {
	const slug = name
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^[^a-z]+/, "")
		.replace(/-+$/, "")
		.slice(0, 64);
	return slug || "provider";
}

/** A free id: `base`, else `base-2`, `base-3`, … */
export function freeId(base: string, taken: ReadonlySet<string>): string {
	if (!taken.has(base)) return base;
	for (let n = 2; ; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
}

type CompatValue = string | boolean | undefined;
interface CompatField {
	key: string;
	label: string;
	values: readonly CompatValue[];
}

const YES_NO: readonly CompatValue[] = [undefined, true, false];

/** The few compat switches worth a field per protocol; everything else goes in the JSON row (docs/ui.md §3.4). */
const COMMON_COMPAT: Record<string, readonly CompatField[]> = {
	"openai-completions": [
		{
			key: "thinkingFormat",
			label: "Thinking format",
			values: [undefined, "openai", "openrouter", "deepseek", "together", "baseten", "zai", "qwen", "chat-template", "qwen-chat-template", "string-thinking", "ant-ling"],
		},
		{ key: "supportsDeveloperRole", label: "Developer role", values: YES_NO },
		{ key: "supportsReasoningEffort", label: "Reasoning effort", values: YES_NO },
		{ key: "maxTokensField", label: "Max tokens field", values: [undefined, "max_tokens", "max_completion_tokens"] },
		{ key: "supportsUsageInStreaming", label: "Stream usage", values: YES_NO },
		{ key: "requiresReasoningContentOnAssistantMessages", label: "Replay reasoning", values: YES_NO },
	],
	"openai-responses": [
		{ key: "supportsDeveloperRole", label: "Developer role", values: YES_NO },
		{ key: "supportsMaxOutputTokens", label: "Max output field", values: YES_NO },
		{ key: "promptCacheKeyMode", label: "Prompt cache key", values: [undefined, "auto", "enabled", "disabled"] },
	],
	"anthropic-messages": [
		{ key: "supportsCacheControlOnTools", label: "Cache on tools", values: YES_NO },
		{ key: "supportsEagerToolInputStreaming", label: "Eager tool input", values: YES_NO },
		{ key: "forceAdaptiveThinking", label: "Adaptive thinking", values: YES_NO },
		{ key: "supportsTemperature", label: "Temperature", values: YES_NO },
	],
};

function compatLabel(value: CompatValue): string {
	return value === undefined ? "auto" : value === true ? "yes" : value === false ? "no" : value;
}

export interface ProviderFormResult {
	fields: ProviderFields;
	/** Manual discovery on a new provider: the ids typed in the form. */
	manualIds: string[];
}

export function parseIds(text: string): string[] {
	return [...new Set(text.split(/[\s,]+/).map((id) => id.trim()).filter(Boolean))];
}

export function providerForm(
	controller: Controller,
	initial: ProviderFields,
	mode: "create" | "edit",
	save: (result: ProviderFormResult) => Promise<string | undefined> | string | undefined,
): FormOptions {
	const draft: ProviderFields = structuredClone(initial);
	const start = JSON.stringify(draft);
	const reserved = controller.reservedIds();
	const taken = new Set(controller.config.providers.map((entry) => entry.id));
	let idTouched = mode === "edit";
	let manualText = "";
	// One remembered value per auth mode, so switching modes back and forth loses nothing.
	const authText: Record<Exclude<Auth["mode"], "none">, string> = { literal: "", env: "", command: "" };
	if (draft.auth.mode === "literal") authText.literal = draft.auth.value;
	if (draft.auth.mode === "env") authText.env = draft.auth.name;
	if (draft.auth.mode === "command") authText.command = draft.auth.command;
	const setAuth = (mode: Auth["mode"]) => {
		draft.auth =
			mode === "none"
				? { mode }
				: mode === "literal"
					? { mode, value: authText.literal }
					: mode === "env"
						? { mode, name: authText.env }
						: { mode, command: authText.command };
	};

	const checkId = (text: string): string | undefined => {
		if (!ID_PATTERN.test(text)) return "a-z 0-9 . _ -, letter first";
		if (reserved.has(text)) return "pi has this provider";
		if (taken.has(text)) return "already exists";
		return undefined;
	};
	const apis = [...new Set<string>([...KNOWN_APIS, ...controller.knownApis(), draft.api])];
	const rows: Row[] = [
		new TextRow({
			label: "Name",
			get: () => draft.name,
			validate: required,
			set: (text) => {
				draft.name = text;
				if (!idTouched) draft.id = freeId(slugify(text), new Set([...taken, ...reserved]));
				return required(text);
			},
		}),
		new TextRow({
			label: "ID",
			get: () => draft.id,
			readonly: () => mode === "edit",
			validate: checkId,
			set: (text) => {
				idTouched = true;
				draft.id = text;
				return checkId(text);
			},
		}),
		new ChoiceRow<string>({
			label: "Protocol",
			options: () => apis.map((api) => ({ value: api, label: api })),
			get: () => draft.api,
			set: (value) => {
				draft.api = value;
			},
		}),
		new TextRow({
			label: "Base URL",
			get: () => draft.baseUrl,
			placeholder: "https://api.example.com/v1",
			validate: (text) => checkUrl(text.trim()),
			set: (text) => {
				draft.baseUrl = text.trim();
				return checkUrl(draft.baseUrl);
			},
			note: () => (/^http:\/\//.test(draft.baseUrl) && !/^http:\/\/(localhost|127\.|\[::1\])/.test(draft.baseUrl) ? "key goes out in plain text" : undefined),
		}),
		new ChoiceRow<Auth["mode"]>({
			label: "Auth",
			options: () => [
				{ value: "literal", label: "key" },
				{ value: "env", label: "env var" },
				{ value: "command", label: "command" },
				{ value: "none", label: "none" },
			],
			get: () => draft.auth.mode,
			set: setAuth,
		}),
		new TextRow({
			label: "Key",
			depth: 1,
			secret: true,
			visible: () => draft.auth.mode === "literal",
			get: () => authText.literal,
			validate: (text) => cleanKey(text).error ?? required(text),
			set: (text) => {
				const { value, error } = cleanKey(text);
				authText.literal = value;
				setAuth("literal");
				return error ?? (value ? undefined : "required");
			},
			tag: (theme) => authTag(theme, draft.auth),
		}),
		new TextRow({
			label: "Env var",
			depth: 1,
			visible: () => draft.auth.mode === "env",
			placeholder: "RELAY_API_KEY",
			get: () => authText.env,
			validate: (text) => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(text) ? undefined : "an env var name"),
			set: (text) => {
				authText.env = text.trim().replace(/^\$\{?|\}$/g, "");
				setAuth("env");
				return /^[A-Za-z_][A-Za-z0-9_]*$/.test(authText.env) ? undefined : "an env var name";
			},
			tag: (theme) => authTag(theme, draft.auth),
		}),
		new TextRow({
			label: "Command",
			depth: 1,
			visible: () => draft.auth.mode === "command",
			placeholder: "op read op://vault/relay/key",
			get: () => authText.command,
			validate: required,
			set: (text) => {
				authText.command = text.trim();
				setAuth("command");
				return authText.command ? undefined : "required";
			},
			tag: (theme) => theme.fg("dim", "runs per request"),
		}),
		new ChoiceRow<boolean>({
			label: "Bearer header",
			options: () => [
				{ value: false, label: "protocol default" },
				{ value: true, label: "always send Authorization: Bearer" },
			],
			get: () => draft.bearer ?? false,
			set: (value) => {
				draft.bearer = value || undefined;
			},
		}),
		jsonRow("Headers", () => draft.headers, (value) => {
			draft.headers = value as Record<string, string> | undefined;
		}, (value) => (Object.values(value).every((item) => typeof item === "string") ? undefined : "values must be strings")),
		new ChoiceRow<"endpoint" | "manual">({
			label: "Discovery",
			options: () => [
				{ value: "endpoint", label: "GET /models" },
				{ value: "manual", label: "manual ids" },
			],
			get: () => draft.discovery.mode,
			set: (value) => {
				draft.discovery = value === "endpoint" ? { mode: "endpoint" } : { mode: "manual" };
			},
		}),
		new TextRow({
			label: "Models path",
			depth: 1,
			visible: () => draft.discovery.mode === "endpoint",
			placeholder: "auto: /models, then /v1/models",
			get: () => (draft.discovery.mode === "endpoint" ? (draft.discovery.path ?? "") : ""),
			set: (text) => {
				draft.discovery = { mode: "endpoint", path: text.trim() || undefined };
				return undefined;
			},
		}),
		new TextRow({
			label: "Model IDs",
			depth: 1,
			visible: () => mode === "create" && draft.discovery.mode === "manual",
			placeholder: "id-one id-two (spaces or commas)",
			get: () => manualText,
			validate: (text) => (parseIds(text).length > 0 ? undefined : "at least one id"),
			set: (text) => {
				manualText = text;
				return parseIds(text).length > 0 ? undefined : "at least one id";
			},
		}),
		new ChoiceRow<boolean>({
			label: "Enabled",
			visible: () => mode === "edit",
			options: () => [
				{ value: true, label: "yes" },
				{ value: false, label: "no (not registered)" },
			],
			get: () => draft.enabled,
			set: (value) => {
				draft.enabled = value;
			},
		}),
	];

	const compat = new SectionRow("Compatibility", (theme) => {
		const count = Object.keys(draft.compat ?? {}).length;
		return theme.fg("dim", `${draft.api} · ${count === 0 ? "all auto" : `${count} set`}`);
	});
	rows.push(new HeadingRow("Advanced"), compat);
	const setCompat = (key: string, value: unknown) => {
		const next = { ...draft.compat };
		if (value === undefined) delete next[key];
		else next[key] = value;
		draft.compat = Object.keys(next).length > 0 ? next : undefined;
	};
	const commonKeys = () => new Set((COMMON_COMPAT[draft.api] ?? []).map((field) => field.key));
	for (const [api, fields] of Object.entries(COMMON_COMPAT)) {
		for (const field of fields) {
			rows.push(
				new ChoiceRow<CompatValue>({
					label: field.label,
					depth: 1,
					parent: compat,
					visible: () => draft.api === api,
					options: () => field.values.map((value) => ({ value, label: compatLabel(value) })),
					get: () => draft.compat?.[field.key] as CompatValue,
					set: (value) => setCompat(field.key, value),
					reset: () => setCompat(field.key, undefined),
				}),
			);
		}
	}
	rows.push(
		jsonRow(
			"More (JSON)",
			() => {
				const common = commonKeys();
				const rest = Object.fromEntries(Object.entries(draft.compat ?? {}).filter(([key]) => !common.has(key)));
				return Object.keys(rest).length > 0 ? rest : undefined;
			},
			(value) => {
				const common = commonKeys();
				const kept = Object.fromEntries(Object.entries(draft.compat ?? {}).filter(([key]) => common.has(key)));
				const next = { ...kept, ...(value ?? {}) };
				draft.compat = Object.keys(next).length > 0 ? next : undefined;
			},
			undefined,
			{ depth: 1, parent: compat },
		),
	);

	return {
		title: mode === "create" ? `Add provider${draft.name ? ` · ${draft.name}` : ""}` : `Edit provider · ${initial.id}`,
		rows,
		hint: mode === "create" ? "ctrl+s next: fetch models" : undefined,
		dirty: () => JSON.stringify(draft) !== start || manualText !== "",
		save: () => {
			if (mode === "create" && draft.discovery.mode === "manual" && parseIds(manualText).length === 0) return "enter at least one model id";
			if (!draft.baseUrl) return "base URL is required";
			return save({ fields: structuredClone(draft), manualIds: parseIds(manualText) });
		},
	};
}

/** Read-only inspection view for a pi built-in provider (docs/ui.md §3.5). */
export function builtinProviderForm(controller: Controller, view: BuiltinProviderView): FormOptions {
	const ro = (label: string, value: string, tag?: (theme: Theme) => string): TextRow =>
		new TextRow({ label, get: () => value, readonly: () => true, tag: tag ?? (() => "") });
	const rows: Row[] = [
		new NoteRow((theme) => theme.fg("dim", "Built-in provider from pi catalog. Edit models in Models tab; configure auth with /login.")),
		ro("Name", view.name),
		ro("ID", view.id),
		ro("Protocol", view.apis.join(", ") || "—"),
		ro("Base URL", view.baseUrl ?? "—"),
		ro("Auth", view.authLabel, (theme) => (view.auth.configured ? theme.fg("success", "configured") : theme.fg("dim", "not set"))),
		ro("Models", `${view.models.length}${view.overrideCount > 0 ? ` (${view.overrideCount} overridden in models.json)` : ""}`),
	];
	const mj = view.modelsJson;
	if (mj && (mj.baseUrl || mj.headers || mj.compat || mj.apiKey)) {
		rows.push(new HeadingRow("models.json (hand-written, read-only)"));
		if (mj.baseUrl) rows.push(ro("Base URL", mj.baseUrl));
		if (mj.apiKey) rows.push(ro("API key", mj.apiKey.startsWith("$") || mj.apiKey.startsWith("!") ? mj.apiKey : "••••"));
		if (mj.headers) rows.push(ro("Headers", `${Object.keys(mj.headers).length} set`));
		if (mj.compat) rows.push(ro("Compat", `${Object.keys(mj.compat).length} set`));
	}
	return {
		title: `Provider · ${view.id} (built-in)`,
		rows,
		readonly: true,
		dirty: () => false,
		status: (theme) => {
			if (controller.busy.has(view.id)) return theme.fg("accent", `● testing ${view.id}…`);
			const result = controller.cache.providers[view.id]?.test;
			if (!result) return undefined;
			return result.ok ? theme.fg("success", `✓ test ok (${result.model ?? ""}) · ${result.ms ?? 0}ms`) : theme.fg("error", `✗ ${result.message ?? "failed"}`);
		},
		test: () => void controller.test(view.id),
		save: () => undefined,
	};
}

function required(text: string): string | undefined {
	return text.trim() ? undefined : "required";
}

function checkUrl(text: string): string | undefined {
	if (!text) return "required";
	try {
		const url = new URL(text);
		return url.protocol === "http:" || url.protocol === "https:" ? undefined : "http(s) only";
	} catch {
		return "not a URL";
	}
}

function authTag(theme: Theme, auth: Auth): string {
	if (auth.mode === "command" || auth.mode === "none") return "";
	const resolved = resolveAuth(auth);
	return resolved.ok ? theme.fg("success", "resolved ✓") : theme.fg("warning", resolved.error);
}

/** A one-line JSON object field. Empty text clears it. */
export function jsonRow(
	label: string,
	get: () => Record<string, unknown> | undefined,
	set: (value: Record<string, unknown> | undefined) => void,
	check?: (value: Record<string, unknown>) => string | undefined,
	place: { depth?: number; parent?: SectionRow; visible?(): boolean } = {},
): TextRow {
	return new TextRow({
		label,
		depth: place.depth,
		parent: place.parent,
		visible: place.visible,
		placeholder: '{"key": "value"}',
		get: () => {
			const value = get();
			return value && Object.keys(value).length > 0 ? JSON.stringify(value) : "";
		},
		set: (text) => {
			if (!text.trim()) {
				set(undefined);
				return undefined;
			}
			let parsed: unknown;
			try {
				parsed = JSON.parse(text);
			} catch {
				return "not valid JSON";
			}
			if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return "a JSON object";
			const problem = check?.(parsed as Record<string, unknown>);
			if (problem) return problem;
			set(parsed as Record<string, unknown>);
			return undefined;
		},
		reset: () => set(undefined),
	});
}
