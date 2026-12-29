import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const http = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
}));

const authStorage = vi.hoisted(() => ({
  clearSessionSoftExpired: vi.fn(),
  markSessionSoftExpired: vi.fn(),
}));

const authState = vi.hoisted(() => ({
  session: null as any,
}));

const getCurrentInsforgeSession = vi.hoisted(() => vi.fn(async () => authState.session));
const refreshInsforgeSession = vi.hoisted(() => vi.fn(async () => authState.session));

vi.mock("../insforge-client", () => ({
  createInsforgeClient: vi.fn(() => ({
    getHttpClient: () => http,
  })),
}));

vi.mock("../auth-storage", () => authStorage);

vi.mock("../insforge-auth-client", () => ({
  insforgeAuthClient: {
    auth: {},
  },
  getCurrentInsforgeSession,
  refreshInsforgeSession,
}));

vi.mock("../auth-token", () => ({
  normalizeAccessToken: vi.fn((token: any) =>
    typeof token === "string" && token.trim() ? token.trim() : null,
  ),
  resolveAuthAccessToken: vi.fn(async (token: any) => token),
}));

vi.mock("../mock-data", () => ({
  isMockEnabled: vi.fn(() => false),
  getMockUsageSummary: vi.fn(),
  getMockLeaderboard: vi.fn(),
}));

let api: typeof import("../vibeusage-api");

beforeAll(async () => {
  api = await import("../vibeusage-api");
});

beforeEach(() => {
  http.get.mockReset();
  http.post.mockReset();
  http.get.mockResolvedValue({ data: {} });
  authStorage.clearSessionSoftExpired.mockReset();
  authStorage.markSessionSoftExpired.mockReset();
  authState.session = null;
  getCurrentInsforgeSession.mockReset();
  refreshInsforgeSession.mockReset();
  getCurrentInsforgeSession.mockImplementation(async () => authState.session);
  refreshInsforgeSession.mockImplementation(async () => authState.session);
});

describe("getUsageSummary", () => {
  const baseArgs = {
    baseUrl: "https://example.com",
    accessToken: "token",
    from: "2026-01-01",
    to: "2026-01-02",
  };

  it("omits rolling by default", async () => {
    await api.getUsageSummary(baseArgs);
    const [, options] = http.get.mock.calls[0];
    expect(options?.params?.rolling).toBeUndefined();
  });

  it("includes rolling when enabled", async () => {
    await api.getUsageSummary({ ...baseArgs, rolling: true });
    const [, options] = http.get.mock.calls[0];
    expect(options?.params?.rolling).toBe("1");
  });

  it("dedupes concurrent identical summary requests", async () => {
    let resolveHttp: ((value: any) => void) | null = null;
    const httpPromise = new Promise((resolve) => {
      resolveHttp = resolve;
    });
    http.get.mockReturnValueOnce(httpPromise);

    const first = api.getUsageSummary({ ...baseArgs, rolling: true });
    const second = api.getUsageSummary({ ...baseArgs, rolling: true });

    await vi.waitFor(() => expect(http.get).toHaveBeenCalledTimes(1));

    resolveHttp?.({ totals: { total_tokens: "42" }, rolling: null });

    await expect(Promise.all([first, second])).resolves.toEqual([
      { totals: { total_tokens: "42" }, rolling: null },
      { totals: { total_tokens: "42" }, rolling: null },
    ]);
    expect(http.get).toHaveBeenCalledTimes(1);
  });
});

describe("getUsageModelBreakdown", () => {
  const baseArgs = {
    baseUrl: "https://example.com",
    accessToken: "token",
    from: "2024-04-01",
    to: "2026-03-21",
  };

  it("dedupes concurrent identical model breakdown requests", async () => {
    let resolveHttp: ((value: any) => void) | null = null;
    const httpPromise = new Promise((resolve) => {
      resolveHttp = resolve;
    });
    http.get.mockReturnValueOnce(httpPromise);

    const first = api.getUsageModelBreakdown(baseArgs);
    const second = api.getUsageModelBreakdown(baseArgs);

    await vi.waitFor(() => expect(http.get).toHaveBeenCalledTimes(1));

    resolveHttp?.({ sources: [] });

    await expect(Promise.all([first, second])).resolves.toEqual([{ sources: [] }, { sources: [] }]);
    expect(http.get).toHaveBeenCalledTimes(1);
  });
});

describe("shared requests with abort signals", () => {
  const args = { baseUrl: "https://example.com", accessToken: "token", from: "2026-01-01", to: "2026-01-02" };
  let answers: Array<(value: any) => void>;
  const ask = (signal: AbortSignal) => api.getUsageDaily({ ...args, signal });
  const wire = (call: number) => http.get.mock.calls[call][1].signal as AbortSignal;

  beforeEach(() => {
    answers = [];
    http.get.mockImplementation(
      (_path: string, { signal }: any) =>
        new Promise((resolve, reject) => {
          answers.push(resolve);
          signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
        }),
    );
  });

  it("sends one request for callers that each bring their own signal", async () => {
    const calls = [ask(new AbortController().signal), ask(new AbortController().signal)];
    await vi.waitFor(() => expect(http.get).toHaveBeenCalled());
    answers[0]({ data: [1] });
    await expect(Promise.all(calls)).resolves.toEqual([{ data: [1] }, { data: [1] }]);
    expect(http.get).toHaveBeenCalledTimes(1);
  });

  it("lets one caller leave without taking the request from the other", async () => {
    const leaving = new AbortController();
    const left = ask(leaving.signal);
    const staying = ask(new AbortController().signal);
    await vi.waitFor(() => expect(http.get).toHaveBeenCalled());
    leaving.abort();
    await expect(left).rejects.toMatchObject({ name: "AbortError" });
    expect(wire(0).aborted).toBe(false);
    answers[0]({ data: [1] });
    await expect(staying).resolves.toEqual({ data: [1] });
  });

  it("aborts the request once everyone has left, and starts a new one for the next caller", async () => {
    const leaving = new AbortController();
    const left = ask(leaving.signal);
    await vi.waitFor(() => expect(http.get).toHaveBeenCalled());
    leaving.abort();
    const next = ask(new AbortController().signal);
    await expect(left).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(http.get).toHaveBeenCalledTimes(2));
    expect(wire(0).aborted).toBe(true);
    expect(wire(1).aborted).toBe(false);
    answers[1]({ data: [2] });
    await expect(next).resolves.toEqual({ data: [2] });
  });

  it("asks nothing for a caller that has already left", async () => {
    await expect(ask(AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
    expect(http.get).not.toHaveBeenCalled();
  });
});

describe("request scheduling", () => {
  it("starts different GET requests concurrently", async () => {
    const resolvers: Array<(value: any) => void> = [];
    http.get.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        }),
    );

    const summaryPromise = api.getUsageSummary({
      baseUrl: "https://example.com",
      accessToken: "token",
      from: "2024-04-01",
      to: "2026-03-21",
      rolling: true,
    });
    const breakdownPromise = api.getUsageModelBreakdown({
      baseUrl: "https://example.com",
      accessToken: "token",
      from: "2024-04-01",
      to: "2026-03-21",
    });

    await vi.waitFor(() => expect(http.get).toHaveBeenCalledTimes(2));

    resolvers[0]?.({ totals: { total_tokens: "42" }, rolling: null });
    resolvers[1]?.({ sources: [] });

    await expect(summaryPromise).resolves.toEqual({
      totals: { total_tokens: "42" },
      rolling: null,
    });
    await expect(breakdownPromise).resolves.toEqual({ sources: [] });
  });
});

describe("error normalization", () => {
  const jwtToken = [
    Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" }))
      .toString("base64url")
      .replace(/=/g, ""),
    Buffer.from(JSON.stringify({ sub: "user-1", iat: 1773954516, exp: 1773955416 }))
      .toString("base64url")
      .replace(/=/g, ""),
    "sig",
  ].join(".");
  const refreshedJwtToken = [
    Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" }))
      .toString("base64url")
      .replace(/=/g, ""),
    Buffer.from(JSON.stringify({ sub: "user-1", iat: 1773954616, exp: 1773956516 }))
      .toString("base64url")
      .replace(/=/g, ""),
    "freshsig",
  ].join(".");

  it("uses the InsForgeError `error` field when message is empty", async () => {
    http.get.mockRejectedValueOnce({
      name: "InsForgeError",
      message: "",
      error: "Missing bearer token",
      statusCode: 401,
    });

    await expect(
      api.probeBackend({ baseUrl: "https://example.com", accessToken: null }),
    ).rejects.toMatchObject({
      message: "Missing bearer token",
      status: 401,
      statusCode: 401,
    });
  });

  it("marks soft expiry with the failing access token on 401", async () => {
    http.get.mockRejectedValueOnce({
      name: "InsForgeError",
      message: "",
      error: "Missing bearer token",
      statusCode: 401,
    });

    await expect(
      api.getUsageSummary({
        baseUrl: "https://example.com",
        accessToken: jwtToken,
        from: "2026-01-01",
        to: "2026-01-02",
      }),
    ).rejects.toMatchObject({
      status: 401,
    });

    expect(authStorage.markSessionSoftExpired).toHaveBeenCalledWith(jwtToken);
  });

  it("retries business requests after invalid-signature auth failures", async () => {
    http.get
      .mockRejectedValueOnce({
        name: "InsForgeError",
        message: "",
        error: "JWSError JWSInvalidSignature",
        statusCode: 500,
      })
      .mockResolvedValueOnce({
        entries: [{ project_key: "octo/hello" }],
      });
    authState.session = {
      accessToken: refreshedJwtToken,
      user: { id: "user-1" },
    };

    await expect(
      api.getProjectUsageSummary({
        baseUrl: "https://example.com",
        accessToken: jwtToken,
        from: "2026-01-01",
        to: "2026-01-02",
        limit: 3,
      }),
    ).resolves.toEqual({
      entries: [{ project_key: "octo/hello" }],
    });

    expect(refreshInsforgeSession).toHaveBeenCalledTimes(1);
    expect(http.get).toHaveBeenCalledTimes(2);
    expect(authStorage.clearSessionSoftExpired).toHaveBeenCalledTimes(1);
    expect(authStorage.markSessionSoftExpired).not.toHaveBeenCalled();
  });

  it("marks soft expiry when invalid-signature auth failures cannot be refreshed", async () => {
    http.get.mockRejectedValueOnce({
      name: "InsForgeError",
      message: "",
      error: "JWSError JWSInvalidSignature",
      statusCode: 500,
    });

    await expect(
      api.getProjectUsageSummary({
        baseUrl: "https://example.com",
        accessToken: jwtToken,
        from: "2026-01-01",
        to: "2026-01-02",
        limit: 3,
      }),
    ).rejects.toMatchObject({
      message: "JWSError JWSInvalidSignature",
      status: 500,
      statusCode: 500,
    });

    expect(refreshInsforgeSession).toHaveBeenCalledTimes(1);
    expect(authStorage.markSessionSoftExpired).toHaveBeenCalledWith(jwtToken);
  });

  it("retries transient rate-limit GET errors", async () => {
    http.get
      .mockRejectedValueOnce({
        name: "InsForgeError",
        message: "",
        error: "Too many requests from this IP",
        statusCode: 500,
      })
      .mockResolvedValueOnce({
        totals: { total_tokens: "42" },
        rolling: null,
      });

    await expect(
      api.getUsageSummary({
        baseUrl: "https://example.com",
        accessToken: jwtToken,
        from: "2026-01-01",
        to: "2026-01-02",
      }),
    ).resolves.toEqual({
      totals: { total_tokens: "42" },
      rolling: null,
    });

    expect(http.get).toHaveBeenCalledTimes(2);
    expect(authStorage.markSessionSoftExpired).not.toHaveBeenCalled();
  });
});
