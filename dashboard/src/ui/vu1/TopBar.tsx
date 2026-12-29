import { Preferences, useTheme } from "../../preferences/Theme";
import { LogoGithub, Home, Grid, Trophy } from "@carbon/icons-react";
import { useSyncExternalStore } from "react";

import { copy } from "#src/lib/copy.ts";
import { Button } from "#src/ui/hardware/button.tsx";
import { Icon } from "#src/ui/hardware/icon.tsx";
import { onSoundChange, setSoundEnabled, soundEnabled } from "#src/ui/hardware/lib/sound.ts";

import { KeyTip } from "./KeyTip";
import "./blocks.css";

const serverSound = () => false;

type Page = "home" | "dashboard" | "leaderboard";

type TopBarProps = {
  active: Page | null;
  signedIn: boolean;
  hrefs: Record<Page, string>;
  githubHref: string;
  // null until the star count loads, or when it fails: the key then reads plain "GitHub".
  stars: number | null;
  // false on a page that is not the reader's own, like a share link: no Sign in or Sign out.
  account?: boolean;
  onSignIn?: () => void;
  onSignOut?: () => void;
};

export function TopBar({ active, signedIn, hrefs, githubHref, stars, account = true, onSignIn, onSignOut }: TopBarProps) {
  const { green } = useTheme();
  const sound = useSyncExternalStore(onSoundChange, soundEnabled, serverSound);
  const icons = {home: Home, dashboard: Grid, leaderboard: Trophy};
  const links: [Page, string][] = [
    ["home", copy("vu1.top.home")],
    ["dashboard", copy("vu1.top.dashboard")],
    ["leaderboard", copy("vu1.top.leaderboard")],
  ];
  return (
    <header data-vu1="topbar">
      <span data-vu1="brand">
        <span data-vu1="led" data-on="" aria-hidden />
        {green ? copy("matrix.brand") : copy("vu1.device.name")}
      </span>
      <nav data-vu1="nav" data-vu1-cap="" aria-label={copy("vu1.top.nav_aria")}>
        {links.filter(([page]) => !green || page !== (signedIn || active === "dashboard" ? "home" : "dashboard")).map(([page, label]) => {
          const NavIcon = icons[page];
          return (
          <a key={page} href={hrefs[page]} aria-current={active === page ? "page" : undefined}>
            <span data-vu1="led" data-on={active === page || undefined} aria-hidden />
            {green && <NavIcon/>}{label}
          </a>
        );})}
      </nav>
      <div data-vu1="tools" data-vu1-cap="">
        <Preferences />
        <a data-kit="button" data-tone="secondary" data-vu1="gh" href={githubHref} target="_blank" rel="noopener noreferrer">
          <LogoGithub size={16} aria-hidden />
          {copy("vu1.top.github")}
          {stars == null ? null : (
            <>
              <span data-vu1="star">{copy("vu1.top.star")}</span>
              <span>{stars}</span>
            </>
          )}
          <span className="sr-only">{copy("vu1.top.new_tab")}</span>
        </a>
        {!account ? null : signedIn ? (
          <Button onClick={onSignOut}>{copy("vu1.top.sign_out")}</Button>
        ) : (
          <Button onClick={onSignIn}>{copy("vu1.top.sign_in")}</Button>
        )}
        <KeyTip label={copy("vu1.top.sound")}>
          <Button round aria-label={copy("vu1.top.sound")} aria-pressed={sound} onClick={() => setSoundEnabled(!sound)}>
            <Icon name={sound ? "volume" : "volume-mute"} />
          </Button>
        </KeyTip>
      </div>
    </header>
  );
}
