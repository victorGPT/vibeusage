import "../../shared/public-sharing-core.mjs";

import { getServiceRoleKey } from "./env.js";

const publicSharingCore = globalThis.__vibeusagePublicSharingCore;
if (!publicSharingCore) throw new Error("public sharing core not initialized");

export const getPublicVisibilityState = ({ edgeClient, userId }) =>
  publicSharingCore.getPublicVisibilityState({
    edgeClient,
    userId,
    signingKey: getServiceRoleKey(),
  });
export const setPublicVisibilityState = ({ edgeClient, userId, enabled, nowIso }) =>
  publicSharingCore.setPublicVisibilityState({
    edgeClient,
    userId,
    enabled,
    nowIso,
    signingKey: getServiceRoleKey(),
  });
