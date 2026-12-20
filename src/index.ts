// pi-provider: manage custom providers (config.json via pi.registerProvider) and built-in provider model
// overrides (models.json modelOverrides) side by side in one panel (DESIGN.md).

import { join } from "node:path";

import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";

import { Controller, type SessionLike } from "./controller.js";
import { formatDoctorReport, runDoctor } from "./doctor.js";
import { formatExport, writeExportFile } from "./export.js";
import { createSettingsProvider } from "./settings.js";
import { exposeSettings } from "./shizuku-settings.js";
import { Store } from "./store.js";
import { openPanel } from "./ui/open.js";
import { describeProviders } from "./ui/panel.js";

const SUBCOMMANDS = ["models", "add", "refresh", "test", "doctor", "export"] as const;

export default function piProvider(pi: ExtensionAPI): void {
	const agentDir = getAgentDir();
	const store = new Store(join(agentDir, "pi-provider"), agentDir);
	const controller = new Controller(store, pi);
	exposeSettings(
		pi,
		createSettingsProvider(() => ({
			config: controller.config,
			loadError: controller.loadError,
			configPath: store.configPath,
			builtinOverrides: controller.builtinOverrideCount(),
			modelsJsonError: controller.modelsJson.error,
		})),
	);
	// At load time, from config + cached metadata: custom providers are there for startup model selection.
	controller.registerAll();

	const attach = (ctx: ExtensionContext) => controller.attach(ctx as unknown as SessionLike);
	pi.on("session_start", (_event, ctx) => attach(ctx));
	pi.on("session_shutdown", () => controller.detach());

	pi.registerCommand("provider", {
		description: "Manage custom providers and built-in model overrides: /provider [models|add|refresh <id>|test [id]|doctor|export [path]]",
		getArgumentCompletions: (prefix: string) => {
			const [first = "", second] = prefix.split(/\s+/);
			if (second !== undefined && (first === "refresh" || first === "test")) {
				const ids = [
					...controller.config.providers.map((entry) => entry.id),
					...controller.builtinProviders(false).map((view) => view.id),
				];
				return ids.filter((id) => id.startsWith(second)).map((id) => ({ value: `${first} ${id}`, label: id }));
			}
			return SUBCOMMANDS.filter((name) => name.startsWith(first)).map((name) => ({ value: name, label: name }));
		},
		handler: async (args, ctx) => {
			attach(ctx);
			const trimmed = args.trim();
			const space = trimmed.indexOf(" ");
			const sub = space < 0 ? trimmed : trimmed.slice(0, space);
			const rest = space < 0 ? "" : trimmed.slice(space + 1).trim();

			if (sub === "doctor") {
				const { text, severity } = formatDoctorReport(runDoctor(controller));
				return ctx.ui.notify(text, severity);
			}
			if (sub === "export") {
				if (rest) {
					try {
						const abs = writeExportFile(controller, rest, ctx.cwd);
						return ctx.ui.notify(`Exported redacted models.json to ${abs}`, "info");
					} catch (error) {
						return ctx.ui.notify(`Export failed: ${error instanceof Error ? error.message : String(error)}`, "error");
					}
				}
				return ctx.ui.notify(formatExport(controller), "info");
			}
			if (sub === "test") {
				const ids = rest
					? [rest]
					: [
							...controller.config.providers.filter((entry) => entry.enabled).map((entry) => entry.id),
							...controller.builtinProviders(false).filter((view) => view.auth.configured).map((view) => view.id),
						];
				if (ids.length === 0) return ctx.ui.notify("No providers to test.", "info");
				const results = await Promise.all(ids.map(async (providerId) => [providerId, await controller.test(providerId)] as const));
				const text = results
					.map(([providerId, result]) => `${result.ok ? "✓" : "✗"} ${providerId}${result.model ? `/${result.model}` : ""}${result.ok ? ` ${result.ms ?? 0}ms` : ` ${result.message ?? ""}`}`)
					.join("\n");
				return ctx.ui.notify(text, results.every(([, result]) => result.ok) ? "info" : "warning");
			}
			if (sub === "refresh" && rest && !controller.provider(rest) && controller.builtinProvider(rest)) {
				const result = await controller.refreshBuiltin(rest);
				return ctx.ui.notify(result.ok ? `✓ Refreshed ${rest} catalog.` : `✗ ${rest}: ${result.error ?? "refresh failed"}`, result.ok ? "info" : "warning");
			}
			if (ctx.mode !== "tui") return ctx.ui.notify(describeProviders(controller), "info");
			if (sub === "refresh" && (!rest || !controller.provider(rest))) {
				return ctx.ui.notify(rest ? `No provider ${rest}.` : "Usage: /provider refresh <id>", "warning");
			}
			await openPanel(ctx, controller, {
				tab: sub === "models" ? "models" : "providers",
				start: sub === "add" ? { action: "add" } : sub === "refresh" && rest ? { action: "refresh", id: rest } : undefined,
			});
		},
	});
}
