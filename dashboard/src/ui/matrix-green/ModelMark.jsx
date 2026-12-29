import React from "react";
import { Cube } from "@carbon/icons-react";
// Local SVGs from @lobehub/icons-static-svg 1.107.0 (MIT, see brands/LICENSE).
import codex from "./brands/codex-color.svg";
import openai from "./brands/openai.svg";
import claude from "./brands/claude-color.svg";
import gemini from "./brands/gemini-color.svg";
import xiaomimimo from "./brands/xiaomimimo.svg";
import deepseek from "./brands/deepseek-color.svg";
import qwen from "./brands/qwen-color.svg";
import zhipu from "./brands/zhipu-color.svg";
import kimi from "./brands/kimi-color.svg";
import minimax from "./brands/minimax-color.svg";
import doubao from "./brands/doubao-color.svg";
import grok from "./brands/grok.svg";
import meta from "./brands/meta-color.svg";
import mistral from "./brands/mistral-color.svg";
import gemma from "./brands/gemma-color.svg";
import bytedance from "./brands/bytedance-color.svg";

// Match the model name first, then the qualified ID for provider-specific aliases.
const marks = [
  [/^(?:codex)(?=$|[-_.:\d])/i, codex],
  [/^(?:openai|gpt|o[134](?!\d))(?=$|[-_.:\d])/i, openai],
  [/^(?:claude|sonnet|opus|haiku|anthropic)(?=$|[-_.:\d])/i, claude],
  [/^(?:gemini)(?=$|[-_.:\d])/i, gemini],
  [/^(?:mimo|xiaomimimo)(?=$|[-_.:\d])/i, xiaomimimo],
  [/^(?:deepseek)(?=$|[-_.:\d])/i, deepseek],
  [/^(?:qwen|qwq)(?=$|[-_.:\d])/i, qwen],
  [/^(?:glm|zhipu)(?=$|[-_.:\d])/i, zhipu],
  [/^(?:kimi|moonshot)(?=$|[-_.:\d])/i, kimi],
  [/^(?:minimax)(?=$|[-_.:\d])/i, minimax],
  [/^(?:doubao)(?=$|[-_.:\d])/i, doubao],
  [/^(?:grok)(?=$|[-_.:\d])/i, grok],
  [/^(?:llama)(?=$|[-_.:\d])/i, meta],
  [/^(?:mistral|codestral|mixtral)(?=$|[-_.:\d])/i, mistral],
  [/^(?:gemma)(?=$|[-_.:\d])/i, gemma],
  [/^(?:seed|bytedance)(?=$|[-_.:\d])/i, bytedance],
];

export function modelLogo(key) {
  const name = key.split("/").pop();
  return marks.find(([pattern]) => pattern.test(name))?.[1]
    ?? marks.find(([pattern]) => pattern.test(key.split("/")[0]))?.[1];
}

export function ModelMark({ model }) {
  const logo = modelLogo(model);
  return logo
    ? <img className="mg-logo" src={logo} alt="" width={18} height={18} />
    : <Cube size={18} aria-hidden />;
}
