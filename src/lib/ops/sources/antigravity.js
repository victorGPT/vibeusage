"use strict";

const fs = require("node:fs");
const path = require("node:path");

const { resolveAntigravityBrainDirs } = require("../../antigravity-config");
const {
  extractAntigravityConversationId,
  isCountableAntigravityStep,
} = require("../../rollout");

/**
 * Google Antigravity (`agy` CLI / Antigravity 2.0 / Antigravity IDE) audit strategy.
 *
 * Each conversation writes a compact transcript log at:
 *   <appDataDir>/brain/<conversationId>/.system_generated/logs/transcript.jsonl
 * where <appDataDir> is ~/.gemini/antigravity-cli, ~/.gemini/antigravity, or
 * ~/.gemini/antigravity-ide (unless overridden by env).
 *
 * LLM calls (MODEL PLANNER_RESPONSE and SYSTEM CHECKPOINT summarization steps)
 * emit disjoint non-cached `input_tokens`, `cache_read_tokens`, and `output_tokens`
 * (which already includes thinking + response output tokens).
 *
 * Dedupe key: `${conversationId}:${step_index}` (or request/entry id fallback).
 */
module.exports = {
  id: "antigravity",
  displayName: "Antigravity",
  sessionRoot({ home, env }) {
    const dirs = resolveAntigravityBrainDirs({ home, env });
    return dirs[0];
  },
  walkSessions({ root, home, env, hasOverride }) {
    const roots = hasOverride || (!home && !env)
      ? [root]
      : uniquePaths([
          ...(root ? [root] : []),
          ...resolveAntigravityBrainDirs({ home, env }),
        ]);
    const out = [];
    for (const brainDir of roots) {
      if (!brainDir || !fs.existsSync(brainDir)) continue;
      for (const conv of safeReadDirSync(brainDir)) {
        if (!conv.isDirectory()) continue;
        const transcript = path.join(
          brainDir,
          conv.name,
          ".system_generated",
          "logs",
          "transcript.jsonl",
        );
        if (fs.existsSync(transcript)) out.push(transcript);
      }
    }
    return uniquePaths(out).sort();
  },
  extractUsage(line, context) {
    if (!line || !line.includes("_tokens")) return null;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch (_err) {
      return null;
    }
    if (!obj || typeof obj !== "object") return null;
    if (!isCountableAntigravityStep(obj)) return null;
    if (
      obj.input_tokens == null &&
      obj.cache_read_tokens == null &&
      obj.cached_input_tokens == null &&
      obj.cache_creation_tokens == null &&
      obj.cache_write_tokens == null &&
      obj.output_tokens == null
    ) {
      return null;
    }
    const timestamp = normalizeIsoTimestamp(obj.created_at ?? obj.timestamp);
    if (!timestamp) return null;

    const convId = extractAntigravityConversationId(context?.filePath || "");
    let dedupeId = null;
    if (Number.isInteger(obj.step_index)) {
      dedupeId = `${convId}:${obj.step_index}`;
    } else if (typeof obj.request_id === "string" && obj.request_id) {
      dedupeId = `${convId}:${obj.request_id}`;
    } else if (typeof obj.id === "string" && obj.id) {
      dedupeId = `${convId}:${obj.id}`;
    }

    return {
      timestamp,
      dedupeId,
      channels: {
        input: nonneg(obj.input_tokens),
        cache_creation: nonneg(obj.cache_creation_tokens ?? obj.cache_write_tokens),
        cache_read: nonneg(obj.cache_read_tokens ?? obj.cached_input_tokens),
        output: nonneg(obj.output_tokens),
        reasoning: 0,
      },
    };
  },
};

function normalizeIsoTimestamp(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
}

function nonneg(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.floor(n);
}

function safeReadDirSync(p) {
  try {
    return fs.readdirSync(p, { withFileTypes: true });
  } catch (_err) {
    return [];
  }
}

function uniquePaths(list) {
  return [...new Set(list.filter(Boolean).map((p) => path.resolve(p)))];
}
