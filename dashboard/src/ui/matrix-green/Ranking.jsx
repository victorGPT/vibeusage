/* eslint-disable react/prop-types */
import React from "react";
import {Trophy} from "@carbon/icons-react";
import {copy} from "../../lib/copy";
import {Segment} from "../vu1/SourceSegment";
import {MyRankLcd} from "../vu1/MyRankLcd";
import {Pager} from "../vu1/Pager";
import {num,abbr} from "../vu1/format";
import {pinnedMe} from "../vu1/rank";
import {Count} from "./Charts";

function Person({name,mine}){
  const seed=Array.from(name).reduce((n,c)=>{return (n*31+c.charCodeAt(0))>>>0;},7);
  const color=["green","purple","blue","orange","gold","pink"][seed%6];
  return <span className="mg-persona">
    <svg viewBox="0 0 5 5" aria-hidden fill="currentColor" style={{"--ink":"var(--mg-"+color+")"}}>
      {Array.from({length:25},(_,i)=>{
        const x=i%5,y=Math.floor(i/5);
        if(y%2===0&&Math.sin(seed+y*31+Math.min(x,4-x))<0)return null;
        return <rect key={i} x={x} y={y} width="1" height="1"/>;
      })}
    </svg>
    <span>{name}</span>{mine&&<small>{copy("vu1.myrank.you")}</small>}
  </span>;
}

export default function Ranking({period,choosePeriod,board,entries,above,me,handle,state,page,setPage}){
  const {data}=board;
  const periods=[{value:"week",label:copy("matrix.rankWeek")},{value:"month",label:copy("matrix.rankMonth")},{value:"total",label:copy("matrix.rankAll")}];
  const channels=[{value:"gpt",label:copy("vu1.rank.cli_gpt")},{value:"claude",label:copy("vu1.rank.cli_claude")},{value:"other",label:copy("vu1.rank.cli_other")}];
  const amount=e=>num(e.total_tokens);
  const winners=page===1&&(data?.page??page)===1?entries.filter(e=>[1,2,3].includes(e.rank)):[];
  function name(e){return e.is_me?handle:e.display_name||copy("shared.placeholder.short");}
  function top(e){
    const best=channels.reduce((a,b)=>num(e[b.value+"_tokens"])>num(e[a.value+"_tokens"])?b:a);
    return num(e[best.value+"_tokens"])?best.label:copy("shared.placeholder.short");
  }
  const pinned=pinnedMe(entries,me);
  const rows=pinned?[{...pinned,is_me:true},...entries]:entries;
  const max=Math.max(1,...rows.map(amount));
  return <main className="mg-ranking">
    <h1>{copy("vu1.top.leaderboard")}</h1>
    <div className="mg-row">
      <small>{data?.from&&data?.to&&<>{data.from} — {data.to} · </>}{data&&copy("matrix.developers",{count:data.total_entries})}</small>
      <Segment label={copy("vu1.period.label")} options={periods} value={period} onChange={choosePeriod}/>
    </div>
    {!!winners?.length&&<div className="mg-podium">
      {winners.map((e,i)=><section key={e.user_id??i} data-rank={e.rank} data-n={String(e.rank).padStart(2,"0")}>
        <div><Trophy/>{copy("matrix.no",{rank:String(e.rank).padStart(2,"0")})}</div>
        <Person name={name(e)} mine={e.is_me}/>
        <strong title={String(amount(e))}><Count value={amount(e)} format={abbr}/></strong>
        <small>{copy("matrix.unit")}</small>
      </section>)}
    </div>}
    <MyRankLcd me={me} entries={[...above,...entries]}/>
    <section className="mg-table">
      {state??<table data-vu1="list" aria-label={copy("vu1.rank.aria")}>
        <thead><tr><th>{copy("matrix.position")}</th><th>{copy("matrix.developer")}</th><th data-minor="">{copy("vu1.rank.top_cli")}</th>
          <th>{copy("vu1.rank.tokens")}</th><th data-fill="">{copy("vu1.rank.load")}</th></tr></thead>
        <tbody>{rows.map((e,i)=><tr key={e.user_id??i} data-rank={e.rank} data-me={e.is_me||undefined}>
          <td>#{e.rank}</td><td><Person name={name(e)} mine={e.is_me}/></td><td data-minor="">{top(e)}</td>
          <td title={String(amount(e))}>{abbr(amount(e))}</td>
          <td data-fill=""><span aria-hidden data-vu1="meter" style={{"--share":amount(e)/max}}/></td>
        </tr>)}</tbody>
      </table>}
      {!!data?.total_entries&&<Pager page={data.page??page} pageCount={data.total_pages??page} onPageChange={setPage}/>}
    </section>
  </main>;
}
