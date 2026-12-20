import { describe, expect, it } from "vitest";

import { createSettingsProvider, providerSummary } from "./settings.js";
import type { Config, ProviderEntry } from "./types.js";

function entry(id: string, enabled: boolean, visible: number, hidden = 0): ProviderEntry {
	const models = [
		...Array.from({ length: visible }, (_, index) => ({ id: `v${index}`, visible: true })),
		...Array.from({ length: hidden }, (_, index) => ({ id: `h${index}`, visible: false })),
	].map((model) => ({ ...model, origin: "manual" as const, patch: {} }));
	return { id, name: id, api: "openai-completions", baseUrl: "http://x", auth: { mode: "none" }, discovery: { mode: "manual" }, enabled, models };
}

describe("settings provider", () => {
	it("points at /provider and summarises the providers", () => {
		let config: Config = { version: 1, providers: [] };
		let loadError: string | undefined;
		const provider = createSettingsProvider(() => ({ config, loadError, configPath: "/agent/pi-provider/config.json" }));
		expect(provider.file).toBe("/agent/pi-provider/config.json");
		expect(provider.items()).toMatchObject([
			{ id: "panel", kind: "command", command: "/provider" },
			{ id: "providers", kind: "info", value: "none" },
		]);

		config = { version: 1, providers: [entry("a", true, 2, 1), entry("b", false, 5)] };
		expect(provider.items()[1]).toMatchObject({ value: "1/2 enabled · 2 visible models" });
		expect(providerSummary({ config, loadError, configPath: "", builtinOverrides: 8 })).toBe("1/2 enabled · 2 visible models · 8 built-in overrides");
		expect(providerSummary({ config: { version: 1, providers: [] }, loadError, configPath: "", builtinOverrides: 1 })).toBe("1 built-in override");

		loadError = "bad json";
		expect(providerSummary({ config, loadError, configPath: "" })).toBe("config unusable: bad json");
	});
});
