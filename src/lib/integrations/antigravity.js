const {
  probeAntigravityHook,
  upsertAntigravityHook,
  removeAntigravityHook,
} = require("../antigravity-config");
const { isDir, isFile } = require("./utils");

module.exports = {
  name: "antigravity",
  summaryLabel: "Antigravity",
  statusLabel: "Antigravity hooks",
  async probe(ctx) {
    const installed = await hasAntigravityFootprint(ctx);
    const hookState = await probeAntigravityHook({
      hooksPath: ctx.antigravity.hooksPath,
      hookCommand: ctx.antigravity.hookCommand,
    });
    if (hookState.status === "unreadable") {
      return baseProbe(this, {
        status: "unreadable",
        detail: "hooks.json unreadable",
      });
    }
    if (hookState.configured) {
      return baseProbe(this, {
        status: "ready",
        detail: "Hooks installed",
        configured: true,
      });
    }
    if (!installed) {
      return baseProbe(this, { status: "not_installed", detail: "Antigravity not found" });
    }
    return baseProbe(this, {
      status: "drifted",
      detail: "Run vibeusage init to reconcile hooks",
      configured: false,
    });
  },
  async install(ctx) {
    const installed = await hasAntigravityFootprint(ctx);
    if (!installed) {
      return action(this, "skipped", false, "Antigravity not found");
    }
    const result = await upsertAntigravityHook({
      hooksPath: ctx.antigravity.hooksPath,
      hookCommand: ctx.antigravity.hookCommand,
    });
    if (result.skippedReason === "hooks-unreadable") {
      return action(this, "skipped", false, "hooks.json unreadable", {
        skippedReason: "unexpected-content",
      });
    }
    return action(
      this,
      result.changed ? "installed" : "set",
      Boolean(result.changed),
      result.changed ? "Hooks installed" : "Hooks already installed",
    );
  },
  async uninstall(ctx) {
    const hasHooksFile = await isFile(ctx.antigravity.hooksPath);
    const installed = await hasAntigravityFootprint(ctx);
    if (!hasHooksFile && !installed) {
      return action(this, "skipped", false, "Antigravity not found");
    }
    const result = await removeAntigravityHook({
      hooksPath: ctx.antigravity.hooksPath,
      hookCommand: ctx.antigravity.hookCommand,
    });
    if (result.removed) {
      return action(this, "removed", true, ctx.antigravity.hooksPath);
    }
    if (result.skippedReason === "hooks-unreadable") {
      return action(this, "skipped", false, "hooks.json unreadable", {
        skippedReason: "unexpected-content",
      });
    }
    if (result.skippedReason === "hook-missing" || result.skippedReason === "hooks-missing") {
      return action(this, "unchanged", false, "no change", {
        skippedReason: "hook-missing",
      });
    }
    return action(this, "skipped", false, "hooks.json not found");
  },
  renderStatusValue(probe) {
    if (probe.status === "ready") return "set";
    if (probe.status === "not_installed") return "unset";
    return probe.status;
  },
};

async function hasAntigravityFootprint(ctx) {
  const dirs = Array.isArray(ctx?.antigravity?.appDirs) ? ctx.antigravity.appDirs : [];
  for (const dir of dirs) {
    if (await isDir(dir)) return true;
  }
  return false;
}

function baseProbe(descriptor, values) {
  return {
    name: descriptor.name,
    summaryLabel: descriptor.summaryLabel,
    statusLabel: descriptor.statusLabel,
    configured: false,
    ...values,
  };
}

function action(descriptor, status, changed, detail, extras = {}) {
  return {
    name: descriptor.name,
    label: descriptor.summaryLabel,
    status,
    changed,
    detail,
    ...extras,
  };
}
