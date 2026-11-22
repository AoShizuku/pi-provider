// pi-provider: manage custom providers and models from a panel (DESIGN.md). Providers are registered with
// pi.registerProvider from <agentDir>/pi-provider/; models.json is never touched.

import { join } from "node:path";

import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";

import { Controller, type SessionLike } from "./controller.js";
import { createSettingsProvider } from "./settings.js";
import { exposeSettings } from "./shizuku-settings.js";
import { Store } from "./store.js";
import { openPanel } from "./ui/open.js";
import { describeProviders } from "./ui/panel.js";

const SUBCOMMANDS = ["models", "add", "refresh", "test"] as const;

export default function piProvider(pi: ExtensionAPI): void {
	const store = new Store(join(getAgentDir(), "pi-provider"));
	const controller = new Controller(store, pi);
	exposeSettings(pi, createSettingsProvider(() => ({ config: controller.config, loadError: controller.loadError, configPath: store.configPath })));
	// At load time, from config + cached metadata: providers are there for startup model selection.
	controller.registerAll();

	const attach = (ctx: ExtensionContext) => controller.attach(ctx as unknown as SessionLike);
	pi.on("session_start", (_event, ctx) => attach(ctx));
	pi.on("session_shutdown", () => controller.detach());

	pi.registerCommand("provider", {
		description: "Manage custom providers and models: /provider [models|add|refresh <id>|test [id]]",
		getArgumentCompletions: (prefix: string) => {
			const [first = "", second] = prefix.split(/\s+/);
			if (second !== undefined && (first === "refresh" || first === "test")) {
				return controller.config.providers.filter((entry) => entry.id.startsWith(second)).map((entry) => ({ value: `${first} ${entry.id}`, label: entry.id }));
			}
			return SUBCOMMANDS.filter((name) => name.startsWith(first)).map((name) => ({ value: name, label: name }));
		},
		handler: async (args, ctx) => {
			attach(ctx);
			const [sub = "", id] = args.trim().split(/\s+/);
			if (sub === "test") {
				const ids = id ? [id] : controller.config.providers.filter((entry) => entry.enabled).map((entry) => entry.id);
				if (ids.length === 0) return ctx.ui.notify("No providers to test.", "info");
				const results = await Promise.all(ids.map(async (providerId) => [providerId, await controller.test(providerId)] as const));
				const text = results.map(([providerId, result]) => `${result.ok ? "✓" : "✗"} ${providerId}${result.model ? `/${result.model}` : ""}${result.ok ? ` ${result.ms ?? 0}ms` : ` ${result.message ?? ""}`}`).join("\n");
				return ctx.ui.notify(text, results.every(([, result]) => result.ok) ? "info" : "warning");
			}
			if (ctx.mode !== "tui") return ctx.ui.notify(describeProviders(controller), "info");
			if (sub === "refresh" && (!id || !controller.provider(id))) return ctx.ui.notify(id ? `No provider ${id}.` : "Usage: /provider refresh <id>", "warning");
			await openPanel(ctx, controller, {
				tab: sub === "models" ? "models" : "providers",
				start: sub === "add" ? { action: "add" } : sub === "refresh" && id ? { action: "refresh", id } : undefined,
			});
		},
	});
}
