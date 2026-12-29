/* eslint-disable react/prop-types */
import React,{useEffect,useRef} from "react";

function ink(canvas,name){return getComputedStyle(canvas).getPropertyValue("--mg-"+name).trim();}
function rand(i){const x=Math.sin(i*872.39+91.21)*4321;return x-Math.floor(x);}

function orb(cv){
 const w=cv.clientWidth,h=cv.clientHeight,d=Math.min(2,devicePixelRatio||1),r=Math.min(w*.39,h*.445),ctx=cv.getContext('2d')
 cv.width=w*d;cv.height=h*d;ctx.scale(d,d);ctx.translate(w*.51,h*.5)
 const {PI,cos,sin}=Math
 ctx.lineWidth=.8
 for(let i=0;i<3;i++){
 ctx.strokeStyle=ink(cv,'orbit'+i);ctx.beginPath();ctx.setLineDash(i===1?[2,5]:[]);ctx.ellipse(0,0,r*(1.18+i*.08),r*(.48+.21*i),-.43+i*.52,0,PI*2);ctx.stroke()
 }
 ctx.setLineDash([])
 for(let i=0;i<420;i++){ctx.fillStyle='rgba(90,242,149,'+rand(i+61)*.62+')';ctx.fillRect((rand(i)-.5)*w,(rand(i+51)-.5)*h,1.3,1.3)}
 const pts=[]
 for(let j=0;j<110;j++){
 let v=2*PI*j/110
 for(let i=0;i<235;i++){
 let u=PI*2*i/235,rad=.69+.265*cos(v)+.076*sin(3*u+2*v),x=rad*cos(u),y=rad*sin(u),z=.31*sin(v)+.265*cos(3*u+v*.23*Math.sin(v))
 let a=y*.71-z*.704,depth=y*.704+z*.71
 pts.push([(x*.91+a*.414)*r,(a*.91-x*.414)*r,depth,.35+.65*(.5+.5*cos(v*6+u*3))])
 }}
 pts.sort((a,b)=>a[2]-b[2])
 ctx.globalCompositeOperation='lighter'
 for(const [x,y,z,l] of pts){
 let br=(z+1.35)/2.5,alpha=l*(.1+.86*br),size=Math.max(.45,r/134)*(.52+.83*br)
 ctx.fillStyle='rgba('+Math.round(34+59*br)+',249,142,'+alpha+')';ctx.fillRect(x,y,size,size)
 }
 ctx.globalCompositeOperation='source-over'
 for(let [a,b] of [[-.97,-.46],[.94,.54],[-.7,.8],[.73,-.83]]){ctx.fillStyle=ink(cv,'green');ctx.fillRect(a*r-4,b*r,9,1);ctx.fillRect(a*r,b*r-4,1,9)}
}

// The reference art is deterministic. Only redraw if its layout box changes.
export function Artwork(){
  const ref=useRef(null);
  useEffect(()=>{
    const canvas=ref.current;
    if(!window.ResizeObserver||!canvas.getContext("2d"))return;
    const observer=new ResizeObserver(()=>{
      if(canvas.clientWidth && canvas.clientHeight)orb(canvas);
    });
    observer.observe(canvas);
    return ()=>observer.disconnect();
  },[]);
  return <canvas aria-hidden ref={ref}/>;
}
