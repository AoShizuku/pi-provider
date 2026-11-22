// Metadata matching (DESIGN.md §3.3). Two sources: pi's built-in catalog and the models.dev snapshot.
// Exact and normalized matches apply automatically; fuzzy matches are only offered in the model form.

import type { DevProvider } from "./models-dev.js";
import type { MatchKind, MetaSnapshot, ModelFields, SourcePin, SourceRef } from "./types.js";

export interface MetaEntry {
	ref: SourceRef;
	norm: string;
	fields: Partial<ModelFields>;
}

export interface Candidate {
	ref: SourceRef;
	match: Exclude<MatchKind, "pinned">;
	fields: Partial<ModelFields>;
	/** Lower is better. */
	rank: number;
}

/** A chat model from pi's catalog, as far as matching needs it. */
export interface PiModelLike {
	provider: string;
	id: string;
	name: string;
	reasoning: boolean;
	thinkingLevelMap?: ModelFields["thinkingLevelMap"];
	input: ("text" | "image")[];
	contextWindow: number;
	maxTokens: number;
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
}

/** Lowercase; drop `models/` and vendor prefixes, `:free`-style suffixes, `-latest` and date suffixes. */
export function normalizeId(id: string): string {
	let value = id.trim().toLowerCase();
	value = value.replace(/^models\//, "");
	const slash = value.lastIndexOf("/");
	if (slash >= 0) value = value.slice(slash + 1);
	value = value.replace(/:[a-z0-9_-]+$/, "");
	value = value.replace(/-latest$/, "");
	value = value.replace(/[-@](20\d{2}-?\d{2}-?\d{2})$/, "");
	// claude-opus-4.1 and claude-opus-4-1 are the same model in different catalogs.
	return value.replace(/\./g, "-");
}

export class MetaIndex {
	private readonly byNorm = new Map<string, MetaEntry[]>();
	readonly entries: MetaEntry[] = [];
	/** Provider ids pi ships: in models.dev these are the vendors themselves, not gateways reselling them. */
	private readonly firstParty: ReadonlySet<string>;

	constructor(piModels: readonly PiModelLike[], devProviders: readonly DevProvider[]) {
		this.firstParty = new Set(piModels.map((model) => model.provider));
		for (const model of piModels) {
			this.add({
				ref: { kind: "pi", provider: model.provider, id: model.id },
				norm: normalizeId(model.id),
				fields: {
					name: model.name,
					contextWindow: model.contextWindow,
					maxTokens: model.maxTokens,
					reasoning: model.reasoning,
					thinkingLevelMap: model.thinkingLevelMap,
					input: [...model.input],
					cost: { input: model.cost.input, output: model.cost.output, cacheRead: model.cost.cacheRead, cacheWrite: model.cost.cacheWrite },
				},
			});
		}
		for (const provider of devProviders) {
			for (const model of provider.models) {
				this.add({ ref: { kind: "models.dev", provider: provider.id, id: model.id }, norm: normalizeId(model.id), fields: model.fields });
			}
		}
	}

	private add(entry: MetaEntry): void {
		this.entries.push(entry);
		const list = this.byNorm.get(entry.norm);
		if (list) list.push(entry);
		else this.byNorm.set(entry.norm, [entry]);
	}

	find(ref: SourceRef): MetaEntry | undefined {
		return this.entries.find((entry) => entry.ref.kind === ref.kind && entry.ref.provider === ref.provider && entry.ref.id === ref.id);
	}

	/** All candidates for a model id, best first. `preferProvider` is the models.dev provider of the preset. */
	candidates(modelId: string, preferProvider?: string, withFuzzy = true): Candidate[] {
		const norm = normalizeId(modelId);
		const raw = modelId.trim();
		const found: Candidate[] = [];
		const rankOf = (match: Candidate["match"], ref: SourceRef) => MATCH_RANK[match] + 10 * this.tier(ref, preferProvider);
		for (const entry of this.byNorm.get(norm) ?? []) {
			const match = entry.ref.id === raw ? "exact" : "normalized";
			found.push({ ref: entry.ref, match, fields: entry.fields, rank: rankOf(match, entry.ref) });
		}
		if (withFuzzy && norm.length >= 4) {
			for (const entry of this.entries) {
				if (entry.norm === norm) continue;
				const [shorter, longer] = entry.norm.length < norm.length ? [entry.norm, norm] : [norm, entry.norm];
				if (shorter.length >= 4 && longer.startsWith(shorter) && longer.length - shorter.length <= 8) {
					found.push({ ref: entry.ref, match: "fuzzy", fields: entry.fields, rank: rankOf("fuzzy", entry.ref) });
				}
			}
		}
		return found.sort((a, b) => a.rank - b.rank || refKey(a.ref).localeCompare(refKey(b.ref)));
	}

	/**
	 * Who to trust first: the preset's own vendor in models.dev, then pi's catalog, then first-party vendors in
	 * models.dev, then gateways. Source outranks match quality: pi's `claude-x-20250101` (normalized) beats a
	 * gateway's `claude-x` (exact), whose limits are often the gateway's own.
	 */
	private tier(ref: SourceRef, preferProvider: string | undefined): number {
		if (ref.kind === "models.dev" && ref.provider === preferProvider) return 0;
		if (ref.kind === "pi") return 1;
		if (vendorOf(ref.id)?.includes(ref.provider)) return 2;
		return this.firstParty.has(ref.provider) ? 3 : 4;
	}
}

/** Model families and the models.dev ids of the vendor that makes them. */
const VENDORS: readonly [RegExp, readonly string[]][] = [
	[/^claude/, ["anthropic"]],
	[/^(gpt|o\d|chatgpt|codex)/, ["openai"]],
	[/^(gemini|gemma)/, ["google"]],
	[/^deepseek/, ["deepseek"]],
	[/^(kimi|moonshot)/, ["moonshotai", "moonshotai-cn"]],
	[/^(glm|chatglm)/, ["zai", "zhipuai", "zai-coding-plan", "zhipuai-coding-plan"]],
	[/^(qwen|qwq)/, ["alibaba", "alibaba-cn"]],
	[/^minimax/, ["minimax", "minimax-cn"]],
	[/^grok/, ["xai"]],
	[/^(mistral|codestral|devstral|magistral|ministral)/, ["mistral"]],
];

function vendorOf(modelId: string): readonly string[] | undefined {
	const norm = normalizeId(modelId);
	return VENDORS.find(([pattern]) => pattern.test(norm))?.[1];
}

const MATCH_RANK = { exact: 0, normalized: 5, fuzzy: 100 } as const;

export function refKey(ref: SourceRef): string {
	return `${ref.kind}:${ref.provider}/${ref.id}`;
}

export function sameRef(a: SourceRef | undefined, b: SourceRef | undefined): boolean {
	return a !== undefined && b !== undefined && a.kind === b.kind && a.provider === b.provider && a.id === b.id;
}

/** The candidate auto mode would use, or ambiguous when the best tier holds models that disagree. */
export function pickAuto(candidates: readonly Candidate[]): { chosen?: Candidate; ambiguous: boolean } {
	const usable = candidates.filter((candidate) => candidate.match !== "fuzzy");
	const best = usable[0];
	if (!best) return { ambiguous: false };
	const tied = usable.filter((candidate) => candidate.rank === best.rank);
	const disagree = tied.some((candidate) => !sameLimits(candidate.fields, best.fields));
	return disagree ? { ambiguous: true } : { chosen: best, ambiguous: false };
}

function sameLimits(a: Partial<ModelFields>, b: Partial<ModelFields>): boolean {
	return a.contextWindow === b.contextWindow && a.maxTokens === b.maxTokens && a.reasoning === b.reasoning;
}

/** Metadata for one model under its pin (or auto). Undefined = defaults only. */
export function resolveMeta(
	index: MetaIndex,
	model: { id: string; lookup?: string; source?: SourcePin },
	preferProvider: string | undefined,
): { meta?: MetaSnapshot; ambiguous: boolean } {
	if (model.source?.kind === "none") return { ambiguous: false };
	if (model.source) {
		const entry = index.find(model.source);
		return entry ? { meta: { ref: entry.ref, match: "pinned", fields: entry.fields }, ambiguous: false } : { ambiguous: false };
	}
	const { chosen, ambiguous } = pickAuto(index.candidates(model.lookup || model.id, preferProvider, false));
	return chosen ? { meta: { ref: chosen.ref, match: chosen.match, fields: chosen.fields }, ambiguous } : { ambiguous };
}
