import { describe, it, expect } from "vitest";
import { signalProfile } from "./Charts";
import { distribution } from "./Breakdown";
import { modelLogo } from "./ModelMark";
import { getMockUsageModelBreakdown } from "../../lib/mock-data";
import { sourceSlice } from "../vu1/derive";

describe("Matrix Green", () => {
  it("identifies the model independently of the client or provider prefix",()=>{
    expect(modelLogo("openai/deepseek-v4")).toContain("deepseek");
    expect(modelLogo("xiaomi/mimo-v2.5-pro")).toContain("xiaomimimo");
    expect(modelLogo("claude-sonnet-4")).toContain("claude");
    expect(modelLogo("gpt-5.2-codex")).toContain("openai");
    expect(modelLogo("codex-auto-review")).toContain("codex");
    expect(modelLogo("unknown")).toBeUndefined();
  });
  it("renders a flat signal before trend data arrives and handles one sample", () => {
    expect(signalProfile([], 80)).toEqual(Array(80).fill(0));
    expect(signalProfile([1], 80).every(Number.isFinite)).toBe(true);
  });
  it("uses the selected range and conserves the denominator", () => {
    const get = from => getMockUsageModelBreakdown({from,to:"2026-12-23",seed:"local"});
    const week=distribution(get("2026-12-17"));
    const month=distribution(get("2026-12-01"));
    expect(week.reduce((sum,r)=>sum+r.amount,0)).toBeLessThan(month.reduce((sum,r)=>sum+r.amount,0));
    for (const rows of [week,month]) expect(rows.reduce((a,b)=>a+b.percent,0)).toBeCloseTo(100);
  });
  it("uses the same source groups and totals as VU-1",()=>{
    const data=getMockUsageModelBreakdown({from:"2026-12-01",to:"2026-12-23",seed:"local"});
    for(const source of ["codex","claude","other","gemini"]){
      const view=sourceSlice(data,source);
      const rows=distribution(view.breakdown);
      expect(Math.abs(rows.reduce((sum,r)=>sum+r.amount,0)-view.totals.billable_total_tokens)).toBeLessThanOrEqual(1);
    }
  });
  it("keeps every model with the full denominator", () => {
    const models=Array.from({length:7},(_,i)=>({model:String(i),totals:{total_tokens:i+1,total_cost_usd:7-i}}));
    const rows=distribution({sources:[{source:"codex",models}]});
    expect(rows).toHaveLength(7);
    expect(rows[0]).toMatchObject({key:"6",cost:1,percent:25,detail:["Codex"]});
    expect(rows.at(-1).amount).toBe(1);
    expect(distribution({})).toEqual([]);
  });
});
