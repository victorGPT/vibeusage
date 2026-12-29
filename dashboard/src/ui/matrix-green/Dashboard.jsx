/* eslint-disable react/prop-types */
import React, {useMemo} from "react";
import {Calendar, Trophy, ChartLine, Grid, DataBase, ArrowDownLeft, ArrowUpRight, Activity as Pulse, CurrencyDollar, Cube, Share, Terminal, Layers} from "@carbon/icons-react";
import { copy } from "../../lib/copy";
import { IdentityStrip } from "../vu1/IdentityStrip";
import { StatMinis } from "../vu1/StatMinis";
import { Segment } from "../vu1/SourceSegment";
import { pointLabel, periodOptions, sourceLabel } from "../vu1/labels";
import { abbr, cost, num, tokens } from "../vu1/format";
import { KeyTip } from "../vu1/KeyTip";
import { Activity, Count, Signal, Spark, Trend } from "./Charts";
import { sourceSlice } from "../vu1/derive";
import { Breakdown } from "./Breakdown";

function Summary({summary,rows,instant,dateKey,breakdown,source,publicMode}) {
  // The trend endpoint supplies all-client buckets only. Never present them as one client's history.
  const points=useMemo(()=>source==="all"?rows:[],[rows,source]);
  const totals=breakdown.sources??[];
  function reading(key){
    if(key==="total_cost_usd")return num(summary[key]);
    if(source==="all")return summary[key];
    if(!totals.length||totals.some(s=>s.totals?.[key]==null))return null;
    return totals.reduce((sum,s)=>sum+num(s.totals[key]),0);
  }
  const values=useMemo(()=>{return points.map(p=>p.future?0:tokens(p));},[points]);
  const peak=values.indexOf(Math.max(0,...values));
  const metrics=[
    ["input_tokens",copy("matrix.input"),ArrowDownLeft,"green"],
    ["output_tokens",copy("matrix.output"),ArrowUpRight,"blue"],
    ["cached_input_tokens",copy("matrix.cached"),DataBase,"purple"],
    ["reasoning_output_tokens",copy("matrix.reasoning"),Pulse,"pink"],
    ["total_cost_usd",copy("matrix.usd"),CurrencyDollar,"gold"]
  ];
  const history=points.filter(p=>{return !p.future&&!p.missing;});
  return <section className="mg-summary">
    <div className="mg-hero">
      {Boolean(points.length)&&<Signal values={values} labels={points.map(p=>p.future?null:String(p[dateKey]).replace("T"," ").slice(0,16))} instant={instant}/>}
      <div title={copy("matrix.hint")}><span><Layers/> {copy("matrix.total")}{source!=="all"&&" · "+sourceLabel(source)}</span>
        <strong><Count value={tokens(summary)} instant={instant}/></strong>
        {Boolean(values[peak]) && <div className="mg-peak">
          <b><Pulse/>{abbr(values[peak])}</b>{copy("vu1.stats.peak",{date:pointLabel(points[peak],dateKey)})}
        </div>}
      </div>
      {Boolean(points.length)&&<small><Pulse/> {copy("matrix.signal")}</small>}
    </div>
    <div className="mg-metrics" data-public={publicMode}>{(publicMode?metrics.slice(-1):metrics).map(([key,label,Icon,ink],index)=>
      <div key={key} style={{"--ink":"var(--mg-"+ink+")"}}>
        {key==="total_cost_usd"?
          <KeyTip label={copy("vu1.usage.cost_hint")} toggleable><span tabIndex={0}><Icon/>{label}</span></KeyTip>:
          <span><Icon/>{label}</span>}
        <b><Count smooth value={reading(key)} format={key==="total_cost_usd"?cost:abbr} instant={instant}/>
          {!publicMode&&history.length>1&&history.every(p=>{return p[key]!=null;})&&<Spark field={key} {...{points,index,instant}}/>}
        </b>
      </div>)}</div>
  </section>;
}

export default function Dashboard({top,upgrade,deviceRef,period,onPeriod,rangeLabel,screen,state,rows,dateKey,summary:allTotals,
  breakdown:allModels,rolling,heatmap,identity,name,rank,share,install,publicMode,screenshotMode,isCapturing,mockEnabled}) {
  const [selected,onSource]=React.useState("all");
  const clients=["all",...new Set((allModels?.sources??[]).map(s=>s.source).filter(Boolean))];
  const source=clients.includes(selected)?selected:"all";
  const {breakdown,totals}=sourceSlice(allModels,source);
  const summary=totals??allTotals;
  const instant=screenshotMode||isCapturing;
  const readout=screen==="readout";
  const scope=source==="all"?null:copy("matrix.all");
  return <div className="mg-dashboard">
    {top}
    <div className="mg-head">
      <h1>{copy("matrix.overview")}</h1>
      {upgrade}
      <Segment label={copy("vu1.period.label")} options={periodOptions()} value={period} onChange={onPeriod}/>
      <time><Calendar/>{rangeLabel}</time>
      {!publicMode&&<button data-kit="button" data-tone="secondary" aria-label={copy("vu1.keys.install_aria")} onClick={install}><Terminal/>{copy("matrix.install")}</button>}
      <button data-kit="button" data-tone="primary" aria-label={copy("vu1.keys.share_aria")} aria-busy={isCapturing||undefined} className="mg-accent" onClick={share} disabled={isCapturing}><Share/>{copy("matrix.share")}</button>
    </div>
    <main ref={deviceRef} className="mg-board" data-readout={readout}>
        {readout?<Summary {...{summary,rows,instant,dateKey,breakdown,source,publicMode}}/>:state}
        <section className="mg-person">
          <h2>
            <svg className="mg-avatar" viewBox="0 0 14 14" fill="currentColor" aria-hidden>
              <path fillRule="evenodd" d="M3 3h1v1H3zm7 0h1v1h-1zM4 4h1v1h4V4h1v1h1v1h1v1h1v4h-1V8h-1v3H9v-1H5v1H3V8H2v3H1V7h1V6h1V5h1zm0 3v1h1V7zm5 0v1h1V7z"/>
            </svg>
            <span title={name}>{name}</span>
          </h2>
          {instant?<time>{rangeLabel}</time>:<div data-screenshot-exclude="true"><IdentityStrip {...identity}/></div>}
          {readout&&<div className="mg-rank" title={scope??undefined}><Trophy/>{copy("matrix.rank")}
            <b>{rank==null?copy("shared.placeholder.short"):"#"+rank}</b>
            {mockEnabled&&<small>{copy("matrix.demo")}</small>}
          </div>}
        </section>
        <section className="mg-recent"><h2><Layers/>{copy("matrix.recent")}{scope&&<span className="mg-scope">{scope}</span>}</h2>
          <StatMinis {...{rows,dateKey,rolling}}/>
        </section>
        {readout&&<section className="mg-trend"><h2><ChartLine/>{copy("matrix.trend")}{scope&&<span className="mg-scope">{scope}</span>}</h2>
          <Trend {...{rows,dateKey}}/>
        </section>}
        <Breakdown {...{breakdown,instant,source,onSource,clients,period}} icon={<Cube/>}/>
        {readout&&<Activity scope={scope} weeks={heatmap?.weeks??[]} icon={<Grid/>}/>}
    </main>
  </div>;
}
