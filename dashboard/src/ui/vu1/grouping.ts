import { resolveModelDisplayName } from "#src/lib/model-breakdown.ts";

import { num, tokens } from "./format";
import type { ModelBreakdown } from "./types";

export type ShareGroup = { key: string; label: string; tokens: number; cost: number; detail: string[] };

const byTokens = (a: { tokens: number }, b: { tokens: number }) => b.tokens - a.tokens;
const ANTIGRAVITY_EFFORT_RE = /-(?:none|low|medium|high|xhigh|max)$/i;

function stripSourceEffort(source: string, value: string): string {
  if (source !== "antigravity" || !value) return value;
  const stripped = value.replace(ANTIGRAVITY_EFFORT_RE, "");
  return stripped || value;
}

function sources(breakdown: ModelBreakdown, names: Record<string, string>) {
  return (breakdown.sources ?? []).map((s) => {
    const key = s.source ?? "";
    const merged = new Map<string, { id: string; name: string; tokens: number; cost: number }>();
    for (const m of s.models ?? []) {
      const count = tokens(m.totals);
      if (count <= 0) continue;
      const rawName = String(resolveModelDisplayName(m, ""));
      const name = stripSourceEffort(key, rawName);
      const id = stripSourceEffort(key, String(m.model_id ?? m.model ?? name));
      const existing = merged.get(id) ?? { id, name, tokens: 0, cost: 0 };
      existing.tokens += count;
      existing.cost += num(m.totals?.total_cost_usd);
      merged.set(id, existing);
    }
    return { key, label: names[key] ?? key, tokens: tokens(s.totals), cost: num(s.totals?.total_cost_usd), models: [...merged.values()] };
  });
}

// One row per CLI; detail lists its models by share of that CLI, e.g. "gpt-5.2 64%".
export function groupByCli(breakdown: ModelBreakdown, names: Record<string, string>): ShareGroup[] {
  return sources(breakdown, names)
    .map((s) => ({
      key: s.key,
      label: s.label,
      tokens: s.tokens,
      cost: s.cost,
      detail: [...s.models]
        .sort(byTokens)
        .map((m) => `${m.name} ${s.tokens ? Math.round((m.tokens / s.tokens) * 100) : 0}%`),
    }))
    .sort(byTokens);
}

// One row per model id summed across CLIs, so sources that name it differently still merge;
// detail names the CLIs it came through.
export function groupByModel(breakdown: ModelBreakdown, names: Record<string, string>): ShareGroup[] {
  const groups = new Map<string, ShareGroup>();
  for (const s of sources(breakdown, names)) {
    for (const m of s.models) {
      const g = groups.get(m.id) ?? { key: m.id, label: m.name, tokens: 0, cost: 0, detail: [] };
      g.tokens += m.tokens;
      g.cost += m.cost;
      if (!g.detail.includes(s.label)) g.detail.push(s.label);
      groups.set(m.id, g);
    }
  }
  return [...groups.values()].sort(byTokens);
}
