// The pi-provider page of the /shizuku settings panel. Providers are data with their own panel: the page points
// at /provider and summarises what is configured, read live from the controller.

import type { SettingItem, SettingsProvider } from "./shizuku-settings.js";
import type { Config } from "./types.js";

export interface ProviderFacts {
	config: Config;
	loadError: string | undefined;
	configPath: string;
	builtinOverrides?: number;
	modelsJsonError?: string;
}

export function providerSummary(facts: ProviderFacts): string {
	if (facts.loadError) return `config unusable: ${facts.loadError}`;
	const providers = facts.config.providers;
	const parts: string[] = [];
	if (providers.length > 0) {
		const enabled = providers.filter((entry) => entry.enabled);
		const models = enabled.reduce((sum, entry) => sum + entry.models.filter((model) => model.visible).length, 0);
		parts.push(`${enabled.length}/${providers.length} enabled · ${models} visible models`);
	}
	if (facts.modelsJsonError) {
		parts.push(`models.json error`);
	} else if (facts.builtinOverrides && facts.builtinOverrides > 0) {
		parts.push(`${facts.builtinOverrides} built-in override${facts.builtinOverrides === 1 ? "" : "s"}`);
	}
	return parts.length > 0 ? parts.join(" · ") : "none";
}

export function createSettingsProvider(facts: () => ProviderFacts): SettingsProvider {
	return {
		id: "pi-provider",
		title: "pi-provider",
		description: "Custom providers and built-in model overrides",
		file: facts().configPath,
		items(): SettingItem[] {
			return [
				{
					id: "panel",
					kind: "command",
					label: "Provider panel",
					description: "Add, edit, refresh and test custom providers, and override built-in model parameters.",
					command: "/provider",
				},
				{
					id: "providers",
					kind: "info",
					label: "Providers",
					description: "Custom providers via pi.registerProvider; built-in overrides via models.json modelOverrides.",
					value: providerSummary(facts()),
				},
			];
		},
		set: (id) => ({ ok: false, error: `${id} is read-only` }),
	};
}
