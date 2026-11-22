// The pi-provider page of the /shizuku settings panel. Providers are data with their own panel: the page points
// at /provider and summarises what is configured, read live from the controller.

import type { SettingItem, SettingsProvider } from "./shizuku-settings.js";
import type { Config } from "./types.js";

export interface ProviderFacts {
	config: Config;
	loadError: string | undefined;
	configPath: string;
}

export function providerSummary(facts: ProviderFacts): string {
	if (facts.loadError) return `config unusable: ${facts.loadError}`;
	const providers = facts.config.providers;
	if (providers.length === 0) return "none";
	const enabled = providers.filter((entry) => entry.enabled);
	const models = enabled.reduce((sum, entry) => sum + entry.models.filter((model) => model.visible).length, 0);
	return `${enabled.length}/${providers.length} enabled · ${models} visible models`;
}

export function createSettingsProvider(facts: () => ProviderFacts): SettingsProvider {
	return {
		id: "pi-provider",
		title: "pi-provider",
		description: "Custom providers and models",
		file: facts().configPath,
		items(): SettingItem[] {
			return [
				{
					id: "panel",
					kind: "command",
					label: "Provider panel",
					description: "Add, edit, refresh and test custom providers and their models.",
					command: "/provider",
				},
				{
					id: "providers",
					kind: "info",
					label: "Providers",
					description: "Custom providers registered through pi.registerProvider; models.json is never touched.",
					value: providerSummary(facts()),
				},
			];
		},
		set: (id) => ({ ok: false, error: `${id} is read-only` }),
	};
}
