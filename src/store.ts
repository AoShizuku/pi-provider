// Files under <agentDir>/pi-provider/ (DESIGN.md §3.1). Writes are atomic (tmp + rename) and mode 0600.
// Config changes go through update(): it re-reads the file first, so a second pi process editing another
// provider in the meantime is not overwritten.

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Cache, Config } from "./types.js";

export const EMPTY_CONFIG: Config = { version: 1, providers: [] };
export const EMPTY_CACHE: Cache = { version: 1, providers: {} };

export interface LoadResult<T> {
	value: T;
	/** The file exists but could not be used; the caller must not overwrite it. */
	error?: string;
}

export class Store {
	readonly configPath: string;
	readonly cachePath: string;
	readonly snapshotPath: string;
	readonly modelsJsonPath: string;
	readonly modelsStorePath: string;

	constructor(readonly dir: string, agentDir?: string) {
		this.configPath = join(dir, "config.json");
		this.cachePath = join(dir, "cache.json");
		this.snapshotPath = join(dir, "models-dev.json");
		const piDir = agentDir ?? dir;
		this.modelsJsonPath = join(piDir, "models.json");
		this.modelsStorePath = join(piDir, "models-store.json");
	}

	loadConfig(): LoadResult<Config> {
		const raw = readJson(this.configPath);
		if (raw.missing) return { value: structuredClone(EMPTY_CONFIG) };
		if (raw.error) return { value: structuredClone(EMPTY_CONFIG), error: raw.error };
		const error = checkConfig(raw.value);
		if (error) return { value: structuredClone(EMPTY_CONFIG), error: `${this.configPath}: ${error}` };
		return { value: raw.value as Config };
	}

	/** Re-read, apply `change`, write. Throws when the file on disk is unusable (never overwrites it). */
	updateConfig(change: (config: Config) => void): Config {
		const current = this.loadConfig();
		if (current.error) throw new Error(current.error);
		change(current.value);
		this.write(this.configPath, current.value);
		return current.value;
	}

	loadCache(): Cache {
		const raw = readJson(this.cachePath);
		const value = raw.value as Cache | undefined;
		// The cache is derived: anything unusable is rebuilt.
		if (!value || value.version !== 1 || typeof value.providers !== "object" || value.providers === null) return structuredClone(EMPTY_CACHE);
		return value;
	}

	saveCache(cache: Cache): void {
		this.write(this.cachePath, cache);
	}

	loadJson<T>(path: string): T | undefined {
		return readJson(path).value as T | undefined;
	}

	write(path: string, value: unknown): void {
		mkdirSync(this.dir, { recursive: true });
		const tmp = `${path}.${process.pid}.tmp`;
		writeFileSync(tmp, `${JSON.stringify(value, null, "\t")}\n`, { encoding: "utf8", mode: 0o600 });
		renameSync(tmp, path);
		try {
			chmodSync(path, 0o600);
		} catch {
			// Windows: mode bits are mostly ignored.
		}
	}
}

function readJson(path: string): { value?: unknown; missing?: boolean; error?: string } {
	if (!existsSync(path)) return { missing: true };
	try {
		return { value: JSON.parse(readFileSync(path, "utf8")) };
	} catch (error) {
		return { error: `${path}: ${error instanceof Error ? error.message : String(error)}` };
	}
}

/** Trust boundary: config.json is hand-editable. Check the shape the code relies on. */
export function checkConfig(value: unknown): string | undefined {
	if (typeof value !== "object" || value === null) return "not an object";
	const config = value as Partial<Config>;
	if (config.version !== 1) return `unsupported version ${String(config.version)}`;
	if (!Array.isArray(config.providers)) return "providers must be an array";
	const seen = new Set<string>();
	for (const [index, provider] of config.providers.entries()) {
		const where = `providers[${index}]`;
		if (typeof provider !== "object" || provider === null) return `${where} is not an object`;
		if (typeof provider.id !== "string" || !provider.id) return `${where}.id is missing`;
		if (seen.has(provider.id)) return `duplicate provider id ${provider.id}`;
		seen.add(provider.id);
		for (const key of ["name", "api", "baseUrl"] as const) {
			if (typeof provider[key] !== "string") return `${where}.${key} must be a string`;
		}
		if (typeof provider.auth !== "object" || provider.auth === null || typeof provider.auth.mode !== "string") return `${where}.auth is invalid`;
		if (typeof provider.discovery !== "object" || provider.discovery === null) return `${where}.discovery is invalid`;
		if (!Array.isArray(provider.models)) return `${where}.models must be an array`;
		for (const [modelIndex, model] of provider.models.entries()) {
			if (typeof model !== "object" || model === null || typeof model.id !== "string" || !model.id) return `${where}.models[${modelIndex}].id is missing`;
			if (typeof model.patch !== "object" || model.patch === null) model.patch = {};
			if (typeof model.visible !== "boolean") model.visible = true;
		}
	}
	return undefined;
}
