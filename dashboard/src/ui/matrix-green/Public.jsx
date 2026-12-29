/* eslint-disable react/prop-types */
import React from "react";
import {ArrowRight,ChartLine,Cube,LogoGithub,Security,Terminal} from "@carbon/icons-react";
import {copy} from "../../lib/copy";
import {TopBar} from "../vu1/TopBar";
import {InstallCommand} from "../vu1/InstallCommand";
import {Artwork} from "./Artwork";

function Home({leaderboard,signUpUrl,sample}){
  const marks=copy("matrix.clients").split(",");
  return <main>
    <section className="mg-welcome">
      <div>
        <div className="mg-callout">{copy("matrix.tag")}</div>
        <h1>{copy("matrix.lead")}<br/><em>{copy("matrix.accent")}</em></h1>
        <p>{copy("matrix.desc")}<br/>{copy("matrix.compare")}</p>
        <div className="mg-actions">
          <a data-kit="button" data-tone="primary" className="mg-primary" href={signUpUrl}><LogoGithub size={19}/>{copy("matrix.github")}</a>
          <a data-kit="button" data-tone="secondary" href={leaderboard}>{copy("matrix.browse")}<ArrowRight/></a>
        </div>
      </div>
      <Artwork/>
    </section>
    <div className="mg-clients" role="list" aria-label={copy("vu1.landing.clis_aria")}><small>{copy("matrix.tools")}</small>
      {copy("vu1.landing.clis").split(",").map((name,i)=><span role="listitem" key={name}><b aria-hidden>{marks[i]}</b>{name}</span>)}
    </div>
    <div className="mg-features">
      <section><h2><ChartLine/>{copy("matrix.track")}</h2><p>{copy("matrix.trackBody")}</p></section>
      <section><h2><Cube/>{copy("matrix.pricing")}</h2><p>{copy("matrix.pricingBody")}</p></section>
      <section><h2><Security/>{copy("matrix.local")}</h2><p>{copy("matrix.localBody")}</p></section>
    </div>
    <section className="mg-quick" id="setup">
      <h2><Terminal/>{copy("matrix.quick")}</h2>
      <InstallCommand command={copy("landing.install.command")}/>
    </section>
    <section className="mg-quick"><h2>{copy("vu1.landing.meter_name")}</h2>{sample}</section>
    <section className="mg-quick"><h2>{copy("landing.seo.title")}</h2><p>{copy("landing.seo.summary")}</p></section>
    <footer>{copy("vu1.landing.foot")}</footer>
  </main>;
}

export default function Public({active,stars,githubHref,signedIn=false,onSignOut,signInUrl,signUpUrl,children,sample}){
  const hrefs={home:"/",dashboard:"/",leaderboard:"/leaderboard"};
  return <div className="mg-public">
    <TopBar {...{active,signedIn,stars,githubHref,onSignOut,hrefs}}
      onSignIn={()=>window.location.assign(active==="home"?signUpUrl:signInUrl)}/>
    {children??<Home leaderboard={hrefs.leaderboard} {...{sample,signUpUrl}}/>}
  </div>;
}
