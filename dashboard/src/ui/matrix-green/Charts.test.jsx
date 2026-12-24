import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Activity, Signal, Trend } from "./Charts";
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Matrix Green pointer interaction", () => {
  it("tracks the signal ridge, including a single bucket, and clears on leave", () => {
    const arc=vi.fn();
    const noop=()=>{};
    vi.spyOn(HTMLCanvasElement.prototype,"getContext").mockReturnValue({
      arc, scale:noop, clearRect:noop, fillRect:noop, moveTo:noop, lineTo:noop,
      stroke:noop, beginPath:noop, fill:noop, createLinearGradient:()=>({addColorStop:noop}),
    });
    vi.stubGlobal("ResizeObserver",class {
      constructor(cb){this.resize=cb;}
      observe(el){
        Object.defineProperties(el,{clientWidth:{value:100},clientHeight:{value:50}});
        this.resize();
      }
      disconnect(){}
    });
    const {rerender}=render(<Signal values={[51,92]} labels={["first","last"]} instant/>);
    const canvas=screen.getByRole("img");
    const move=x=>fireEvent(canvas,new MouseEvent("pointermove",{clientX:x,bubbles:true}));
    move(12);
    expect(screen.getByRole("tooltip").textContent).toContain("first51");
    move(96);
    expect(screen.getByRole("tooltip").textContent).toContain("last92");
    fireEvent.pointerLeave(canvas);
    expect(screen.queryByRole("tooltip")).toBeNull();
    rerender(<Signal values={[51,0,92,0]} labels={["first","missing","last",null]} instant/>);
    move(65);
    expect(screen.getByRole("tooltip").textContent).toContain("last92");
    move(95);
    expect(screen.queryByRole("tooltip")).toBeNull();
    const single = {values:[77],labels:["day"]};
    rerender(<Signal {...single} instant/>);
    move(60);
    expect(arc.mock.lastCall[0]).toBe(50);
    expect(Number.isFinite(arc.mock.lastCall[1])).toBe(true);
  });

  it("keeps missing days on the time axis and stops before future days", () => {
    const rows=[
      {day:"2026-01-01",input_tokens:17,total_tokens:51},
      {day:"2026-01-02",missing:true},
      {day:"2026-01-03",input_tokens:33,total_tokens:92},
      {day:"2026-01-04",future:true},
    ];
    render(<Trend rows={rows} dateKey="day"/>);
    const chart=screen.getByRole("slider");
    fireEvent.keyDown(chart,{key:"ArrowLeft"});
    expect(chart.getAttribute("aria-valuemax")).toBe("3");
    expect(chart.getAttribute("aria-valuetext")).toContain("2026-01-02");
    fireEvent.keyDown(chart,{key:"Home"});
    expect(screen.getByRole("tooltip").textContent).toContain("2026-01-0151");
    fireEvent.keyDown(chart,{key:"End"});
    expect(screen.getByRole("tooltip").textContent).toContain("2026-01-0392");
    fireEvent.pointerLeave(chart);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("reveals the latest week once and respects manual scrolling",()=>{
    const week=[{day:"2026-01-01",value:4,level:1}];
    const {container,rerender}=render(<Activity weeks={[]}/>);
    const viewport=container.querySelector(".mg-activity");
    Object.defineProperties(viewport,{scrollWidth:{value:800},clientWidth:{value:360}});
    vi.spyOn(HTMLElement.prototype,"getBoundingClientRect").mockImplementation(function(){
      return {right:this.hasAttribute("data-cell")?780:360};
    });
    rerender(<Activity weeks={[week]}/>);
    expect(viewport.scrollLeft).toBeGreaterThan(420);
    viewport.scrollLeft=115;
    const refreshed=[week.map(cell=>({...cell}))];
    rerender(<Activity weeks={refreshed}/>);
    expect(viewport.scrollLeft).toBe(115);
  });

  it("keeps the selected day after pointer exit without opening a detail view", () => {
    render(<Activity weeks={[[{day:"2026-01-01",value:0,level:0},{day:"2026-01-02",value:17,level:1}]]}/>);
    const day=screen.getAllByRole("button")[0];
    const read=screen.getByRole("status");
    expect(read.textContent).toContain("2026-01-02");
    fireEvent.pointerEnter(day);
    fireEvent.pointerLeave(day);
    expect(read.textContent).toContain("2026-01-01");
    fireEvent.click(day);
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
