"use strict";

const CORE_KEY = "__vibeusageCryptoCore";

function toHex(buffer) {
  return Array.from(new Uint8Array(buffer))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function sha256Hex(input) {
  const data = new TextEncoder().encode(String(input ?? ""));
  return toHex(await crypto.subtle.digest("SHA-256", data));
}

async function hmacSha256Hex(secret, input) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return toHex(await crypto.subtle.sign("HMAC", key, encoder.encode(input)));
}

if (!globalThis[CORE_KEY]) {
  Object.defineProperty(globalThis, CORE_KEY, {
    value: {
      toHex,
      sha256Hex,
      hmacSha256Hex,
    },
    configurable: true,
    enumerable: false,
    writable: false,
  });
}
