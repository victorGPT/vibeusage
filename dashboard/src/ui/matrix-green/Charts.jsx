import { useLocale } from "../../preferences/locale";
/* eslint-disable react/prop-types */
import React, { useCallback, useId, useLayoutEffect, useRef, useState } from "react";
import { copy } from "../../lib/copy";
import { abbr, full, tokens } from "../vu1/format";
import { pointLabel } from "../vu1/labels";
import { stepDay, monthLabel, dateCell } from "../vu1/derive";

export function tween(draw, instant, smooth=false) {
  if (instant || !window.requestAnimationFrame || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
    draw(1);
    return;
  }
  const start = performance.now();
  let id;
  function tick(now) {
    const t = Math.min(1, Math.max(0, (now-start)/(smooth?480:660)));
    draw(smooth?t*t*(3-2*t):1-(1-t)**3);
    if (t < 1) id = requestAnimationFrame(tick);
  }
  tick(start);
  return () => cancelAnimationFrame(id);
}

export function Count({ value, format = full, instant, smooth, role }) {
  const locale = useLocale();
  const ref = useRef(null);
  const last = useRef(0);
  useLayoutEffect(() => {
    if (value == null) return;
    const from = last.current;
    return tween(t => {
      last.current = t === 1 ? +value : from + (value-from)*t;
      ref.current.textContent = format(format === full ? Math.round(last.current) : last.current);
    }, instant, smooth);
  }, [value, format, instant, smooth, locale]);
  return value == null ? copy("shared.placeholder.short") : <span role={role} ref={ref} aria-label={format(value)} />;
}

export function signalProfile(values,columns){
 if (!values.length || columns < 2) return Array(columns).fill(0);
 const max=Math.max(0,...values),sum=values.reduce((a,b)=>a+b,0)
 const strength=1-Math.exp(-Math.log1p(sum/1e6)/3.5)
 const height=max? .43+.41*strength:0
 const n=values.length, width=Math.max(.036,.54/n)
 const peaks=values.map((v,i)=>({center:n === 1 ? 0.5 : i/(n-1),level:max?v/max:0}))
 // A smooth envelope keeps fine-grained series legible without moving the global maximum.
 const ridge=Array.from({length:columns},(_,i)=>{
  const u=(i/(columns-1)-.09)/.84
  let best=0
  for(const p of peaks){
   const d=(u-p.center)/width
   if(Math.abs(d)<3) best=Math.max(best,p.level*Math.exp(-d*d*.68))
  }
  return best
 })
 const radius=Math.max(1,Math.round(columns*width*.32))
 const soft=ridge.map((v,i)=>{
  let a=0
  for(let j=-radius;j<=radius;j++)a+=ridge[Math.max(0,Math.min(columns-1,i+j))]*(radius+1-Math.abs(j))
  return a/((radius+1)**2)
 })
 const top=Math.max(...soft)||1
 return soft.map(v=>height*v/top)
}

// Keep the tooltip outside the canvas and SVG so its text stays sharp at any scale.
function useTip() {
  const ref=useRef(null);
  const hide=useCallback(()=>{ if(ref.current) ref.current.hidden=true; },[]);
  function show({clientX,clientY},label,value){
    const tip=ref.current;
    if(tip.hidden){
      tip.closest(".mg-board")?.querySelectorAll(".mg-tip:not([hidden])").forEach(other=>{
        other.hidden=true;
      });
    }
    tip.firstElementChild.textContent=label;
    tip.lastElementChild.textContent=Number(value)?copy("matrix.amount",{amount:full(value)}):dayText(label,value);
    tip.firstElementChild.hidden=!Number(value);
    tip.hidden=false;
    tip.style.left=Math.max(4,Math.min(innerWidth-tip.offsetWidth-10,clientX+14))+"px";
    tip.style.top=Math.max(6,clientY-78)+"px";
  }
  const node=<div className="mg-tip" ref={ref} role="tooltip" hidden data-screenshot-exclude="true"><span/><b/></div>;
  return {show,hide,node};
}

function rand(i){const x=Math.sin(i*872.39+91.21)*4321;return x-Math.floor(x);}

export function Signal({ values, labels, instant }) {
  const canvas=useRef(null),last=useRef([]),cursor=useRef(null);
  const {show,hide,node}=useTip();
  useLayoutEffect(()=>{
    const c=canvas.current;
    if (!window.ResizeObserver) return;
    const ctx=c.getContext("2d");
    if(!ctx)return;
    let stop,hover=-1;
    function resize(){
      const w=c.clientWidth,h=c.clientHeight;
      if(!w||!h)return;
      stop?.();
      const mobile=w<650, left=mobile?0:Math.max(.30,Math.min(.46,315/w)),span=w*(1-left);
      const cols=Math.max(2,Math.ceil(span/(mobile?3.5:4.4))),rows=66;
      const next=signalProfile(values,cols),from=last.current;
      const d=Math.min(devicePixelRatio||1,2);
      c.width=w*d;c.height=h*d;ctx.scale(d,d);
      const style=getComputedStyle(c);
      const ink=name=>{return style.getPropertyValue("--mg-"+name).trim();};
      const grid=ctx.createLinearGradient(w*left,0,w*.8,0);
      grid.addColorStop(0,"transparent");grid.addColorStop(1,ink("grid"));
      const green=ink("green"),signal=ink("signal"),guide=ink("guide"),point=ink("point");
      const dots=[]
      for(let j=0;j<rows;j++){
        const z=j/(rows-1)
        for(let k=0;k<cols;k++){
          const t=k/(cols-1),noise=rand(k*51+j)
          const fade=Math.min(1,t*10)
          const shift=z*(.075+.025*Math.sin(t*12))
          const x=w*left+span*(t+shift)
          if(x>w)continue
          dots.push({k,x,z,depth:Math.exp(-z*z*3.7),base:.90+.22*z,
           wave:z*(.092*Math.sin(t*18-z*6)+.062*Math.cos(t*25+z*9))+.009*noise,
          alpha:fade*(.33+.62*Math.cos(z*9+t*6)**2)*(.62+noise*.38),size:.72+.45*z})
        }
      }
      function paint(profile){
        last.current=profile;
        ctx.clearRect(0,0,w,h)
        ctx.strokeStyle=grid;ctx.lineWidth=.65;ctx.beginPath()
        for(let x=w-25;x>w*left;x-=42){ctx.moveTo(x,0);ctx.lineTo(x,h)}
        for(let y=16;y<h;y+=38){ctx.moveTo(w*left,y);ctx.lineTo(w,y)}
        ctx.stroke()
        ctx.fillStyle=green
        for(let k=0;k<110;k++){ctx.globalAlpha=rand(k+20)*.45;ctx.fillRect(w*left+span*rand(k),h*rand(k+201),1.4,1.4)}
        const intensity=profile.reduce((a,b)=>Math.max(a,b),0)
        ctx.fillStyle=signal
        for(const dot of dots){
         const amp=profile[dot.k]
         const y=h*(dot.base-amp*dot.depth+dot.wave*intensity)
         if(y>=h)continue
         ctx.globalAlpha=dot.alpha*(.24+.54*intensity+amp*.34)*(mobile?Math.min(1,Math.max(.03,y/h*1.8-.42)):1)
         const size=dot.size+amp*.37
         ctx.fillRect(dot.x-size,y-size,2*size,2*size)
        }
        ctx.globalAlpha=1
        if(hover>=0){
         const t=values.length===1 ? .5 : .09+.84*hover/(values.length-1)
         const x=w*left+span*t,y=h*(.9-profile[Math.round(t*(cols-1))])
         ctx.fillStyle=guide;ctx.fillRect(x,y,1,h-y)
         ctx.beginPath();ctx.arc(x,y,4,0,Math.PI*2);ctx.fillStyle=point;ctx.fill()
        }
      }
      cursor.current={left,span,select(i){
        if(i!==hover){hover=i;paint(last.current);}
      }};
      stop=tween(t=>{
        paint(t===1?next:next.map((v,i)=>from[i]+(v-from[i])*t));
      },instant||from.length!==cols,true);
    }
    const observer=new ResizeObserver(resize);
    observer.observe(c);
    return ()=>{observer.disconnect();stop?.();cursor.current=null;hide();};
  },[values,instant,hide]);
  const reset=()=>{hide();cursor.current?.select(-1);};
  function move(e){
    const geometry=cursor.current;
    if(!geometry||!values.length)return;
    const {left,span}=geometry;
    const rect=canvas.current.getBoundingClientRect();
    const t=(e.clientX-rect.left-rect.width*left)/span;
    if(t<.045){reset();return;}
    const i=Math.max(0,Math.min(values.length-1,Math.round((t-.09)/.84*(values.length-1))));
    if(labels[i]==null){reset();return;}
    geometry.select(i);
    show(e,labels[i],values[i]);
  }
  return <>
    <canvas className="mg-signal" role="img" aria-label={copy("matrix.signal")} ref={canvas}
      onPointerMove={move} onPointerDown={move} onPointerLeave={reset} onPointerCancel={reset}/>
    {node}
  </>;
}

export function Spark({points,field,index,instant}) {
  const id=useId().replaceAll(":","");
  const last=useRef(Array(48).fill(0));
  const svg=useRef(null);
  useLayoutEffect(()=>{
    const end=points.findLastIndex(p=>!p.future);
    const values=points.slice(0,end+1).map(p=>Number(p[field]??0));
    const width=90*end/(points.length-1);
    const high=Math.max(...values)||1;
    const target=Array.from({length:48},(_,i)=>{
      const x=i*(values.length-1)/47,k=Math.floor(x);
      return ((1-x+k)*values[k]+(x-k)*(values[k+1]??values[k]))/high;
    });
    const prev=last.current;
    const [,fill,line,glint,head]=svg.current.children;
    return tween(t=>{
      const levels=target.map((v,k)=>prev[k]+(v-prev[k])*t);
      last.current=levels;
      const path=levels.map((v,k)=>(k?"L":"M")+(1+width*k/47).toFixed(1)+" "+(34-v*29).toFixed(1)).join("");
      line.setAttribute("d",path);
      glint.setAttribute("d",path);
      fill.setAttribute("d",path+"V38H1Z");
      head.setAttribute("transform","translate("+(1+width)+" "+(34-levels.at(-1)*29)+")");
    },instant,true);
  },[points,field,instant]);
  return <svg ref={svg} className="mg-spark" aria-hidden viewBox="0 0 96 38" preserveAspectRatio="none"
    style={{"--delay":(-index*.58)+"s"}} data-quiet={instant||!points.some(p=>Number(p[field]))||undefined}>
    <defs><linearGradient id={id} x2="0" y2="1"><stop stopColor="currentColor" stopOpacity=".27"/><stop offset="1" stopColor="currentColor" stopOpacity="0"/></linearGradient></defs>
    <path fill={"url(#"+id+")"}/>
    <path fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round"/>
    <path className="mg-glint" fill="none" stroke="var(--mg-ink)" strokeLinecap="round" strokeWidth="2" pathLength="100"/>
    <g fill="currentColor"><circle className="mg-halo" r="4.5"/><circle r="2.1"/></g>
  </svg>;
}

export function Trend({rows,dateKey}) {
  const last=rows.findLastIndex(row=>{return !row.future;});
  if(last<0)return copy("matrix.empty");
  return <Plot key={dateKey+rows[0][dateKey]} points={rows} dateKey={dateKey} last={last}/>;
}

function Plot({points,dateKey,last}) {
  const id=useId().replaceAll(":","");
  const tip=useTip();
  const box=useRef(null);
  const [[w,h],size]=useState([0,0]);
  const [active,set]=useState(null);
  useLayoutEffect(()=>{
    const el=box.current;
    function measure(){size([el.clientWidth,el.clientHeight]);}
    measure();
    if(!window.ResizeObserver)return;
    const observer=new ResizeObserver(measure);
    observer.observe(el);
    return ()=>observer.disconnect();
  },[]);
  const data=points.slice(0,last+1).map(tokens);
  const n=points.length, max=Math.max(1,...data);
  const unit=10**Math.floor(Math.log10(max/4)),top=Math.ceil(max/4/unit)*4*unit;
  const L=42,R=Math.max(L+1,w-22),B=Math.max(10,h-27),T=9;
  const X=i=>n===1?(L+R)/2:L+(R-L)*i/(n-1);
  const Y=v=>B-(B-T)*v/top;
  const line=data.map((v,i)=>{return (i?"L":"M")+X(i)+" "+Y(v);}).join(" ");
  const count=Math.min(w<450?4:7,n);
  const at=Math.min(active??last,last);
  const label=i=>dateCell(String(points[i][dateKey]),dateKey);
  function select(i,e){
    const rect=box.current.getBoundingClientRect();
    set(i);
    tip.show(e??{clientX:rect.left+X(i),clientY:rect.top+Y(data[i])},label(i),data[i]);
  }
  function move(e){
    const x=e.clientX-box.current.getBoundingClientRect().left;
    const i=Math.max(0,Math.round((x-L)/(R-L)*(n-1)));
    if(i>last)reset();else select(i,e);
  }
  function reset(){set(null);tip.hide();}
  function keyDown(e){
    const next={Home:0,End:last,ArrowLeft:at-1,ArrowRight:at+1,ArrowUp:at+1,ArrowDown:at-1}[e.key];
    if(e.key==="Escape")reset();
    if(next==null)return;
    e.preventDefault();
    select(Math.max(0,Math.min(last,next)));
  }
  const color="var(--mg-green)";
  return <div className="mg-line" ref={box} style={{color}}
    role="slider" tabIndex={0} aria-label={copy("matrix.trend")} aria-valuemin={1} aria-valuemax={last+1} aria-valuenow={at+1}
    aria-valuetext={dayText(label(at),data[at])}
    onPointerMove={move} onPointerDown={move} onPointerLeave={reset} onPointerCancel={reset}
    onKeyDown={keyDown} onFocus={e=>{if(e.currentTarget.matches(":focus-visible"))select(at);}} onBlur={reset}>
    <svg width="100%" height="100%" aria-hidden>
      <defs><linearGradient id={id} x2="0" y2="1"><stop stopColor="currentColor" stopOpacity=".32"/><stop offset="1" stopColor="currentColor" stopOpacity=".012"/></linearGradient></defs>
      {[0,1,2,3,4].map(i=>{
        const val=top*i/4,y=Y(val);
        return <g key={i}><text fill="currentColor" x="0" y={y+4}>{abbr(val)}</text>
          <path stroke="var(--mg-line)" strokeDasharray="3 5" d={`M${L} ${y}H${R}`}/></g>;
      })}
      {Array.from({length:count},(_,j)=>{
        const i=count===1?0:Math.round((n-1)*j/(count-1));
        const tag=dateKey==="day"?label(i).slice(5).replace("-","/"):dateKey==="hour"?pointLabel(points[i],dateKey):label(i).slice(2).replace("-","/");
        return <text fill="currentColor" key={i} x={X(i)} y={h-3} textAnchor="middle">{tag}</text>;
      })}
      <path d={line+" V"+B+" H"+X(0)+"Z"} fill={"url(#"+id+")"}/>
      <path d={line} fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinejoin="round"/>
      <g className="mg-marker" transform={`translate(${X(at)} ${Y(data[at])})`}>
        <path stroke="currentColor" opacity=".55" strokeDasharray="3 4" d={"M0 0V"+(B-Y(data[at]))}/>
        <circle r="10" fill="currentColor" opacity=".16"/>
        <circle r="4.5" fill="currentColor" stroke="var(--mg-ink)" strokeWidth="1.5"/>
      </g>
    </svg>
    {tip.node}
  </div>;
}

function dayText(date,value) {
  return Number(value)?copy("vu1.heat.day",{date,value:abbr(value)}):copy("vu1.heat.day_none",{date});
}

export function Activity({weeks,icon,scope}) {
  const tip=useTip();
  const [at,set]=useState(null);
  const weekday=new Intl.DateTimeFormat(useLocale(),{weekday:"narrow",timeZone:"UTC"});
  const cells=weeks.flatMap(week=>Array.from({length:7},(_,i)=>week[i]??null));
  const months=weeks.map(w=>w.find(Boolean)?.day?.slice(0,7));
  const change=i=>{return months[i]!==months[i-1];};
  const viewport=useRef(null);
  const latest=cells.findLastIndex(Boolean);
  const current=cells[at]?at:latest;

  // Reveal the latest week on initial overflow, without following hover or
  // undoing manual scrolling when the dashboard refreshes.
  useLayoutEffect(()=>{
    const el=viewport.current;
    if(latest<0||!el)return;
    let overflowing=false;
    function align(){
      const narrow=el.scrollWidth>el.clientWidth;
      if(narrow&&!overflowing){
        const target=el.querySelector('[data-cell="'+latest+'"]');
        if(target)el.scrollLeft+=target.getBoundingClientRect().right-el.getBoundingClientRect().right+16;
      }
      overflowing=narrow;
    }
    align();
    if(!window.ResizeObserver)return;
    const observer=new ResizeObserver(align);
    observer.observe(el);
    return ()=>observer.disconnect();
  },[latest]);
  function keyDown(e){
    if(e.key==="Escape")tip.hide();
    const next=stepDay(cells,current,e.key);
    if(next==null)return;
    e.preventDefault();
    const target=e.currentTarget.querySelector('[data-cell="'+next+'"]');
    if(!target)return;
    target.focus();
    const rect=target.getBoundingClientRect();
    tip.show({clientX:rect.left,clientY:rect.top},cells[next].day,cells[next].value);
  }
  function show(e,cell){
    const rect=e.currentTarget.getBoundingClientRect();
    tip.show(e.type==="focus"?{clientX:rect.left,clientY:rect.top}:e,cell.day,cell.value);
  }
  return <section className="mg-activity" ref={viewport}>
    <h2>{icon}{copy("matrix.activity")}{scope&&<span className="mg-scope">{scope}</span>}
      <output aria-live="polite">{cells[current]&&dayText(cells[current].day,cells[current].value)}</output>
      <small>{copy("matrix.less")} {[0,1,2,3,4].map(level=><i key={level} data-level={level}/>)} {copy("matrix.moreHeat")}</small>
    </h2>
    <div className="mg-weeks" style={{"--weeks":weeks.length||1,"--breaks":months.filter((_,i)=>i&&change(i)).length}} role="group" aria-label={copy("vu1.heat.aria")} onKeyDown={keyDown}>
      <div className="mg-weekdays"><span/>{Array.from({length:7},(_,i)=>{
        const day=weeks.find(w=>{return w[i]?.day;})?.[i].day;
        return <span key={i}>{day && i%2===0 ? weekday.format(new Date(day)) : null}</span>;
      })}</div>
      {weeks.map((week,i)=><div key={i} className={i&&change(i)?"mg-new-month":""}>
        <span>{months[i]&&change(i)&&(i||months[2]===months[0])?monthLabel(months[i]+"-01"):""}</span>
        {cells.slice(i*7,i*7+7).map((cell,j)=>{
          const k=i*7+j;
          if(!cell){return <span key={j}/>;}
          return <button key={j} data-cell={k} data-level={cell.level} tabIndex={current===k?0:-1}
            aria-label={dayText(cell.day,cell.value)} data-cur={k===at||undefined}
            onPointerEnter={()=>set(k)}
            onPointerMove={e=>show(e,cell)} onPointerLeave={tip.hide} onPointerCancel={tip.hide}
            onFocus={e=>{set(k);if(e.currentTarget.matches(":focus-visible"))show(e,cell);}} onBlur={tip.hide}
            onClick={()=>set(k)}/>;
        })}
      </div>)}
    </div>
    {tip.node}
  </section>;
}
