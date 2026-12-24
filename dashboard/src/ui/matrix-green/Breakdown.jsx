/* eslint-disable react/prop-types */
import React, { useLayoutEffect, useRef } from "react";
import { copy } from "../../lib/copy";
import { groupByModel } from "../vu1/grouping";
import { cost, abbr } from "../vu1/format";
import { sourceLabel } from "../vu1/labels";
import { ModelMark } from "./ModelMark";
import { Count, tween } from "./Charts";

import { KeyTip } from "../vu1/KeyTip";
import { Choice } from "./Choice";

function modelStyle(key) {
  if (/sonnet/i.test(key)) return "purple";
  if (/claude/i.test(key)) return "orange";
  if (/gemini/i.test(key)) return "blue";
  if (/gpt|codex/i.test(key)) return "green";
  return "muted";
}

export function distribution(breakdown) {
  const names=Object.fromEntries((breakdown.sources??[]).map(s=>[s.source??"",sourceLabel(s.source??"")]));
  const groups=groupByModel(breakdown,names);
  const total=groups.reduce((sum,g)=>sum+g.tokens,0);
  return groups.map(group=>({
    ...group,amount:group.tokens,percent:group.tokens/total*100,
    label:group.label==="unknown"?copy("matrix.unknown"):group.label,
    ink:modelStyle(group.key)
  }));
}

const percent=n=>n.toFixed(1)+"%";
function Model({item,index,instant}) {
  const row=useRef(null),bar=useRef(null),last=useRef(0),top=useRef(null);
  useLayoutEffect(()=>{
    const el=row.current;
    const y=el.offsetTop;
    const delta=top.current==null?0:top.current-y;
    const from=last.current;
    top.current=y;
    return tween(t=>{
      last.current=from+(item.percent-from)*t;
      bar.current.style.width=last.current+"%";
      el.style.transform=t===1?"":"translateY("+delta*(1-t)+"px)";
    },instant);
  },[index,item.percent,instant]);
  const clients=item.detail.join(", ");
  return <div role="row" className="mg-model" ref={row} style={{"--ink":"var(--mg-"+item.ink+")","--delay":index*.19+"s"}}>
    <span role="cell"><ModelMark model={item.key}/><KeyTip label={item.label} toggleable><span tabIndex={0}>{item.label}</span></KeyTip></span>
    <KeyTip label={clients} toggleable><small role="cell" tabIndex={0}>{clients}</small></KeyTip>
    <Count role="cell" value={item.amount} format={abbr} instant={instant}/>
    <Count role="cell" value={item.cost} format={cost} instant={instant}/>
    <Count role="cell" value={item.percent} format={percent} instant={instant}/>
    <div className="mg-track" aria-hidden><i ref={bar}/></div>
  </div>;
}

export function Breakdown({breakdown,instant,icon,source,onSource,clients,period}) {
  const rows=distribution(breakdown);
  const list=useRef(null);
  useLayoutEffect(()=>{
    if(list.current)list.current.scrollTop=0;
  },[source,period]);
  return <section className="mg-models">
    <h2>{icon}{copy("matrix.models")}
      <Choice label={copy("vu1.source.label")} value={source} onChange={onSource}
        options={clients.map(value=>({value,label:value==="all"?copy("matrix.all"):sourceLabel(value)}))}/>
    </h2>
    {rows.length?<div className="mg-model-list" ref={list} tabIndex={0} role="table" aria-label={copy("vu1.models.aria")}>
      <div role="row" className="sr-only">
        <span role="columnheader">{copy("vu1.models.model")}</span>
        <span role="columnheader">{copy("vu1.models.cli")}</span>
        <span role="columnheader">{copy("vu1.models.tokens")}</span>
        <span role="columnheader">{copy("vu1.models.cost")}</span>
        <span role="columnheader">{copy("vu1.models.share")}</span>
      </div>
      {rows.map((item,index)=><Model key={item.key} {...{item,index,instant}}/>)}
    </div>:copy("matrix.empty")}
  </section>;
}
