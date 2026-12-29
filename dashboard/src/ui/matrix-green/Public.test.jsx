import React from "react";
import {fireEvent,render,screen,within} from "@testing-library/react";
import {afterEach,describe,it,expect,vi} from "vitest";
import {Choice} from "./Choice";
import {cost} from "../vu1/format";
import Dashboard from "./Dashboard";
import Ranking from "./Ranking";
import Public from "./Public";

describe("Matrix Green public views",()=>{
  afterEach(()=>vi.unstubAllGlobals());
  it("links directly to the original landing auth route",()=>{
    const {container}=render(<Public active="home" signUpUrl="/sign-up"/>);
    expect(container.querySelector(".mg-primary").getAttribute("href")).toBe("/sign-up");
    expect(container.querySelector('a[href="#login"]')).toBeNull();
  });

  it("uses total tokens and the loaded first page for the podium",()=>{
    vi.stubGlobal("matchMedia",query=>({matches:query.includes("prefers-reduced-motion")}));
    const entries=[
      {rank:1,display_name:"Mint",other_tokens:123,total_tokens:456},
      {rank:2,display_name:"Lime",other_tokens:42,total_tokens:222},
    ];
    const board={data:{total_entries:2,total_pages:1}};
    const {container}=render(<Ranking period="week" entries={entries} board={board} page={1} above={[]} me={null}/>);
    expect(container.querySelector(".mg-podium strong").textContent).toBe("456");
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(within(screen.getByRole("table")).getByText("456")).toBeTruthy();
    expect(container.querySelectorAll(".mg-podium section")).toHaveLength(2);
  });

  it("preserves tied places without promoting the fourth rank",()=>{
    const entries=[1,1,2,3,4].map((rank,i)=>({rank,display_name:String(i),total_tokens:100-rank}));
    const board={data:{total_entries:5,total_pages:1}};
    const {container}=render(<Ranking entries={entries} board={board} page={1} above={[]} me={null}/>);
    expect(Array.from(container.querySelectorAll(".mg-podium section"),el=>el.dataset.rank)).toEqual(["1","1","2","3"]);
  });

  it("marks a pinned row with its own rank on later pages",()=>{
    const board={data:{page:2,total_entries:12,total_pages:2}};
    const {container}=render(<Ranking board={board} entries={[{rank:11,total_tokens:2}]} page={2}
      above={[]} me={{rank:6,total_tokens:7}} handle="Mint"/>);
    expect(container.querySelector("tbody tr[data-me]").dataset.rank).toBe("6");
    expect(container.querySelector("tbody tr:last-child").dataset.rank).toBe("11");
  });

  it("moves menu focus with arrows and returns focus on Escape",()=>{
    const options=[{value:"a",label:"A"},{value:"b",label:"B"}];
    render(<Choice label="metric" value="a" onChange={vi.fn()} options={options}/>);
    const button=screen.getByRole("button");
    fireEvent.click(button);
    const [a,b]=screen.getAllByRole("menuitemradio");
    fireEvent.keyDown(a,{key:"ArrowDown"});
    expect(document.activeElement).toBe(b);
    fireEvent.keyDown(b,{key:"Escape"});
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(button);
  });
});

describe("Matrix Green dashboard parity",()=>{
  const props={
    name:"test-user", rangeLabel:"2026-01", period:"week", dateKey:"day",
    rows:[], summary:{}, breakdown:{sources:[]}, rank:4,
    identity:{owner:false,since:"2025-01-01",activeDays:12,subscriptions:["Test plan"]},
  };

  it("filters actual clients without changing global readings and falls back when a client disappears",()=>{
    const client=(source,model,count)=>{
      const totals={billable_total_tokens:count};
      return {source,totals,models:[{model,totals}]};
    };
    const breakdown={sources:[client("opencode","deepseek/deepseek-v4",7),client("claude","mimo-v2.5-pro",3)]};
    const {container,rerender}=render(<Dashboard {...props} breakdown={breakdown} screen="readout"/>);
    expect(container.querySelector(".mg-scope")).toBeNull();
    const choose=()=>fireEvent.click(container.querySelector(".mg-choice>button"));
    choose();
    expect(screen.getAllByRole("menuitemradio")).toHaveLength(3);
    fireEvent.click(screen.getByRole("menuitemradio",{name:"OpenCode"}));
    expect(container.querySelector(".mg-hero strong span").getAttribute("aria-label")).toBe("7");
    expect(container.querySelectorAll(".mg-model")).toHaveLength(1);
    expect(container.querySelector(".mg-logo").getAttribute("src")).toContain("deepseek");
    for(const card of ["recent","trend","activity"]){
      expect(container.querySelector(".mg-"+card+" .mg-scope")).toBeTruthy();
    }
    choose();
    expect(screen.getAllByRole("menuitemradio")).toHaveLength(3);
    rerender(<Dashboard {...props} period="month" breakdown={{sources:breakdown.sources.slice(1)}} screen="readout"/>);
    expect(container.querySelector(".mg-scope")).toBeNull();
    expect(container.querySelector(".mg-logo").getAttribute("src")).toContain("xiaomimimo");
  });

  it("shows visitor identity and recent usage without owner actions",()=>{
    const {container}=render(<Dashboard {...props} screen="readout" publicMode/>);
    expect(container.querySelectorAll(".mg-metrics>div")).toHaveLength(1);
    expect(container.querySelector(".mg-metrics b span").getAttribute("aria-label")).toBe(cost(null));
    expect(screen.getByText("Test plan")).toBeTruthy();
    expect(screen.queryByRole("switch")).toBeNull();
    expect(container.querySelectorAll(".mg-recent dl")).toHaveLength(4);
    expect(container.querySelectorAll(".mg-head>button")).toHaveLength(1);
  });

  it("keeps the name, range and rank in the capture without the identity strip",()=>{
    const ref=React.createRef();
    render(<Dashboard {...props} screen="readout" deviceRef={ref} isCapturing/>);
    for(const label of [props.name,props.rangeLabel,"#4"])expect(ref.current.textContent).toContain(label);
    expect(ref.current.querySelectorAll(".mg-metrics>div")).toHaveLength(5);
    expect(ref.current.textContent).not.toContain("Test plan");
    expect(ref.current.querySelector('[data-vu1="identity"]')).toBeNull();
  });

  it("retains source and owner controls when the main readout is unavailable",()=>{
    const {container}=render(<Dashboard {...props} identity={{owner:true}} screen="empty" state={<div data-testid="empty"/>}/>);
    expect(screen.getByTestId("empty")).toBeTruthy();
    expect(screen.getByRole("switch")).toBeTruthy();
    expect(container.querySelector(".mg-models .mg-choice")).toBeTruthy();
    expect(container.querySelector(".mg-trend")).toBeNull();
  });
});
