import React, {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Navigate, useLocation, useNavigate } from "react-router-dom";
import { ErrorBoundary } from "./components/ErrorBoundary.jsx";
import { getSafeSessionStorage, shouldRedirectFromAuthCallback } from "./lib/auth-callback";
import { resolveAuthGate } from "./lib/auth-gate";
import {
  buildRedirectUrl,
  consumePostAuthPath,
  resolveRedirectTarget,
  storeRedirectFromSearch,
  stripRedirectParam,
} from "./lib/auth-redirect";
import {
  clearAuthStorage,
  clearSessionExpired,
  clearSessionSoftExpired,
  loadSessionExpired,
  loadSessionSoftExpired,
  shouldClearSessionSoftExpiredForToken,
  subscribeSessionExpired,
  subscribeSessionSoftExpired,
} from "./lib/auth-storage";
import { getAccessTokenUserId, isLikelyExpiredAccessToken } from "./lib/auth-token";
import { getInsforgeBaseUrl } from "./lib/config";
import { clearDashboardCaches } from "./lib/dashboard-cache";
import { resolveCurrentIdentity } from "./lib/current-identity";
import {
  getCurrentInsforgeSession,
  getInsforgeSessionSnapshot,
  insforgeAuthClient,
  subscribeInsforgeSession,
} from "./lib/insforge-auth-client";
import { clearInsforgePersistentStorage } from "./lib/insforge-client";
import { isMockEnabled } from "./lib/mock-data";
import { fetchLatestTrackerVersion } from "./lib/npm-version";
import { probeBackend } from "./lib/vibeusage-api";
import { resolveAgentResourceRoute } from "./pages/agent-resource-routes.js";
import { LandingPage } from "./pages/LandingPage.jsx";
import { StateScreen } from "./ui/vu1/StateScreen";

function buildAuthEntryUrl(basePath, nextPath) {
  if (typeof basePath !== "string" || basePath.length === 0) return "/";
  if (typeof nextPath !== "string" || nextPath.length === 0) return basePath;
  if (nextPath === "/") return basePath;
  const params = new URLSearchParams();
  params.set("next", nextPath);
  return `${basePath}?${params.toString()}`;
}

function getSessionUserId(session) {
  return session?.user?.id ?? getAccessTokenUserId(session?.accessToken);
}

const DashboardPage = React.lazy(() =>
  import("./pages/DashboardPage.jsx").then((mod) => ({
    default: mod.DashboardPage,
  })),
);

const LeaderboardPage = React.lazy(() =>
  import("./pages/LeaderboardPage.jsx").then((mod) => ({
    default: mod.LeaderboardPage,
  })),
);

const AgentResourcePage = React.lazy(() =>
  import("./pages/AgentResourcePage.jsx").then((mod) => ({
    default: mod.AgentResourcePage,
  })),
);

export default function App() {
  const location = useLocation();
  const navigate = useNavigate();
  const baseUrl = useMemo(() => getInsforgeBaseUrl(), []);
  const mockEnabled = isMockEnabled();
  const [latestVersion, setLatestVersion] = useState(null);
  const [insforgeLoaded, setInsforgeLoaded] = useState(false);
  const insforgeSession = useSyncExternalStore(
    subscribeInsforgeSession,
    getInsforgeSessionSnapshot,
    getInsforgeSessionSnapshot,
  );
  const hasInsforgeSession = Boolean(
    insforgeSession?.accessToken && !isLikelyExpiredAccessToken(insforgeSession.accessToken),
  );
  const sessionUserId = getSessionUserId(insforgeSession);
  const sessionEmail = insforgeSession?.user?.email ?? null;
  const [currentIdentity, setCurrentIdentity] = useState(undefined);
  const [sessionExpired, setSessionExpired] = useState(() => loadSessionExpired());
  const [sessionSoftExpired, setSessionSoftExpired] = useState(() => loadSessionSoftExpired());

  useEffect(() => {
    let active = true;
    fetchLatestTrackerVersion({ allowStale: true }).then((version) => {
      if (!active) return;
      setLatestVersion(version);
    });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const { saved } = storeRedirectFromSearch(window.location.search);
    if (!saved) return;
    const nextUrl = stripRedirectParam(window.location.href);
    if (!nextUrl || nextUrl === window.location.href) return;
    window.history.replaceState(null, "", nextUrl);
  }, []);

  useEffect(() => {
    let active = true;
    setInsforgeLoaded(false);
    getCurrentInsforgeSession()
      .then((session) => {
        if (!active) return;
        setInsforgeLoaded(true);

        // Debug logging for mobile troubleshooting
        if (
          process.env.NODE_ENV === "development" ||
          window.location.search.includes("debug=1")
        ) {
          // eslint-disable-next-line no-console
          console.log("[Auth] Session refreshed:", {
            hasSession: Boolean(session?.accessToken),
            userId: session?.user?.id ?? null,
            timestamp: new Date().toISOString(),
          });
        }
      })
      .catch((err) => {
        if (!active) return;
        setInsforgeLoaded(true);
        if (
          process.env.NODE_ENV === "development" ||
          window.location.search.includes("debug=1")
        ) {
          // eslint-disable-next-line no-console
          console.warn("[Auth] Session refresh failed:", err);
        }
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!insforgeLoaded) {
      setCurrentIdentity(undefined);
      return;
    }

    if (!hasInsforgeSession) {
      setCurrentIdentity(null);
      return;
    }

    let active = true;
    setCurrentIdentity(undefined);
    resolveCurrentIdentity(getInsforgeSessionSnapshot())
      .then((identity) => {
        if (!active) return;
        setCurrentIdentity(identity);
      })
      .catch(() => {
        if (!active) return;
        setCurrentIdentity(null);
      });

    return () => {
      active = false;
    };
  }, [hasInsforgeSession, insforgeLoaded, sessionUserId]);

  useEffect(() => {
    return subscribeSessionExpired((next) => {
      setSessionExpired(Boolean(next));
    });
  }, []);

  useEffect(() => {
    return subscribeSessionSoftExpired((next) => {
      setSessionSoftExpired(Boolean(next));
    });
  }, []);

  useEffect(() => {
    if (!insforgeLoaded) return;
    if (insforgeSession?.accessToken && !isLikelyExpiredAccessToken(insforgeSession.accessToken)) {
      return;
    }
    if (!sessionSoftExpired) return;
    if (insforgeSession?.accessToken) return;
    // Avoid getting stuck on dashboard without a usable session token.
    clearSessionSoftExpired();
  }, [insforgeLoaded, insforgeSession, sessionSoftExpired]);

  const getInsforgeAccessToken = useCallback(async () => {
    let session = getInsforgeSessionSnapshot();
    if (!session?.accessToken || isLikelyExpiredAccessToken(session.accessToken)) {
      session = await getCurrentInsforgeSession();
    }
    const sessionToken = session?.accessToken ?? null;
    if (!sessionToken || isLikelyExpiredAccessToken(sessionToken)) return null;
    // Another account may have signed in while this one's request was waiting for a token.
    return getSessionUserId(session) === sessionUserId ? sessionToken : null;
  }, [sessionUserId]);

  useEffect(() => {
    if (!sessionSoftExpired) return () => {};
    if (!insforgeLoaded) return () => {};
    if (!insforgeSession?.accessToken) return () => {};
    let active = true;
    const revalidate = async () => {
      if (!active) return;
      if (document.visibilityState && document.visibilityState !== "visible") {
        return;
      }
      try {
        const session = await getCurrentInsforgeSession();
        if (!active) return;
        const nextToken = session?.accessToken ?? null;
        if (shouldClearSessionSoftExpiredForToken(nextToken)) {
          clearSessionSoftExpired();
          return;
        }
        if (!nextToken || isLikelyExpiredAccessToken(nextToken)) {
          return;
        }
        try {
          await probeBackend({ baseUrl, accessToken: nextToken });
          if (!active) return;
          clearSessionSoftExpired();
        } catch (_probeError) {
          // Keep the soft-expired guard until the same token can pass a protected probe.
        }
      } catch (_e) {
        // ignore refresh errors
      }
    };
    const onVisibilityChange = () => {
      if (!active) return;
      if (document.visibilityState === "visible") {
        revalidate();
      }
    };
    const onFocus = () => {
      revalidate();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("focus", onFocus);
    revalidate();
    return () => {
      active = false;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("focus", onFocus);
    };
  }, [baseUrl, insforgeLoaded, insforgeSession?.accessToken, sessionSoftExpired]);

  const redirectOnceRef = useRef(false);
  useEffect(() => {
    if (redirectOnceRef.current) return;
    const sessionToken = insforgeSession?.accessToken ?? null;
    if (!sessionToken || isLikelyExpiredAccessToken(sessionToken) || sessionExpired) {
      return;
    }
    const target = resolveRedirectTarget(window.location.search);
    if (target) {
      redirectOnceRef.current = true;
      const redirectUrl = buildRedirectUrl(target, {
        accessToken: sessionToken,
        userId: getSessionUserId(insforgeSession),
        email: insforgeSession.user?.email ?? null,
      });
      window.location.assign(redirectUrl);
      return;
    }

    const normalizedPath = window.location.pathname.replace(/\/+$/, "") || "/";
    if (normalizedPath !== "/auth/callback") return;

    const nextPath = consumePostAuthPath();
    const destination = nextPath && nextPath !== "/auth/callback" ? nextPath : "/";
    redirectOnceRef.current = true;
    navigate(destination, { replace: true });
  }, [insforgeSession, navigate, sessionExpired]);

  // Access tokens live for minutes, so a reopened tab usually starts with an expired one. While it is
  // being refreshed the account is already known, and its saved panels can show.
  const restoringSession =
    !insforgeLoaded &&
    !sessionSoftExpired &&
    Boolean(insforgeSession?.accessToken && sessionUserId);
  // Data API calls only require access token. User profile fields can be absent on
  // some mobile restore paths, so don't block signed-in state on `session.user`.
  const signedIn = hasInsforgeSession || restoringSession;
  // Changes with the account, not with its token: a refreshed token is no reason to load it all again.
  const auth = useMemo(() => {
    if (!signedIn) return null;
    return { getAccessToken: getInsforgeAccessToken, userId: sessionUserId, email: sessionEmail };
  }, [getInsforgeAccessToken, sessionEmail, sessionUserId, signedIn]);

  useEffect(() => {
    if (hasInsforgeSession) clearDashboardCaches({ keep: sessionUserId || sessionEmail });
  }, [hasInsforgeSession, sessionEmail, sessionUserId]);

  useEffect(() => {
    if (!insforgeLoaded) return;
    if (hasInsforgeSession) return;
    if (sessionSoftExpired) return;
    clearDashboardCaches();
    clearInsforgePersistentStorage();
    clearAuthStorage();
    clearSessionExpired();
    clearSessionSoftExpired();
  }, [hasInsforgeSession, insforgeLoaded, sessionSoftExpired]);

  const signOut = useMemo(() => {
    return async () => {
      try {
        await insforgeAuthClient.auth.signOut();
      } finally {
        clearDashboardCaches();
        clearInsforgePersistentStorage();
        clearAuthStorage();
        clearSessionExpired();
        clearSessionSoftExpired();
      }
    };
  }, []);

  const pathname = location?.pathname || "/";
  const pageUrl = new URL(window.location.href);
  const sharePathname = pageUrl.pathname.replace(/\/+$/, "") || "/";
  const shareMatch = sharePathname.match(/^\/share\/([^/?#]+)$/i);
  const tokenFromPath = shareMatch?.[1] || null;
  const tokenFromQuery = pageUrl.searchParams.get("token") || null;
  const publicToken = tokenFromPath || tokenFromQuery;
  const publicMode =
    sharePathname === "/share" ||
    sharePathname === "/share.html" ||
    sharePathname.startsWith("/share/");
  const postAuthNext = useMemo(() => {
    if (typeof window === "undefined") return null;
    const normalizedPath = pathname.replace(/\/+$/, "") || "/";
    if (normalizedPath === "/auth/callback") return null;
    const search = location?.search || "";
    const hash = location?.hash || "";
    const url = new URL(`${normalizedPath}${search}${hash}`, window.location.origin);
    // CLI uses these to pass a loopback callback to complete auth. They are not SPA paths.
    url.searchParams.delete("redirect");
    url.searchParams.delete("base_url");
    const candidate = `${url.pathname}${url.search}${url.hash}`;
    return candidate === "/" ? null : candidate;
  }, [location?.hash, location?.search, pathname]);
  const signInUrl = useMemo(() => buildAuthEntryUrl("/sign-in", postAuthNext), [postAuthNext]);
  const signUpUrl = useMemo(() => buildAuthEntryUrl("/sign-up", postAuthNext), [postAuthNext]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (!insforgeLoaded) return;
    const shouldRedirect = shouldRedirectFromAuthCallback({
      pathname: window.location.pathname,
      search: window.location.search,
      hasSession: Boolean(insforgeSession?.accessToken),
      sessionResolved: insforgeSession !== undefined,
      storage: getSafeSessionStorage(),
    });
    if (!shouldRedirect) return;
    navigate(signInUrl, { replace: true });
  }, [insforgeLoaded, insforgeSession, navigate, signInUrl]);

  const loadingShell = (
    <div className="px-s4 pt-s4 pb-s8">
      <main className="grid-page mx-auto max-w-shell">
        <div className="col-span-12 lg:col-start-2 lg:col-end-12">
          <StateScreen variant="loading" />
        </div>
      </main>
    </div>
  );
  const normalizedPath = pathname.replace(/\/+$/, "") || "/";
  const agentResourceRoute = resolveAgentResourceRoute(normalizedPath);
  const agentResourceMode = Boolean(agentResourceRoute);
  const authPending =
    !publicMode &&
    !agentResourceMode &&
    !mockEnabled &&
    !sessionSoftExpired &&
    !restoringSession &&
    (!insforgeLoaded || insforgeSession === undefined);
  const gate = resolveAuthGate({
    publicMode,
    mockEnabled,
    sessionSoftExpired,
    signedIn,
    authPending,
  });
  // The public profile pages were removed; old links land on the board.
  const removedProfile = /^\/leaderboard\/u\/[^/]+$/i.test(normalizedPath);
  const PageComponent = normalizedPath === "/leaderboard" ? LeaderboardPage : DashboardPage;
  let content = null;
  if (removedProfile) {
    content = <Navigate to={{ pathname: "/leaderboard", search: location.search }} replace />;
  } else if (agentResourceMode) {
    content = (
      <Suspense fallback={loadingShell}>
        <AgentResourcePage route={agentResourceRoute} />
      </Suspense>
    );
  } else if (gate === "loading") {
    content = loadingShell;
  } else if (gate === "landing") {
    content = <LandingPage signInUrl={signInUrl} signUpUrl={signUpUrl} />;
  } else {
    content = (
      <Suspense fallback={loadingShell}>
        <PageComponent
          baseUrl={baseUrl}
          auth={auth}
          currentIdentity={currentIdentity}
          signedIn={signedIn}
          sessionSoftExpired={sessionSoftExpired}
          signOut={signOut}
          publicMode={publicMode}
          publicToken={publicToken}
          signInUrl={signInUrl}
          signUpUrl={signUpUrl}
          latestVersion={latestVersion}
        />
      </Suspense>
    );
  }

  return (
    <ErrorBoundary>
      {content}
    </ErrorBoundary>
  );
}
