/* eslint-disable react/prop-types */
import React,{useEffect,useId,useRef,useState} from "react";
import {haptic} from "../hardware/lib/haptics";
import {Checkmark,ChevronDown} from "@carbon/icons-react";

export function Choice({label,value,options,onChange}){
  const root=useRef(null),trigger=useRef(null),id=useId();
  const [open,setOpen]=useState(false);
  const selected=Math.max(0,options.findIndex(o=>o.value===value));
  useEffect(()=>{
    if(!open)return;
    function outside(e){if(!root.current?.contains(e.target))setOpen(false);}
    document.addEventListener("pointerdown",outside);
    return ()=>document.removeEventListener("pointerdown",outside);
  },[open]);
  function focus(index){
    root.current.querySelectorAll('[role="menuitemradio"]')[index]?.focus();
  }
  function close(){
    setOpen(false);
    trigger.current.focus({preventScroll:true});
  }
  function keyboard(e){
    if(e.key==="Escape"){close();return;}
    const index=Number(e.target.dataset.index??selected);
    const n=options.length;
    const next={ArrowRight:(index+1)%n,ArrowLeft:(index+n-1)%n,ArrowDown:(index+1)%n,ArrowUp:(index+n-1)%n,Home:0,End:n-1}[e.key];
    if(next==null)return;
    e.preventDefault();
    if(open)focus(next);else setOpen(true);
  }
  return <div className="mg-choice" ref={root} onKeyDown={keyboard}
    onBlur={e=>{if(!e.currentTarget.contains(e.relatedTarget))setOpen(false);}}>
    <button data-kit="button" ref={trigger} type="button" aria-label={label+" · "+options[selected]?.label}
      aria-expanded={open} aria-controls={open?id:undefined} aria-haspopup="menu" onClick={()=>setOpen(!open)}>
      {options[selected]?.label}<ChevronDown size={14}/>
    </button>
    {open&&<div role="menu" aria-label={label} id={id}>
      {options.map((o,i)=><button type="button" key={o.value} data-index={i} role="menuitemradio"
        aria-checked={i===selected} tabIndex={-1} autoFocus={i===selected}
        onClick={()=>{close();if(value!==o.value){haptic("selection");onChange(o.value);}}}>
        {o.label}{i===selected&&<Checkmark size={14}/>}
      </button>)}
    </div>}
  </div>;
}
