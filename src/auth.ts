// Key and header values (DESIGN.md §3.7). pi resolves the strings we register at request time; our own requests
// (discovery) resolve them here with the same rules: `$NAME` / `${NAME}` read the environment, a leading `!`
// runs a command, `$$` and `$!` are a literal `$` and `!`.

import { execSync } from "node:child_process";

import type { Auth } from "./types.js";

/** Placeholder key for providers without auth: pi requires some key to treat the provider as configured. */
export const NO_AUTH_KEY = "pi-provider-no-auth";

/** The apiKey string handed to pi. */
export function toPiApiKey(auth: Auth): string {
	switch (auth.mode) {
		case "none":
			return NO_AUTH_KEY;
		case "literal":
			return escapeLiteral(auth.value);
		case "env":
			return `$${auth.name}`;
		case "command":
			return `!${auth.command}`;
	}
}

/** Escape a literal so pi's template parser returns it unchanged. */
export function escapeLiteral(value: string): string {
	const escaped = value.replace(/\$/g, "$$$$");
	return escaped.startsWith("!") ? `$!${escaped.slice(1)}` : escaped;
}

export type Resolved = { ok: true; value: string | undefined } | { ok: false; error: string };

export function resolveAuth(auth: Auth, env: NodeJS.ProcessEnv = process.env): Resolved {
	switch (auth.mode) {
		case "none":
			return { ok: true, value: undefined };
		case "literal":
			return auth.value ? { ok: true, value: auth.value } : { ok: false, error: "key is empty" };
		case "env": {
			const value = env[auth.name];
			return value ? { ok: true, value } : { ok: false, error: `$${auth.name} is not set` };
		}
		case "command":
			return runCommand(auth.command);
	}
}

/** Resolve a pi config value (header values use pi syntax as typed). */
export function resolveValue(raw: string, env: NodeJS.ProcessEnv = process.env): Resolved {
	if (raw.startsWith("!")) return runCommand(raw.slice(1));
	let out = "";
	let index = 0;
	while (index < raw.length) {
		const dollar = raw.indexOf("$", index);
		if (dollar < 0) {
			out += raw.slice(index);
			break;
		}
		out += raw.slice(index, dollar);
		const next = raw[dollar + 1];
		if (next === "$" || next === "!") {
			out += next;
			index = dollar + 2;
			continue;
		}
		const braced = next === "{" ? raw.slice(dollar + 2).match(/^([A-Za-z_][A-Za-z0-9_]*)\}/) : null;
		const bare = braced ? null : raw.slice(dollar + 1).match(/^[A-Za-z_][A-Za-z0-9_]*/);
		const name = braced?.[1] ?? bare?.[0];
		if (!name) {
			out += "$";
			index = dollar + 1;
			continue;
		}
		const value = env[name];
		if (!value) return { ok: false, error: `$${name} is not set` };
		out += value;
		index = dollar + 1 + (braced ? name.length + 2 : name.length);
	}
	return { ok: true, value: out };
}

function runCommand(command: string): Resolved {
	try {
		const value = execSync(command, { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "pipe"], windowsHide: true }).trim();
		return value ? { ok: true, value } : { ok: false, error: "command printed nothing" };
	} catch (error) {
		const message = error instanceof Error ? error.message.split("\n")[0] : String(error);
		return { ok: false, error: `command failed: ${message}` };
	}
}

/** Short display form; never the whole literal key. */
export function describeAuth(auth: Auth): string {
	switch (auth.mode) {
		case "none":
			return "no key";
		case "literal":
			return maskKey(auth.value);
		case "env":
			return `$${auth.name}`;
		case "command":
			return `!${auth.command}`;
	}
}

export function maskKey(value: string): string {
	if (!value) return "(empty)";
	if (value.length <= 8) return "•".repeat(value.length);
	return `${value.slice(0, 3)}…${value.slice(-4)}`;
}

/** Literal keys pasted from a clipboard often carry stray whitespace; non-Latin-1 characters break fetch headers. */
export function cleanKey(value: string): { value: string; error?: string } {
	const cleaned = value.replace(/[\r\n]/g, "").trim();
	return /[^\x20-\xff]/.test(cleaned) ? { value: cleaned, error: "contains characters that cannot go into an HTTP header" } : { value: cleaned };
}
