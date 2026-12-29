import React from "react";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Preferences, ThemeProvider } from "./Theme";
import { detectLocale, getLocale, setLocale } from "./locale";
import { copy } from "../lib/copy";
import { pointLabel, periodOptions } from "../ui/vu1/labels";

afterEach(() => { cleanup(); setLocale("en"); localStorage.clear(); });
describe("language preferences", () => {
  it("prefers saved choices and recognizes simplified Chinese", () => {
    expect(detectLocale("en",["zh-CN"])).toBe("en");
    expect(detectLocale("invalid",["de","zh-Hans-CN"])).toBe("zh-CN");
    expect(detectLocale(null,["zh-TW"])).toBe("en");
  });
  it("changes language independently of theme", () => {
    setLocale("en");
    render(<ThemeProvider><Preferences/></ThemeProvider>);
    fireEvent.click(screen.getByText("Matrix Green"));
    fireEvent.click(screen.getByText("中文"));
    expect(getLocale()).toBe("zh-CN");
    expect(screen.getByText("VU-1")).toBeTruthy();
    expect(localStorage.getItem("vibeusage.ui.locale")).toBe("zh-CN");
    expect(periodOptions()[1].label).toBe("本周");
    expect(pointLabel({day:"2026-12-01"},"day")).toContain("12月");
    fireEvent.click(screen.getByText("EN"));
    expect(periodOptions()[1].label).toBe("Week");
  });
  it("keeps CLI commands unchanged and interpolates localized text", () => {
    const key="dashboard.install.cmd.init_link_code";
    const args={link_code:"example"};
    expect(copy(key,args,"en")).toBe(copy(key,args,"zh-CN"));
    expect(copy("vu1.board.users",{count:5},"zh-CN")).toBe("5 位用户");
  });
});
